/**
 * Push alerts (src/alert.ts) and the monitor's use of them: the body by URL shape, the rate limit,
 * that a slow or failing webhook never holds up a probe round, and the store-failure alert. Fake
 * fetches and timers only; nothing here reaches a network.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Endpoint } from '../../../scripts/ops/uptime.js';
import { type AlertEvent, createAlerter, eventLine, messageText, webhookKind, webhookRequest } from '../src/alert.js';
import { createUptimeApp } from '../src/app.js';
import { startMonitor } from '../src/monitor.js';
import { SampleStore } from '../src/samples.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-09T00:00:00.000Z');
const NTFY = 'https://ntfy.sh/opentab-test-topic-0000';
const DISCORD = 'https://discord.com/api/webhooks/123/TEST-ONLY-token';
const SLACK = 'https://hooks.slack.com/services/T000/B000/TEST-ONLY';
const DOWN: AlertEvent = { kind: 'down', host: 'meter.useopentab.com', at: '2026-12-09T00:00:00.000Z', problems: ['/healthz answered HTTP 503'] };
const UP: AlertEvent = { kind: 'up', host: 'meter.useopentab.com', at: '2026-12-09T00:07:00.000Z', downSince: '2026-12-09T00:00:00.000Z' };

interface Posted {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

/** A webhook that records each POST and answers `status`. */
function webhook(status = 200): { fetch: typeof fetch; posts: Posted[] } {
  const posts: Posted[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body) });
    return new Response('ok', { status });
  }) as typeof fetch;
  return { fetch: f, posts };
}

/** Manual timers: `run()` fires the due ones. */
function clock(start = T0) {
  let t = start;
  const timers: { at: number; fn: () => void; done: boolean }[] = [];
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
      for (const x of timers) {
        if (!x.done && x.at <= t) {
          x.done = true;
          x.fn();
        }
      }
    },
    setTimeout: (fn: () => void, ms: number) => {
      const x = { at: t + ms, fn, done: false };
      timers.push(x);
      return x;
    },
    clearTimeout: (h: unknown) => {
      (h as { done: boolean }).done = true;
    },
  };
}

const lines: [string, string, Record<string, unknown> | undefined][] = [];
const log = (level: string, msg: string, fields?: Record<string, unknown>) => void lines.push([level, msg, fields]);

describe('the webhook body follows the URL', () => {
  it('Discord and Slack URLs get JSON, anything else ntfy-style plain text; only https', () => {
    expect(webhookKind(DISCORD)).toBe('discord');
    expect(webhookKind('https://discordapp.com/api/webhooks/1/x')).toBe('discord');
    expect(webhookKind(SLACK)).toBe('slack');
    expect(webhookKind(NTFY)).toBe('ntfy');
    expect(webhookKind('https://push.example.org/alerts')).toBe('ntfy');
    expect(webhookKind('http://ntfy.sh/topic')).toBeNull();
    expect(webhookKind('https://user:pass@ntfy.sh/topic')).toBeNull();
    expect(webhookKind('not a url')).toBeNull();
  });

  it('writes one line per event, the outage length on recovery', () => {
    expect(eventLine(DOWN)).toBe('DOWN meter.useopentab.com at 2026-12-09T00:00:00.000Z: /healthz answered HTTP 503');
    expect(eventLine(UP)).toBe('UP meter.useopentab.com again at 2026-12-09T00:07:00.000Z (down about 7 min)');
    expect(eventLine({ kind: 'store-failing', at: '2026-12-09T00:00:00.000Z', error: 'ENOSPC: no space left on device' })).toMatch(/cannot store its rounds .*ENOSPC/);
    const many = Array.from({ length: 25 }, (_, i): AlertEvent => ({ ...DOWN, host: `h${i}.useopentab.com` }));
    expect(messageText(many).split('\n')).toHaveLength(21);
    expect(messageText(many).split('\n').at(-1)).toBe('and 5 more');
  });

  it('ntfy: text with Title, Priority and Tags; Discord: content without mentions; Slack: escaped text', () => {
    const ntfy = webhookRequest('ntfy', [DOWN]);
    expect(ntfy.headers).toMatchObject({ 'content-type': 'text/plain; charset=utf-8', Title: 'OpenTab uptime', Priority: 'high', Tags: 'warning' });
    expect(ntfy.body).toBe(eventLine(DOWN));
    expect(webhookRequest('ntfy', [UP]).headers.Priority).toBe('default');
    const hostile: AlertEvent = { ...DOWN, problems: ['/healthz status "@everyone <!channel> & more"'] };
    const discord = JSON.parse(webhookRequest('discord', [hostile]).body) as { content: string; allowed_mentions: unknown };
    expect(discord.content).toContain('@everyone');
    expect(discord.allowed_mentions).toEqual({ parse: [] });
    const slack = JSON.parse(webhookRequest('slack', [hostile]).body) as { text: string };
    expect(slack.text).toContain('&lt;!channel&gt; &amp; more');
    expect(slack.text).not.toContain('<!channel>');
  });
});

