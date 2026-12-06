/**
 * Per-client limits and the answers around them: how a client is found behind Railway's edge, the
 * private network's own window, the review intake (the client's limit before the key's, stored
 * requests only, the open request answered), the review status route, the live lookup budget,
 * bounded cursors, the SSE per-client cap, the follower's staleness in /healthz, the review
 * webhook and the security headers.
 */
import { apiErrorSchema, healthSchema, reviewAcceptedSchema, reviewStatusSchema, type TxDetail } from '@opentab/indexer-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db/sql.js';
import { type AppDeps, createApp } from '../src/http/app.js';
import { LiveTxBusyError, type LiveTxChain, liveTxLookup } from '../src/http/liveTx.js';
import { encodeCursor } from '../src/http/queries.js';
import { reviewWebhook, reviewWebhookBody } from '../src/http/reviewWebhook.js';
import { EventHub } from '../src/http/sse.js';
import type { LogFields } from '../src/log.js';
import { silentLogger } from '../src/log.js';
import { O2, SPONSOR, TEAM, W_NOTARY } from './helpers/builders.js';
import { WATCHED } from './helpers/chain.js';
import { newDb } from './helpers/db.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const SUBJECT = 'ab'.repeat(32);
let sql: Sql;
let close: () => Promise<void>;
let hub: EventHub;

function deps(over: Partial<AppDeps> = {}): AppDeps {
  return {
    sql,
    hub,
    log: silentLogger,
    team: new Set(TEAM),
    metrics: { team: TEAM, sponsors: [SPONSOR], notaryWallet: W_NOTARY, ci: [] },
    paidCalls: () => null,
    status: () => ({ follower: { height: 10n, tip: 10n, halted: null, tipReadAtMs: NOW - 1_000 }, cis8004: 'done', cis8: 'done' }),
    bureauModule: () => ({ expected: null, live: null, matches: null, error: null }),
    liveTx: null,
    bureau: '<13064,0>',
    corsOrigins: [],
    proxyMode: 'railway',
    trustProxy: true,
    now: () => NOW,
    ...over,
  };
}

/** A request from a public client: Railway's edge sets X-Real-IP. */
const fromPublic = (ip: string, extra: Record<string, string> = {}): RequestInit => ({ headers: { 'x-real-ip': ip, ...extra } });

beforeEach(async () => {
  ({ sql, close } = await newDb());
  hub = new EventHub({ replay: async () => [], heartbeatMs: 60_000 });
});
afterEach(async () => {
  hub.close();
  await close();
});

