/**
 * The uptime check (scripts/ops/uptime.ts) and its workflow (.github/workflows/uptime.yml): what
 * counts as down, the agent card checks, the retry, and that the endpoint list cannot drift from
 * the topology. Fake fetches only; nothing here reaches a network.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkEndpoint, committedCards, ENDPOINTS, type Endpoint, judgeHealth, summary } from '../../scripts/ops/uptime.js';
import { SERVICES } from '../railway/topology.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CARD = new TextEncoder().encode('{"name":"Meter"}');
const SHA = createHash('sha256').update(CARD).digest('hex');
const METER: Endpoint = { role: 'meter', service: 'meter', health: '/healthz', agent: true, gate: true };
const PAY: Endpoint = { role: 'pay', service: 'facilitator', health: '/healthz', agent: false, gate: false };
const TERMS = new Response('{"version":"ccd-tab/v1"}', { headers: { 'content-type': 'application/json' } });

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A fetch answering from a table of URL → response (a function for per-call answers), recording the URLs. */
function fakeFetch(routes: Record<string, (() => Response) | Response>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const r = routes[url];
    if (r === undefined) throw new TypeError('fetch failed');
    return typeof r === 'function' ? r() : r.clone();
  }) as typeof fetch;
}

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const opts = (f: typeof fetch, committed: readonly string[] = [SHA]) => ({
  domain: 'example.test',
  fetch: f,
  committedCards: () => new Set(committed),
  retryDelayMs: 0,
  sleep: async () => {},
});

describe('judgeHealth', () => {
  it.each([
    ['an ok status', 200, { status: 'ok', name: 'meter', card: SHA }, null],
    ["the verifier's ok: true", 200, { ok: true }, null],
    ['a plain-text 200', 200, 'ok', null],
    ['a 503', 503, { status: 'down' }, '/healthz answered HTTP 503'],
    ['ok: false', 200, { ok: false }, '/healthz says ok: false'],
    ['a low float', 200, { status: 'degraded', alarms: ['sponsor_low_float'] }, '/healthz status degraded (alarms sponsor_low_float)'],
    ['a halted follower', 200, { status: 'degraded', follower: { halted: 'cis8 was upgraded', lag: null } }, '/healthz status degraded (follower halted: cis8 was upgraded)'],
    ['a lagging follower', 200, { status: 'degraded', follower: { halted: null, lag: '900' } }, '/healthz status degraded (follower lag 900 blocks)'],
    ['an unexpected bureau module', 200, { status: 'degraded', follower: { halted: null, lag: '1' }, bureauModule: { matches: false } }, '/healthz status degraded (follower lag 1 blocks; the bureau runs an unexpected module)'],
  ])('%s', (_name, status, body, expected) => {
    expect(judgeHealth(status, typeof body === 'string' ? body : JSON.stringify(body))).toBe(expected);
  });
});

describe('checkEndpoint', () => {
  const health = 'https://meter.example.test/healthz';
  const card = `https://meter.example.test/cards/${SHA}.json`;
  const terms = 'https://meter.example.test/.well-known/ccd-tab/terms';

  it("passes a seller whose current card is served, hashes to its name and is committed, and whose tab-gate serves its terms", async () => {
    const calls: string[] = [];
    const x = await checkEndpoint(METER, opts(fakeFetch({ [health]: json({ status: 'ok', card: SHA }), [card]: new Response(CARD), [terms]: TERMS }, calls)));
    expect(x.problems).toEqual([]);
    expect(x.retried).toBe(false);
    expect(calls).toEqual([health, card, terms]);
  });

  it('fails a card that does not hash to its name, and one that is not committed', async () => {
    const f = fakeFetch({ [health]: json({ status: 'ok', card: SHA }), [card]: new Response('{"name":"Other"}'), [terms]: TERMS });
    expect((await checkEndpoint(METER, opts(f))).problems).toEqual([`card ${SHA.slice(0, 8)}… does not hash to its name`]);
    const g = fakeFetch({ [health]: json({ status: 'ok', card: SHA }), [card]: new Response(CARD), [terms]: TERMS });
    expect((await checkEndpoint(METER, opts(g, []))).problems).toEqual([`card ${SHA.slice(0, 8)}… is not committed in infra/cards/meter/`]);
  });

  it('fails a seller whose tab-gate does not answer behind the edge', async () => {
    const f = fakeFetch({ [health]: json({ status: 'ok', card: SHA }), [card]: new Response(CARD), [terms]: json({ error: 'bad_gateway' }, 502) });
    expect((await checkEndpoint(METER, opts(f))).problems).toEqual(['tab-gate terms answered HTTP 502']);
  });

  it('fails an agent whose /healthz names no card, and an unreachable endpoint', async () => {
    // The tab-gate is checked whatever the card check finds.
    expect((await checkEndpoint(METER, opts(fakeFetch({ [health]: json({ status: 'ok' }) })))).problems).toEqual(['/healthz names no card hash', 'tab-gate terms unreachable: fetch failed']);
    expect((await checkEndpoint(METER, opts(fakeFetch({ [health]: json({ status: 'ok' }), [terms]: TERMS })))).problems).toEqual(['/healthz names no card hash']);
    const down = await checkEndpoint(PAY, opts(fakeFetch({})));
    expect(down.problems).toEqual(['/healthz unreachable: fetch failed']);
    expect(down.retried).toBe(true);
  });

  it('counts an endpoint up when the second attempt passes', async () => {
    let n = 0;
    const f = fakeFetch({ 'https://pay.example.test/healthz': () => (++n === 1 ? json({ status: 'down' }, 503) : json({ status: 'ok', alarms: [] })) });
    const x = await checkEndpoint(PAY, opts(f));
    expect(x.problems).toEqual([]);
    expect(x.retried).toBe(true);
  });

  it('does not ask a non-agent for a card', async () => {
    const calls: string[] = [];
    await checkEndpoint(PAY, opts(fakeFetch({ 'https://pay.example.test/healthz': json({ status: 'ok' }) }, calls)));
    expect(calls).toEqual(['https://pay.example.test/healthz']);
  });
});

