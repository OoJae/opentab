/**
 * The store, the probe loop and the HTTP API. Fake fetches and timers only; nothing here reaches a
 * network.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Endpoint } from '../../../scripts/ops/uptime.js';
import { createUptimeApp, parseWindow, REPORT_CACHE_MS } from '../src/app.js';
import { logTransitions, nextBoundary, probeRound, startMonitor } from '../src/monitor.js';
import { reportEnd, uptimeReport } from '../src/report.js';
import { RoundsReader } from '../src/rounds.js';
import { daysBetween, type Sample, SampleStore } from '../src/samples.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-09T00:00:00.000Z');
const plain = (role: string): Endpoint => ({ role, service: role, health: '/healthz', agent: false, gate: false, a2a: false, mcpTools: [], pages: [], json: [], heads: [], assets: false });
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

  it('sends HSTS and nosniff on every answer (SEC-38)', async () => {
    const res = await app(null, T0 + MIN).request('/healthz');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=63072000; includeSubDomains');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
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

  it('queues a report while the maximum number is being computed, and answers 429 only past the queue', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const store = new SampleStore(dir);
    await store.append(round(T0 - MIN));
    const slow = Object.assign(Object.create(store) as SampleStore, { stamp: async (day: string) => (await gate, store.stamp(day)) });
    const a = createUptimeApp({ store: slow, intervalMs: MIN, roles: ['app'], domain: 'useopentab.com', latest: () => null, startedAt: T0, now: () => T0, maxConcurrentReports: 1, maxQueuedReports: 1 });
    const first = a.request('/v1/uptime');
    // Other windows (the same one would share the report being computed): one waits, one is refused.
    const queued = a.request('/v1/uptime.md?from=2026-12-08T00:00:00Z');
    const busy = await a.request('/v1/uptime.md?from=2026-12-08T00:00:01Z');
    expect([busy.status, busy.headers.get('retry-after')]).toEqual([429, '5']);
    release();
    expect((await first).status).toBe(200);
    expect((await queued).status).toBe(200);
    expect((await a.request('/v1/uptime?from=2026-12-08T00:00:02Z')).status).toBe(200);
  });

  it("costs the same whatever the window: loops of 31-day reports read each day once, and a visitor's report is served", async () => {
    const store = new SampleStore(dir);
    const days = 33;
    const start = T0 - (days - 1) * 86_400_000;
    // Four rounds a day (the cost is in the reads, not the rounds).
    for (let d = 0; d < days; d++) for (const h of [0, 6, 12, 18]) await store.append(round(start + d * 86_400_000 + h * 3_600_000, h === 6 ? ['index'] : []));
    const now = T0 + 19 * 3_600_000;
    let reads = 0;
    const counted = Object.assign(Object.create(store) as SampleStore, { readDay: async (day: string) => (reads++, store.readDay(day)) });
    const a = createUptimeApp({ store: counted, intervalMs: MIN, roles: ENDPOINTS.map((e) => e.role), domain: 'useopentab.com', latest: () => null, startedAt: T0, now: () => now });
    // Two clients, each looping 31-day reports whose `from` differs by a millisecond every time.
    const loop = async (client: number): Promise<number[]> => {
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) {
        const from = new Date(now - 31 * 86_400_000 + client * 100 + i).toISOString();
        statuses.push((await a.request(`/v1/uptime?from=${encodeURIComponent(from)}`)).status);
      }
      return statuses;
    };
    const [one, two, visitor] = await Promise.all([loop(0), loop(1), a.request('/v1/uptime')]);
    expect([...one, ...two].every((x) => x === 200)).toBe(true);
    expect(visitor.status).toBe(200);
    // 32 days touched by a 31-day window and its hold: each file read once for 21 reports.
    expect(reads).toBe(32);
    // A new round changes the file being written: that day alone is read again, and the round counts.
    await store.append(round(T0 + 19 * 3_600_000 - MIN, ['app']));
    const after = (await (await a.request('/v1/uptime?from=2026-12-09T18:00:00Z&to=2026-12-09T19:00:00Z')).json()) as { endpoints: { role: string; downRounds: number }[] };
    expect(reads).toBe(33);
    expect(after.endpoints.find((e) => e.role === 'app')?.downRounds).toBe(1);
  });

  it('refuses a malformed or too long window', async () => {
    const a = app(null, T0);
    expect((await a.request('/v1/uptime?from=yesterday')).status).toBe(400);
    expect((await a.request('/v1/uptime?from=2026-12-09T00:00:00Z&to=2026-12-08T00:00:00Z')).status).toBe(400);
    expect((await a.request('/v1/uptime?from=2026-10-01T00:00:00Z&to=2026-12-09T00:00:00Z')).status).toBe(400);
    expect(parseWindow(undefined, undefined, T0)).toEqual({ from: T0 - 86_400_000, to: T0 });
  });

  it('answers 400, not 500, for a window outside the years 2000 to 9999', async () => {
    const lines: string[] = [];
    const a = createUptimeApp({ store: new SampleStore(dir), intervalMs: MIN, roles: ['app'], domain: 'useopentab.com', latest: () => null, startedAt: T0, now: () => T0, log: (_l, msg) => void lines.push(msg) });
    const far = await a.request('/v1/uptime?from=%2B012345-01-01T00:00:00Z&to=%2B012345-01-02T00:00:00Z');
    expect(far.status).toBe(400);
    expect(((await far.json()) as { message: string }).message).toMatch(/between the years 2000 and 9999/);
    expect((await a.request('/v1/uptime.md?from=1999-12-31T00:00:00Z&to=2000-01-01T12:00:00Z')).status).toBe(400);
    expect(lines).toEqual([]);
    // And the store reads nothing for such a day rather than throwing.
    const store = new SampleStore(dir);
    await expect(store.read(Date.parse('+012345-01-01T00:00:00Z'), Date.parse('+012345-01-02T00:00:00Z'))).resolves.toEqual({ samples: [], malformed: 0 });
  });

  it('computes a report once per query for 60 s, sharing one in progress, JSON and Markdown alike', async () => {
    const store = new SampleStore(dir);
    for (let i = 0; i < 5; i++) await store.append(round(T0 + i * MIN));
    // Every computation looks at the day's file once (whether or not it reads it again).
    let reads = 0;
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const counted = Object.assign(Object.create(store) as SampleStore, { stamp: async (day: string) => (day === '2026-12-09' && reads++, await gate, store.stamp(day)) });
    let now = T0 + 5 * MIN;
    const a = createUptimeApp({ store: counted, intervalMs: MIN, roles: ENDPOINTS.map((e) => e.role), domain: 'useopentab.com', latest: () => null, startedAt: T0, now: () => now, maxConcurrentReports: 2 });
    const q = '?from=2026-12-09T00:00:00Z&to=2026-12-09T00:05:00Z';
    // A loop of identical requests while the first is computed: one read.
    const pending = Array.from({ length: 10 }, (_, i) => a.request(`/v1/uptime${i % 2 === 0 ? '' : '.md'}${q}`));
    release();
    for (const r of await Promise.all(pending)) expect(r.status).toBe(200);
    expect(reads).toBe(1);
    now += REPORT_CACHE_MS - 1;
    expect((await a.request(`/v1/uptime${q}`)).status).toBe(200);
    expect(reads).toBe(1);
    now += 1;
    expect((await a.request(`/v1/uptime${q}`)).status).toBe(200);
    expect(reads).toBe(2);
    // Another window is another report.
    expect((await a.request('/v1/uptime?from=2026-12-09T00:01:00Z&to=2026-12-09T00:05:00Z')).status).toBe(200);
    expect(reads).toBe(3);
  });
});

describe('the committed cards', () => {
  it('are read again before every round, so a card committed after the start counts', async () => {
    let t = T0;
    const timers: (() => void)[] = [];
    const committed = new Map<string, Set<string>>([['app', new Set()]]);
    let loads = 0;
    const seen: number[] = [];
    const m = startMonitor({
      endpoints: [plain('app')],
      domain: 'useopentab.com',
      committedCards: () => new Set(['stale']),
      loadCards: async () => {
        loads++;
        return new Map([...committed].map(([k, v]) => [k, new Set(v)]));
      },
      fetch: (async () => {
        seen.push(loads);
        return new Response('{"status":"ok"}');
      }) as typeof fetch,
      sleep: async () => {},
      now: () => t,
      store: new SampleStore(dir),
      intervalMs: MIN,
      log: () => {},
      setTimeout: (fn) => timers.push(fn),
      clearTimeout: () => {},
    });
    await expect.poll(() => timers.length).toBe(1);
    committed.get('app')!.add('a'.repeat(64));
    t += MIN;
    timers[0]!();
    await expect.poll(() => timers.length).toBe(2);
    await m.stop();
    // Each round's checks ran after that round's reload.
    expect([loads, seen]).toEqual([2, [1, 2]]);
  });
});