describe('clients behind Railway', () => {
  it('keys public clients on X-Real-IP, which the edge sets, not on a client-sent X-Forwarded-For', async () => {
    const app = createApp(deps({ rateLimitPerMinute: 1 }));
    expect((await app.request('/v1/anchors', fromPublic('203.0.113.7', { 'x-forwarded-for': '198.51.100.1' }))).status).toBe(200);
    // Same client, another forged X-Forwarded-For: still the same bucket.
    const again = await app.request('/v1/anchors', fromPublic('203.0.113.7', { 'x-forwarded-for': '198.51.100.2' }));
    expect(again.status).toBe(429);
    expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await app.request('/v1/anchors', fromPublic('198.51.100.1'))).status).toBe(200);
  });

  it('keys IPv6 clients on their /64', async () => {
    const app = createApp(deps({ rateLimitPerMinute: 1 }));
    expect((await app.request('/v1/anchors', fromPublic('2001:db8:1:2::1'))).status).toBe(200);
    expect((await app.request('/v1/anchors', fromPublic('2001:db8:1:2:ffff::9'))).status).toBe(429);
    expect((await app.request('/v1/anchors', fromPublic('2001:db8:1:3::1'))).status).toBe(200);
  });

  it('gives callers on the private network (no X-Real-IP) a window of their own', async () => {
    const app = createApp(deps({ rateLimitPerMinute: 2, privateRateLimitPerMinute: 5 }));
    // A burst from a service over the private network: five pass, then 429 with Retry-After.
    for (let i = 0; i < 5; i++) expect((await app.request('/v1/anchors')).status).toBe(200);
    const sixth = await app.request('/v1/anchors');
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get('retry-after')).not.toBeNull();
    // It did not use up the public window, and a public client cannot claim the private one.
    expect((await app.request('/v1/anchors', fromPublic('203.0.113.7'))).status).toBe(200);
    expect((await app.request('/v1/anchors', fromPublic('203.0.113.7'))).status).toBe(200);
    expect((await app.request('/v1/anchors', fromPublic('203.0.113.7'))).status).toBe(429);
  });

  it('keys a service’s forwarded client (X-Forwarded-For without X-Real-IP) on that client', async () => {
    const app = createApp(deps({ rateLimitPerMinute: 1 }));
    const forwarded = (ip: string): RequestInit => ({ headers: { 'x-forwarded-for': ip } });
    expect((await app.request('/v1/anchors', forwarded('203.0.113.7'))).status).toBe(200);
    expect((await app.request('/v1/anchors', forwarded('203.0.113.7'))).status).toBe(429);
    expect((await app.request('/v1/anchors', forwarded('203.0.113.8'))).status).toBe(200);
  });

  it('still keys on the last X-Forwarded-For entry behind a proxy that writes it (last-hop, the older TRUST_PROXY=true)', async () => {
    const { proxyMode: _railway, ...older } = deps({ trustProxy: true, rateLimitPerMinute: 1 });
    const app = createApp(older);
    expect((await app.request('/v1/anchors', { headers: { 'x-forwarded-for': '10.0.0.1, 1.1.1.1' } })).status).toBe(200);
    expect((await app.request('/v1/anchors', { headers: { 'x-forwarded-for': '10.0.0.2, 1.1.1.1' } })).status).toBe(429);
  });
});

describe('security headers', () => {
  it('sends HSTS and nosniff on every answer, errors and the event stream included', async () => {
    const app = createApp(deps({ rateLimitPerMinute: 1 }));
    const answers = [
      await app.request('/healthz'),
      await app.request('/v1/anchors', fromPublic('203.0.113.7')),
      await app.request('/v1/anchors', fromPublic('203.0.113.7')),
      await app.request('/v2/nothing', fromPublic('198.51.100.1')),
      await app.request('/v1/events', fromPublic('198.51.100.2')),
    ];
    expect(answers.map((r) => r.status)).toEqual([200, 200, 429, 404, 200]);
    for (const r of answers) {
      expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    }
    await answers[4]?.body?.cancel();
  });
});

