/**
 * The store, the probe loop and the HTTP API. Fake fetches and timers only; nothing here reaches a
 * network.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Endpoint } from '../../../scripts/ops/uptime.js';
import { createUptimeApp, parseWindow } from '../src/app.js';
import { logTransitions, nextBoundary, probeRound, startMonitor } from '../src/monitor.js';
import { daysBetween, type Sample, SampleStore } from '../src/samples.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-09T00:00:00.000Z');
const plain = (role: string): Endpoint => ({ role, service: role, health: '/healthz', agent: false, gate: false, a2a: false, mcpTools: [], pages: [] });
const ENDPOINTS = [plain('app'), plain('index')];

function round(at: number, down: readonly string[] = []): Sample {
  return { v: 1, at: new Date(at).toISOString(), ms: 500, endpoints: ENDPOINTS.map((e) => ({ role: e.role, up: !down.includes(e.role), ms: 100, retried: false, problems: down.includes(e.role) ? ['/healthz answered HTTP 503'] : [] })) };
}

/** A fetch answering `/healthz` 200 `{"status":"ok"}` on every host except those in `down` (503). */
const fakeFetch = (down: Set<string>): typeof fetch =>
  (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const role = url.hostname.split('.')[0]!;
    return new Response(JSON.stringify({ status: down.has(role) ? 'down' : 'ok' }), { status: down.has(role) ? 503 : 200 });
  }) as typeof fetch;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'uptime-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('SampleStore', () => {
  it('appends rounds to the file of their UTC day and reads a window back in order', async () => {
    const store = new SampleStore(dir);
    for (const at of [T0 - MIN, T0, T0 + MIN]) await store.append(round(at));
    expect((await store.days()).map((d) => d.day)).toEqual(['2026-12-08', '2026-12-09']);
    const { samples, malformed } = await store.read(T0 - 2 * MIN, T0 + MIN);
    expect(samples.map((s) => s.at)).toEqual(['2026-12-08T23:59:00.000Z', '2026-12-09T00:00:00.000Z']);
    expect(malformed).toBe(0);
    expect((await store.latest())?.at).toBe('2026-12-09T00:01:00.000Z');
  });

  it('skips and counts a torn line, and finds the newest good one', async () => {
    const store = new SampleStore(dir);
    await store.append(round(T0));
    await writeFile(store.file('2026-12-09')!, `${await readFile(store.file('2026-12-09')!, 'utf8')}{"v":1,"at":"2026-12-09T00:0`);
    const { samples, malformed } = await store.read(T0, T0 + MIN);
    expect([samples.length, malformed]).toEqual([1, 1]);
    expect((await store.latest())?.at).toBe('2026-12-09T00:00:00.000Z');
  });

  it('names a file only for a YYYY-MM-DD day', () => {
    const store = new SampleStore(dir);
    expect(store.file('../etc/passwd')).toBeNull();
    expect(store.file('2026-12-09')).toBe(path.join(dir, 'samples-2026-12-09.jsonl'));
    expect(daysBetween(T0 - 1, T0 + 86_400_000)).toEqual(['2026-12-08', '2026-12-09']);
  });
});

describe('the probe loop', () => {
  it('records each endpoint up or down, with its problems', async () => {
    const s = await probeRound({ endpoints: ENDPOINTS, domain: 'useopentab.com', committedCards: () => new Set(), fetch: fakeFetch(new Set(['index'])), sleep: async () => {} });
    expect(s.endpoints).toEqual([
      { role: 'app', up: true, ms: expect.any(Number), retried: false, problems: [] },
      { role: 'index', up: false, ms: expect.any(Number), retried: true, problems: ['/healthz answered HTTP 503'] },
    ]);
  });

  it('logs an endpoint going down and coming back', () => {
    const lines: [string, string, unknown][] = [];
    const log = (level: string, msg: string, fields?: unknown) => void lines.push([level, msg, fields]);
    logTransitions(null, round(T0, ['index']), log);
    logTransitions(round(T0, ['index']), round(T0 + MIN, ['index']), log);
    logTransitions(round(T0 + MIN, ['index']), round(T0 + 2 * MIN), log);
    expect(lines.map(([level, msg, f]) => [level, msg, (f as { role: string }).role])).toEqual([
      ['warn', 'endpoint down', 'index'],
      ['info', 'endpoint up again', 'index'],
    ]);
  });

  it('runs a round at once, then one at each interval boundary, and stores them', async () => {
    let t = T0 + 25_000;
    const timers: { fn: () => void; ms: number }[] = [];
    const store = new SampleStore(dir);
    const m = startMonitor({
      endpoints: ENDPOINTS,
      domain: 'useopentab.com',
      committedCards: () => new Set(),
      fetch: fakeFetch(new Set()),
      sleep: async () => {},
      now: () => t,
      store,
      intervalMs: MIN,
      log: () => {},
      setTimeout: (fn, ms) => timers.push({ fn, ms }),
      clearTimeout: () => {},
    });
    await expect.poll(() => timers.length).toBe(1);
    expect(timers[0]!.ms).toBe(35_000);
    t = T0 + MIN;
    timers[0]!.fn();
    await expect.poll(() => timers.length).toBe(2);
    expect(timers[1]!.ms).toBe(MIN);
    await m.stop();
    expect((await store.read(T0, T0 + 2 * MIN)).samples.map((s) => s.at)).toEqual(['2026-12-09T00:00:25.000Z', '2026-12-09T00:01:00.000Z']);
    expect(m.latest()?.at).toBe('2026-12-09T00:01:00.000Z');
    expect(nextBoundary(T0, MIN)).toBe(T0 + MIN);
    expect(nextBoundary(T0 + 59_999, MIN)).toBe(T0 + MIN);
  });
});