describe('createAlerter', () => {
  beforeEach(() => void lines.splice(0));

  it('sends the first alert at once, then at most one message per interval with everything queued since', async () => {
    const c = clock();
    const hook = webhook();
    const a = createAlerter({ url: NTFY, log, fetch: hook.fetch, minIntervalMs: 5 * MIN, now: c.now, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout });
    a.notify([DOWN]);
    await expect.poll(() => hook.posts.length).toBe(1);
    c.advance(MIN);
    a.notify([UP]);
    a.notify([{ ...DOWN, at: '2026-12-09T00:02:00.000Z' }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(hook.posts).toHaveLength(1);
    expect(a.stats().queued).toBe(2);
    c.advance(4 * MIN);
    await expect.poll(() => hook.posts.length).toBe(2);
    expect(hook.posts[1]!.body.split('\n')).toHaveLength(2);
    expect(hook.posts.every((p) => p.url === NTFY)).toBe(true);
    await a.stop();
    expect(a.stats()).toEqual({ sent: 2, failed: 0, queued: 0 });
  });

  it('logs a failed delivery by status or error name, never the URL', async () => {
    const refused = webhook(403);
    const a = createAlerter({ url: DISCORD, log, fetch: refused.fetch });
    a.notify([DOWN]);
    await a.stop();
    expect(JSON.parse(refused.posts[0]!.body)).toMatchObject({ content: eventLine(DOWN) });
    const broken = createAlerter({ url: SLACK, log, fetch: (async () => Promise.reject(new TypeError('fetch failed'))) as typeof fetch });
    broken.notify([UP]);
    await broken.stop();
    expect(lines.map(([level, msg, f]) => [level, msg, f?.status ?? f?.error])).toEqual([
      ['warn', 'alert not delivered', 403],
      ['warn', 'alert not delivered', 'TypeError'],
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/TEST-ONLY|discord\.com|slack\.com/);
  });

  it('refuses a webhook that is not https', () => {
    expect(() => createAlerter({ url: 'http://ntfy.sh/x', log })).toThrow(/https/);
  });
});

describe('the monitor with an alerter', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'uptime-alert-'));
    lines.splice(0);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const plain = (role: string): Endpoint => ({ role, service: role, health: '/healthz', agent: false, gate: false, a2a: false, mcpTools: [], pages: [], json: [], heads: [], assets: false });
  /** `/healthz` 200 ok on every host except those in `down` (503). */
  const endpointsFetch = (down: Set<string>): typeof fetch =>
    (async (input: string | URL | Request) => {
      const role = new URL(String(input)).hostname.split('.')[0]!;
      return new Response(JSON.stringify({ status: down.has(role) ? 'down' : 'ok' }), { status: down.has(role) ? 503 : 200 });
    }) as typeof fetch;

  /** Runs rounds by hand: each `next()` fires the scheduled one and waits for it to finish. */
  function monitor(o: { down: Set<string>; store?: SampleStore; alertFetch: typeof fetch }) {
    let t = T0;
    const timers: (() => void)[] = [];
    const alerter = createAlerter({ url: NTFY, log, fetch: o.alertFetch, minIntervalMs: 0 });
    const m = startMonitor({
      endpoints: [plain('app'), plain('meter')],
      domain: 'useopentab.com',
      committedCards: () => new Set(),
      fetch: endpointsFetch(o.down),
      sleep: async () => {},
      now: () => t,
      store: o.store ?? new SampleStore(dir),
      intervalMs: MIN,
      log,
      alerter,
      setTimeout: (fn) => timers.push(fn),
      clearTimeout: () => {},
    });
    return {
      m,
      alerter,
      async next() {
        const n = timers.length;
        t += MIN;
        timers[n - 1]!();
        await expect.poll(() => timers.length).toBe(n + 1);
      },
      async first() {
        await expect.poll(() => timers.length).toBe(1);
      },
    };
  }

  it('pushes an endpoint going down after its retry and coming back, once each', async () => {
    const hook = webhook();
    const down = new Set<string>();
    const r = monitor({ down, alertFetch: hook.fetch });
    await r.first();
    down.add('meter');
    await r.next();
    await r.next();
    down.delete('meter');
    await r.next();
    await r.m.stop();
    await r.alerter.stop();
    expect(hook.posts.map((p) => p.body)).toEqual([
      'DOWN meter.useopentab.com at 2026-12-09T00:01:00.000Z: /healthz answered HTTP 503',
      // Down from the round at 00:01 to the round at 00:03.
      'UP meter.useopentab.com again at 2026-12-09T00:03:00.000Z (down about 2 min)',
    ]);
  });

  it('never holds a round for a webhook that does not answer', async () => {
    let calls = 0;
    const hanging = (async () => {
      calls++;
      return new Promise<Response>(() => {});
    }) as typeof fetch;
    const store = new SampleStore(dir);
    const r = monitor({ down: new Set(['meter']), store, alertFetch: hanging });
    await r.first();
    await r.next();
    await r.next();
    // Three rounds stored although the first alert's POST is still waiting.
    expect((await store.read(T0, T0 + 3 * MIN)).samples).toHaveLength(3);
    expect(calls).toBe(1);
    await r.m.stop();
  });

  it('degrades /healthz and pushes once when rounds cannot be stored, and again when they are', async () => {
    const hook = webhook();
    const file = path.join(dir, 'not-a-dir');
    await writeFile(file, 'x');
    // A store whose directory is a file: every append fails (ENOTDIR or EEXIST).
    const broken = new SampleStore(path.join(file, 'uptime'));
    let failing = true;
    const store = Object.assign(Object.create(broken) as SampleStore, {
      append: async (s: Parameters<SampleStore['append']>[0]) => (failing ? broken.append(s) : new SampleStore(dir).append(s)),
    });
    const r = monitor({ down: new Set(), store, alertFetch: hook.fetch });
    await r.first();
    await r.next();
    const app = createUptimeApp({ store, intervalMs: MIN, roles: ['app', 'meter'], domain: 'useopentab.com', latest: r.m.latest, storeFailure: r.m.storeFailure, startedAt: T0, now: () => T0 + MIN });
    const degraded = (await (await app.request('/healthz')).json()) as Record<string, unknown>;
    expect(degraded).toMatchObject({ status: 'degraded', alarms: ['rounds_not_stored'], storeFailingSince: '2026-12-09T00:00:00.000Z' });
    failing = false;
    await r.next();
    expect(r.m.storeFailure()).toBeNull();
    expect(((await (await app.request('/healthz')).json()) as { status: string }).status).toBe('ok');
    await r.m.stop();
    await r.alerter.stop();
    expect(hook.posts.map((p) => p.body.split(':')[0])).toEqual(['The uptime monitor cannot store its rounds (since 2026-12-09T00', 'The uptime monitor stores its rounds again (2026-12-09T00']);
    expect(lines.filter(([, msg]) => msg === 'round not stored')).toHaveLength(2);
  });
});