describe('review intake', () => {
  const post = (app: ReturnType<typeof createApp>, ip: string, key: string, reason = 'please look again'): Promise<Response> =>
    Promise.resolve(app.request('/v1/review', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify({ key, reason }) }));
  const stored = async (key: string): Promise<number> => Number((await sql.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM reviews WHERE standing_key = $1', [key]))[0]?.n);

  it('stores at most the key’s daily requests when they arrive at once', async () => {
    const app = createApp(deps({ reviewsPerHour: 100, reviewsPerKeyPerDay: 3 }));
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => post(app, `203.0.113.${i + 1}`, SUBJECT)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 202, 202, 202]);
    expect(await stored(SUBJECT)).toBe(3);
  });

  it('checks the client’s limit first, so a refused request counts toward no key', async () => {
    const app = createApp(deps({ reviewsPerHour: 2, reviewsPerKeyPerDay: 3 }));
    expect((await post(app, '203.0.113.7', SUBJECT)).status).toBe(202);
    expect((await post(app, '203.0.113.7', SUBJECT)).status).toBe(202);
    for (let i = 0; i < 5; i++) {
      const r = await post(app, '203.0.113.7', SUBJECT);
      expect(r.status).toBe(429);
      expect(apiErrorSchema.parse(await r.json()).error).toBe('rate_limited');
    }
    expect(await stored(SUBJECT)).toBe(2);
    // Another client can still ask for the same key: the refusals above counted for nothing.
    expect((await post(app, '198.51.100.1', SUBJECT)).status).toBe(202);
    expect(await stored(SUBJECT)).toBe(3);
  });

  it('answers a key that has used up its day with its open request, instead of locking it out', async () => {
    let t = NOW;
    const app = createApp(deps({ reviewsPerHour: 100, reviewsPerKeyPerDay: 2, now: () => (t += 1_000) }));
    const first = reviewAcceptedSchema.parse(await (await post(app, '203.0.113.7', SUBJECT)).json());
    const second = reviewAcceptedSchema.parse(await (await post(app, '203.0.113.7', SUBJECT)).json());
    const third = await post(app, '198.51.100.1', SUBJECT, 'the owner’s own request');
    expect(third.status).toBe(200);
    expect(reviewAcceptedSchema.parse(await third.json())).toEqual({ reviewId: second.reviewId, existing: true });
    expect(await stored(SUBJECT)).toBe(2);
    // Once the operator closed every request, a new one is stored again.
    await sql.query(`UPDATE reviews SET status = 'declined' WHERE id IN ($1::uuid, $2::uuid)`, [first.reviewId, second.reviewId]);
    expect((await post(app, '198.51.100.1', SUBJECT)).status).toBe(202);
    // Another key is not affected.
    expect((await post(app, '198.51.100.1', O2)).status).toBe(202);
  });

  it('calls the webhook with the new request’s id, and only for a stored request', async () => {
    const ids: string[] = [];
    const app = createApp(deps({ reviewsPerHour: 100, reviewsPerKeyPerDay: 1, onReviewStored: (id) => ids.push(id) }));
    const a = reviewAcceptedSchema.parse(await (await post(app, '203.0.113.7', SUBJECT)).json());
    expect((await post(app, '203.0.113.7', SUBJECT)).status).toBe(200);
    expect(ids).toEqual([a.reviewId]);
  });
});

describe('GET /v1/review/:id', () => {
  it('answers the status and the decision transaction, nothing else', async () => {
    const app = createApp(deps());
    const res = await app.request('/v1/review', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.7' },
      body: JSON.stringify({ key: SUBJECT, reason: 'private reason', contact: 'me@opentab.example' }),
    });
    const { reviewId } = reviewAcceptedSchema.parse(await res.json());
    const open = await app.request(`/v1/review/${reviewId}`, fromPublic('203.0.113.7'));
    expect(open.status).toBe(200);
    const body: unknown = await open.json();
    expect(reviewStatusSchema.parse(body)).toEqual({ status: 'open', txHash: null });
    expect(JSON.stringify(body)).not.toMatch(/private reason|opentab\.example|ab{2}/);
    await sql.query(`UPDATE reviews SET status = 'resolved', tx_hash = $2 WHERE id = $1::uuid`, [reviewId, 'cd'.repeat(32)]);
    expect(await (await app.request(`/v1/review/${reviewId}`)).json()).toEqual({ status: 'resolved', txHash: 'cd'.repeat(32) });
    await sql.query(`UPDATE reviews SET status = 'Odd Value', tx_hash = 'not a hash' WHERE id = $1::uuid`, [reviewId]);
    expect(await (await app.request(`/v1/review/${reviewId}`)).json()).toEqual({ status: 'unknown', txHash: null });
    expect((await app.request('/v1/review/7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d')).status).toBe(404);
    expect((await app.request('/v1/review/not-an-id')).status).toBe(400);
    expect((await app.request(`/v1/review/${reviewId.toUpperCase()}`)).status).toBe(400);
  });
});