describe('the HTTP API', () => {
  const app = (latest: Sample | null, now: number, store = new SampleStore(dir)) =>
    createUptimeApp({ store, intervalMs: MIN, roles: ENDPOINTS.map((e) => e.role), domain: 'useopentab.com', latest: () => latest, startedAt: T0, now: () => now });

  it('reports healthy while rounds are fresh, degraded after three intervals without one', async () => {
    expect(await (await app(null, T0 + MIN).request('/healthz')).json()).toMatchObject({ status: 'ok', lastRoundAt: null });
    expect(await (await app(null, T0 + 4 * MIN).request('/healthz')).json()).toMatchObject({ status: 'degraded' });
    expect(await (await app(round(T0), T0 + 2 * MIN).request('/healthz')).json()).toMatchObject({ status: 'ok', lastRoundAgeMs: 2 * MIN });
    const res = await app(round(T0), T0 + 4 * MIN).request('/healthz');
    expect([res.status, ((await res.json()) as { status: string }).status]).toEqual([200, 'degraded']);
  });

  it('serves the report of a window as JSON and Markdown, and the raw rounds', async () => {
    const store = new SampleStore(dir);
    for (let i = 0; i < 10; i++) await store.append(round(T0 + i * MIN, i === 4 ? ['index'] : []));
    const a = app(round(T0 + 9 * MIN), T0 + 10 * MIN, store);
    const res = await a.request('/v1/uptime?from=2026-12-09T00:00:00Z&to=2026-12-09T00:10:00Z');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const r = (await res.json()) as { coverage: number; endpoints: { role: string; availability: number }[] };
    expect(r.coverage).toBe(1);
    expect(r.endpoints).toMatchObject([
      { role: 'app', availability: 1 },
      { role: 'index', availability: 0.9 },
    ]);
    const md = await a.request('/v1/uptime.md?from=2026-12-09T00:00:00Z&to=2026-12-09T00:10:00Z');
    expect(md.headers.get('content-type')).toContain('text/markdown');
    expect(await md.text()).toContain('| `index.useopentab.com` | 90.000 % | 1 min | 1 | 10 |');
    const days = (await (await a.request('/v1/samples')).json()) as { days: { day: string; url: string }[] };
    expect(days.days.map((d) => d.url)).toEqual(['/v1/samples/2026-12-09.jsonl']);
    const raw = await a.request('/v1/samples/2026-12-09.jsonl');
    expect((await raw.text()).trim().split('\n')).toHaveLength(10);
    expect((await a.request('/v1/samples/2026-12-10.jsonl')).status).toBe(404);
    expect((await a.request('/v1/samples/..%2Fsecrets.jsonl')).status).toBe(404);
  });

  it('answers 429 while the maximum number of reports is being computed', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const store = new SampleStore(dir);
    const slow = Object.assign(Object.create(store) as SampleStore, { read: async (f: number, t: number) => (await gate, store.read(f, t)) });
    const a = createUptimeApp({ store: slow, intervalMs: MIN, roles: ['app'], domain: 'useopentab.com', latest: () => null, startedAt: T0, now: () => T0, maxConcurrentReports: 1 });
    const first = a.request('/v1/uptime');
    const busy = await a.request('/v1/uptime.md');
    expect([busy.status, busy.headers.get('retry-after')]).toEqual([429, '5']);
    release();
    expect((await first).status).toBe(200);
    expect((await a.request('/v1/uptime')).status).toBe(200);
  });

  it('refuses a malformed or too long window', async () => {
    const a = app(null, T0);
    expect((await a.request('/v1/uptime?from=yesterday')).status).toBe(400);
    expect((await a.request('/v1/uptime?from=2026-12-09T00:00:00Z&to=2026-12-08T00:00:00Z')).status).toBe(400);
    expect((await a.request('/v1/uptime?from=2026-10-01T00:00:00Z&to=2026-12-09T00:00:00Z')).status).toBe(400);
    expect(parseWindow(undefined, undefined, T0)).toEqual({ from: T0 - 86_400_000, to: T0 });
  });
});