describe('committed cards and the summary', () => {
  it('reads <sha256>.json names per role and ignores other files and missing roles', async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'otuptime-'));
    dirs.push(d);
    await mkdir(path.join(d, 'meter'));
    await writeFile(path.join(d, 'meter', `${SHA}.json`), CARD);
    await writeFile(path.join(d, 'meter', 'README.md'), 'x');
    const cards = await committedCards(d, ['meter', 'scout']);
    expect([...(cards.get('meter') ?? [])]).toEqual([SHA]);
    expect(cards.get('scout')?.size).toBe(0);
  });

  it('every agent role has its pinned cards committed', async () => {
    const cards = await committedCards(path.join(ROOT, 'infra', 'cards'), ENDPOINTS.filter((e) => e.agent).map((e) => e.role));
    for (const e of ENDPOINTS.filter((x) => x.agent)) expect(cards.get(e.role)?.size ?? 0, e.role).toBeGreaterThan(0);
  });

  it('writes one row per endpoint and escapes table bars', () => {
    const text = summary(
      [
        { endpoint: PAY, url: 'https://pay.example.test/healthz', problems: [], ms: 120, retried: false },
        { endpoint: METER, url: 'https://meter.example.test/healthz', problems: ['a|b'], ms: 15_001, retried: true },
      ],
      'example.test',
      new Date('2026-12-09T00:00:00Z'),
    );
    expect(text).toContain('### Uptime 2026-12-09T00:00:00.000Z: 1 of 2 endpoints down');
    expect(text).toContain('| `pay.example.test` | facilitator | up | 120 ms |');
    expect(text).toContain('| `meter.example.test` | meter | **down**: a\\|b (after a retry) | 15001 ms |');
  });
});

describe('the endpoint list and the workflow', () => {
  it('covers every public service of the topology with its health check path', () => {
    const publicServices = SERVICES.filter((s) => s.publicRole !== null);
    expect(ENDPOINTS.map((e) => e.role).sort()).toEqual(publicServices.map((s) => s.publicRole).sort());
    for (const s of publicServices) {
      const e = ENDPOINTS.find((x) => x.role === s.publicRole);
      const gate = SERVICES.some((g) => g.name === `tab-gate-${s.name}`);
      expect(e, s.name).toEqual({ role: s.publicRole, service: s.name, health: s.healthcheckPath, agent: s.env.CARDS_DIR !== undefined, gate });
    }
  });

  it('runs the check every 30 minutes while the repository is private from a sparse checkout, with no secret', async () => {
    const wf = await readFile(path.join(ROOT, '.github', 'workflows', 'uptime.yml'), 'utf8');
    expect(wf).toContain("- cron: '*/30 * * * *'");
    expect(wf).toMatch(/permissions:\n {2}contents: read\n/);
    expect(wf).toContain('run: node scripts/ops/uptime.ts --domain useopentab.com');
    expect(wf).toMatch(/sparse-checkout: \|\n\s+scripts\/ops\n\s+infra\/cards\n/);
    expect(wf).not.toMatch(/secrets\./);
  });
});