describe('live transaction lookups', () => {
  const live: TxDetail = { hash: 'cd'.repeat(32), blockHeight: '5', at: '2026-11-19T00:00:00.000Z', sender: O2, sponsor: null, costMicroCcd: '1', costEurMicro: null, events: [], transfers: [] };

  /** A node that knows no transaction; counts its reads. */
  const unknown = (): { chain: LiveTxChain; reads: () => number } => {
    let n = 0;
    return {
      chain: {
        finalizedTxBlock: async () => {
          n += 1;
          return null;
        },
        blockItems: async () => [],
        blockInfo: async () => Promise.reject(new Error('unused')),
        rates: async () => Promise.reject(new Error('unused')),
      },
      reads: () => n,
    };
  };

  it('give each client a budget of node reads, and answers from memory cost nothing', async () => {
    const node = unknown();
    const app = createApp(deps({ liveTx: liveTxLookup(node.chain, WATCHED, { perClientPerMinute: 2, now: () => NOW }) }));
    const tx = (ip: string, hash: string): Promise<Response> => Promise.resolve(app.request(`/v1/tx/${hash}`, fromPublic(ip)));
    expect((await tx('203.0.113.7', 'a1'.repeat(32))).status).toBe(404);
    // The same hash again is answered from memory: it costs the client nothing.
    for (let i = 0; i < 5; i++) expect((await tx('203.0.113.7', 'a1'.repeat(32))).status).toBe(404);
    expect((await tx('203.0.113.7', 'b2'.repeat(32))).status).toBe(404);
    const third = await tx('203.0.113.7', 'c3'.repeat(32));
    expect(third.status).toBe(429);
    expect(apiErrorSchema.parse(await third.json()).error).toBe('rate_limited');
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(node.reads()).toBe(2);
    expect((await tx('198.51.100.1', 'c3'.repeat(32))).status).toBe(404);
  });

  it('keep one client from holding every lookup: its further lookups wait their turn, then 429', async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let reads = 0;
    const chain: LiveTxChain = {
      finalizedTxBlock: async () => {
        reads += 1;
        await gate;
        return null;
      },
      blockItems: async () => [],
      blockInfo: async () => Promise.reject(new Error('unused')),
      rates: async () => Promise.reject(new Error('unused')),
    };
    const app = createApp(deps({ liveTx: liveTxLookup(chain, WATCHED, { maxPending: 4, maxPerClient: 2, maxQueuedPerClient: 1 }) }));
    const tx = (ip: string, n: number): Promise<Response> => Promise.resolve(app.request(`/v1/tx/${n.toString(16).padStart(64, '0')}`, fromPublic(ip)));
    // One visitor's page asks for four unrecorded transactions at once: two read, one waits, one is refused.
    const mine = [tx('203.0.113.7', 1), tx('203.0.113.7', 2), tx('203.0.113.7', 3)];
    const refused = await tx('203.0.113.7', 4);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('5');
    // Another visitor still gets a place at once.
    const other = tx('198.51.100.1', 5);
    await new Promise((r) => setTimeout(r, 10));
    expect(reads).toBe(3);
    open();
    expect((await Promise.all([...mine, other])).map((r) => r.status)).toEqual([404, 404, 404, 404]);
    expect(reads).toBe(4);
  });

  it('answer 503 chain_busy with Retry-After when too many lookups wait for the node', async () => {
    const app = createApp(deps({ liveTx: async () => Promise.reject(new LiveTxBusyError('busy')) }));
    const res = await app.request(`/v1/tx/${live.hash}`, fromPublic('203.0.113.7'));
    expect(res.status).toBe(503);
    expect(apiErrorSchema.parse(await res.json()).error).toBe('chain_busy');
    expect(res.headers.get('retry-after')).toBe('5');
  });
});

describe('bounded positions', () => {
  it('refuses heights, indexes and event ids beyond the SQL types instead of failing with 500', async () => {
    const app = createApp(deps());
    const status = async (path: string, init?: RequestInit): Promise<number> => (await app.request(path, init)).status;
    expect(await status('/v1/bureau/events?since=9223372036854775807')).toBe(200);
    expect(await status('/v1/bureau/events?since=9223372036854775808')).toBe(400);
    expect(await status('/v1/bureau/events?since=99999999999999999999')).toBe(400);
    expect(await status(`/v1/bureau/events?since=${encodeCursor(['10', '2147483647', '2147483647'])}`)).toBe(200);
    expect(await status(`/v1/bureau/events?since=${encodeCursor(['10', '2147483648', '0'])}`)).toBe(400);
    expect(await status(`/v1/bureau/events?since=${encodeCursor(['10', '0', '99999999999'])}`)).toBe(400);
    expect(await status(`/v1/bureau/events?since=${encodeCursor(['9223372036854775808', '0', '0'])}`)).toBe(400);
    expect(await status('/v1/events', { headers: { 'last-event-id': '9223372036854775808' } })).toBe(400);
  });
});

describe('event streams per client', () => {
  it('refuses a client beyond its streams with 429, while others connect', async () => {
    hub.close();
    hub = new EventHub({ replay: async () => [], heartbeatMs: 60_000, maxPerClient: 2 });
    const app = createApp(deps());
    const open = [await app.request('/v1/events', fromPublic('203.0.113.7')), await app.request('/v1/events', fromPublic('203.0.113.7'))];
    expect(open.map((r) => r.status)).toEqual([200, 200]);
    const third = await app.request('/v1/events', fromPublic('203.0.113.7'));
    expect(third.status).toBe(429);
    expect(apiErrorSchema.parse(await third.json()).error).toBe('too_many_streams');
    const other = await app.request('/v1/events', fromPublic('198.51.100.1'));
    expect(other.status).toBe(200);
    for (const r of [...open, other]) await r.body?.cancel();
  });
});

describe('/healthz and the node', () => {
  it('is degraded when the node has not answered the follower for followerStaleMs, though the lag reads 0', async () => {
    const at = (tipReadAtMs: number | null): AppDeps['status'] => () => ({ follower: { height: 10n, tip: 10n, halted: null, tipReadAtMs }, cis8004: 'done', cis8: 'done' });
    const fresh = await (await createApp(deps({ status: at(NOW - 5_000) })).request('/healthz')).json();
    expect(healthSchema.parse(fresh)).toMatchObject({ status: 'ok', follower: { lag: '0', tipReadAt: '2026-11-29T11:59:55.000Z' } });
    const stale = healthSchema.parse(await (await createApp(deps({ status: at(NOW - 91_000), followerStaleMs: 90_000 })).request('/healthz')).json());
    expect(stale).toMatchObject({ status: 'degraded', follower: { lag: '0', tipReadAt: '2026-11-29T11:58:29.000Z' } });
    expect(healthSchema.parse(await (await createApp(deps({ status: at(null) })).request('/healthz')).json())).toMatchObject({ status: 'degraded', follower: { tipReadAt: null } });
    // A status that does not track it (an older follower) is read by its lag alone, as before.
    const untracked = await createApp(deps({ status: () => ({ follower: { height: 10n, tip: 10n, halted: null }, cis8004: 'done', cis8: 'done' }) })).request('/healthz');
    expect(healthSchema.parse(await untracked.json())).toMatchObject({ status: 'ok' });
  });
});

describe('the review webhook', () => {
  it('posts the id and time only, never the key, reason or contact, and never logs the URL', async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const logged: { msg: string; fields: LogFields | undefined }[] = [];
    const log = (_level: string, msg: string, fields?: LogFields): void => void logged.push({ msg, fields });
    const notify = reviewWebhook('https://hooks.opentab.example/T0KEN', log, {
      now: () => NOW,
      fetch: async (url, init) => {
        sent.push({ url, init });
        return new Response('nope', { status: 500 });
      },
    });
    notify('7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d');
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.init.method).toBe('POST');
    const body = JSON.parse(String(sent[0]?.init.body)) as Record<string, string>;
    expect(body).toEqual(reviewWebhookBody('7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d', NOW));
    expect(Object.keys(body).sort()).toEqual(['at', 'content', 'reviewId', 'text', 'type']);
    expect(body.text).toBe('OpenTab: new review request 7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d');
    expect(logged).toEqual([{ msg: 'review webhook refused', fields: { reviewId: '7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d', status: 500 } }]);
    expect(JSON.stringify(logged)).not.toContain('T0KEN');
    // A network failure is logged by name and does not throw.
    const failing = reviewWebhook('https://hooks.opentab.example/T0KEN', log, { fetch: async () => Promise.reject(new TypeError('fetch failed')) });
    expect(() => failing('x')).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
    expect(logged.at(-1)).toEqual({ msg: 'review webhook failed', fields: { reviewId: 'x', error: 'TypeError' } });
  });
});
