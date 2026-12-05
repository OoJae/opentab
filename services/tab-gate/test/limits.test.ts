/**
 * The gate's bounds on calls: the unacknowledged charges of a tab (COR-6), the pending timeout
 * against the upstream timeout (COR-27), the per-client bucket of refused paid, status and close
 * requests (SEC-9), a body that fails part way (COR-16), and what /metrics counts (paid calls, the
 * finalized-block watcher).
 */
import { decodeReceiptV1 } from '@opentab/codec';
import { type ChainEventHandler, type ChainEventSource, type ChainEventSourceStats } from '@opentab/seller';
import { afterEach, describe, expect, it } from 'vitest';
import { createTabGate, DEFAULT_GATE_MAX_TAB_ID_AHEAD, parsePrices, RefusalLimiter } from '../src/index.js';
import { finalizedWatcher } from '../src/main.js';
import { IdempotentFacilitator } from './exactFacilitator.js';
import { BUREAU, decodeB64, exactHeader, type Fixture, fixture, FakeBureau, GENESIS, PAY_TO, PRICES, PUBLIC, SELLER_TOKEN, T0, testSeed, voucherHeader } from './helpers.js';

let f: Fixture | undefined;

afterEach(async () => {
  await f?.close();
  f = undefined;
});

function fx(): Fixture {
  if (f === undefined) throw new Error('no fixture');
  return f;
}

const req = (path: string, init: RequestInit = {}) => fx().gate.app.request(`${PUBLIC}${path}`, init);

/** A paid call: `method path` with a seq-1 voucher on `lane`, from the client at `ip` (X-Real-IP). */
function paid(method: 'GET' | 'POST', path: string, opts: { lane?: number; ip?: string; tabId?: bigint; seed?: Uint8Array; maxPrice?: bigint } = {}) {
  const { header } = voucherHeader(method, path, {
    ...(opts.lane === undefined ? {} : { lane: opts.lane }),
    ...(opts.maxPrice === undefined ? {} : { maxPrice: opts.maxPrice }),
    ...(opts.tabId === undefined ? {} : { tabId: opts.tabId }),
    ...(opts.seed === undefined ? {} : { seed: opts.seed }),
  });
  return req(path, { method, headers: { 'PAYMENT-SIGNATURE': header, ...(opts.ip === undefined ? {} : { 'x-real-ip': opts.ip }) } });
}

function receiptOf(res: Response) {
  const pr = decodeB64<{ receipt: string }>(res.headers.get('PAYMENT-RESPONSE'));
  return decodeReceiptV1(Buffer.from(pr.receipt, 'hex'));
}

/** Counts the bureau's tabOf reads. */
function countTabReads(bureau: FakeBureau): { readonly count: number } {
  const counter = { count: 0 };
  const read = bureau.tabOf.bind(bureau);
  bureau.tabOf = async (id) => {
    counter.count++;
    return read(id);
  };
  return counter;
}

describe('charges no voucher acknowledges yet (COR-6)', () => {
  // Meter's shape: a cheap data route and an expensive ask (here 1,000 and 100,000 microCCD).
  const MIXED = parsePrices('{"GET /v1/quote": "1000", "POST /v1/ask": "100000"}');
  const ASK = 100_000n;

  it('lets two of the dearest calls stand unacknowledged by default, and refuses a third, uncharged', async () => {
    f = await fixture({ prices: MIXED });
    // Two asks, plus the cheapest call on every one of 16 lanes.
    expect(fx().gate.engine.config.maxUnproven).toBe(2n * ASK + 16n * 1_000n);
    expect((await paid('POST', '/v1/ask', { lane: 0, maxPrice: ASK })).status).toBe(200);
    expect((await paid('POST', '/v1/ask', { lane: 1, maxPrice: ASK })).status).toBe(200);
    const refused = await paid('POST', '/v1/ask', { lane: 2, maxPrice: ASK });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: 'unproven_limit', limit: '216000', unproven: '300000' });
    expect(refused.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(fx().upstream.calls).toHaveLength(2);
    // A data call still runs on another lane beside the two asks.
    const data = await paid('GET', '/v1/quote', { lane: 3 });
    expect(data.status).toBe(200);
    expect(receiptOf(data).charged).toBe(1_000n);
  });

  it('never refuses the cheapest calls on every lane, nor any call of a one-price gate', async () => {
    f = await fixture({ prices: parsePrices('{"GET /v1/*": "1000"}') });
    expect(fx().gate.engine.config.maxUnproven).toBe(18_000n);
    for (let lane = 0; lane < 4; lane++) {
      const res = await paid('GET', '/v1/quote', { lane });
      expect(res.status).toBe(200);
      expect(receiptOf(res).charged).toBe(1_000n);
    }
  });

  it('takes another bound, or none, and refuses one below the highest price', async () => {
    f = await fixture({ prices: MIXED, maxUnprovenMicroCcd: null });
    expect(fx().gate.engine.config.maxUnproven).toBeNull();
    for (let lane = 0; lane < 3; lane++) expect((await paid('POST', '/v1/ask', { lane, maxPrice: ASK })).status).toBe(200);
    await expect(fixture({ prices: MIXED, maxUnprovenMicroCcd: ASK - 1n })).rejects.toThrow(/highest price/);
    await f.close();
    f = await fixture({ prices: MIXED, maxUnprovenMicroCcd: ASK });
    expect((await paid('POST', '/v1/ask', { lane: 0, maxPrice: ASK })).status).toBe(200);
    expect((await paid('POST', '/v1/ask', { lane: 1, maxPrice: ASK })).status).toBe(409);
  });
});

describe('the pending timeout against the upstream timeout (COR-27)', () => {
  const base = {
    genesis: GENESIS,
    bureau: BUREAU,
    sellerToken: SELLER_TOKEN,
    publicUrl: PUBLIC,
    payTo: PAY_TO,
    upstream: new URL('https://upstream.internal'),
    prices: parsePrices(PRICES),
    mode: 'full' as const,
  };
  const build = (over: { upstreamTimeoutMs?: number; pendingTimeoutMs?: number }) =>
    createTabGate({
      config: { ...base, ...over },
      signer: {} as never,
      bureau: new FakeBureau(),
      store: {} as never,
      relay: {} as never,
      handshakeChain: {} as never,
    });

  it('derives the pending timeout from the upstream timeout, and refuses one at or below it', () => {
    expect(build({}).engine.config.pendingTimeoutMs).toBe(120_000n);
    expect(build({ upstreamTimeoutMs: 100_000 }).engine.config.pendingTimeoutMs).toBe(130_000n);
    expect(build({ upstreamTimeoutMs: 60_000, pendingTimeoutMs: 90_000 }).engine.config.pendingTimeoutMs).toBe(90_000n);
    expect(() => build({ upstreamTimeoutMs: 120_000, pendingTimeoutMs: 120_000 })).toThrow(/pending timeout/);
    expect(() => build({ upstreamTimeoutMs: 200_000, pendingTimeoutMs: 120_000 })).toThrow(/pending timeout/);
  });
});

describe('refused paid, status and close requests per client (SEC-9)', () => {
  const FORGER = testSeed('not the line key');

  it('answers a client past its refusals 429 before any chain read, and never slows a client whose calls are served', async () => {
    f = await fixture({ paidRefusalLimit: { capacity: 2, refillPerSecond: 0.001 }, handshake: { proxy: 'railway' } });
    const reads = countTabReads(fx().bureau);
    // Served calls never count: more calls than the bucket holds, all on one client.
    for (let lane = 0; lane < 4; lane++) expect((await paid('GET', '/v1/quote', { lane, ip: '203.0.113.5' })).status).toBe(200);
    // Forged vouchers for fresh tab ids each cost a chain read, until the bucket is empty.
    expect((await paid('GET', '/v1/quote', { ip: '198.51.100.7', tabId: 5n, seed: FORGER })).status).toBe(402);
    expect((await paid('GET', '/v1/quote', { ip: '198.51.100.7', tabId: 6n, seed: FORGER })).status).toBe(402);
    const before = reads.count;
    const limited = await paid('GET', '/v1/quote', { ip: '198.51.100.7', tabId: 7n, seed: FORGER });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    // The status and close routes share the client's bucket.
    expect((await req('/tab/8', { headers: { 'x-real-ip': '198.51.100.7' } })).status).toBe(429);
    expect((await req('/tab/8/close', { method: 'POST', headers: { 'x-real-ip': '198.51.100.7' }, body: '{}' })).status).toBe(429);
    expect(reads.count).toBe(before);
    expect(fx().gate.metrics.get('tabgate_rate_limited_total', { route: 'paid' })).toBe(1n);
    expect(fx().gate.metrics.get('tabgate_rate_limited_total', { route: 'status' })).toBe(1n);
    // Another client has its own bucket; an unpaid request is never limited (its 402 reads nothing).
    expect((await paid('GET', '/v1/quote', { ip: '203.0.113.6', tabId: 9n, seed: FORGER })).status).toBe(402);
    expect((await req('/v1/quote', { headers: { 'x-real-ip': '198.51.100.7' } })).status).toBe(402);
  });

  it("a client sharing a buyer's address (a cloud provider's outbound address) cannot drain the buyer's calls with forged vouchers", async () => {
    f = await fixture({ paidRefusalLimit: { capacity: 2, refillPerSecond: 0.001 }, handshake: { proxy: 'railway' } });
    const shared = '203.0.113.5';
    // The buyer's first call verifies its signature on its tab.
    expect((await paid('GET', '/v1/quote', { lane: 0, ip: shared })).status).toBe(200);
    // Another tenant at the same address drains the address's bucket with forged vouchers for fresh tab ids.
    for (const tabId of [5n, 6n]) expect((await paid('GET', '/v1/quote', { ip: shared, tabId, seed: FORGER })).status).toBe(402);
    expect((await paid('GET', '/v1/quote', { ip: shared, tabId: 7n, seed: FORGER })).status).toBe(429);
    // Before the fix the buyer's next call was refused 429 too; its tab skips the bucket now.
    expect((await paid('GET', '/v1/quote', { lane: 1, ip: shared })).status).toBe(200);
    // Forged vouchers naming the buyer's tab are refused, read nothing new (the tab is cached) and never block it.
    const reads = countTabReads(fx().bureau);
    for (let i = 0; i < 5; i++) expect((await paid('GET', '/v1/quote', { lane: 2, ip: shared, seed: FORGER })).status).toBe(402);
    expect(reads.count).toBe(0);
    expect((await paid('GET', '/v1/quote', { lane: 2, ip: shared })).status).toBe(200);
  });

  it('counts requests sent at once at once: a concurrent flood reads the chain no more often than the bucket holds', async () => {
    f = await fixture({ paidRefusalLimit: { capacity: 2, refillPerSecond: 0.001 }, handshake: { proxy: 'railway' } });
    const reads = countTabReads(fx().bureau);
    const flood = await Promise.all(
      Array.from({ length: 20 }, (_, i) => paid('GET', '/v1/quote', { ip: '198.51.100.7', tabId: 5n + BigInt(i), seed: FORGER })),
    );
    const statuses = flood.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 402)).toHaveLength(2);
    expect(statuses.filter((s) => s === 429)).toHaveLength(18);
    expect(reads.count).toBe(2);
    expect(fx().gate.metrics.get('tabgate_rate_limited_total', { route: 'paid' })).toBe(18n);
  });

  it("holds a served call's token only while it is checked: a burst on every lane leaves the bucket full", async () => {
    f = await fixture({ paidRefusalLimit: { capacity: 4, refillPerSecond: 0.001 }, handshake: { proxy: 'railway' } });
    // The upstream holds every call until released: the calls are in flight, past their checks.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    fx().upstream.respond = async () => {
      await held;
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const burst = Promise.all([0, 1, 2, 3].map((lane) => paid('GET', '/v1/quote', { lane, ip: '203.0.113.5' })));
    for (let i = 0; i < 100 && fx().upstream.calls.length < 4; i++) await new Promise((r) => setTimeout(r, 2));
    expect(fx().upstream.calls).toHaveLength(4);
    // Four calls in flight hold no token: another request of the client is still checked.
    expect((await paid('GET', '/v1/quote', { ip: '203.0.113.5', tabId: 10n, seed: FORGER })).status).toBe(402);
    release();
    expect((await burst).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    fx().upstream.respond = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    // One refusal so far: three more fit, the fifth does not.
    const forged = await Promise.all([5n, 6n, 7n].map((tabId) => paid('GET', '/v1/quote', { ip: '203.0.113.5', tabId, seed: FORGER })));
    expect(forged.map((r) => r.status)).toEqual([402, 402, 402]);
    expect((await paid('GET', '/v1/quote', { ip: '203.0.113.5', tabId: 9n, seed: FORGER })).status).toBe(429);
  });

  it('gives back the token of an answer that is not a refusal', async () => {
    f = await fixture({ paidRefusalLimit: { capacity: 4, refillPerSecond: 0.001 }, handshake: { proxy: 'railway' } });
    const burst = await Promise.all([0, 1, 2, 3].map((lane) => paid('GET', '/v1/quote', { lane, ip: '203.0.113.5' })));
    expect(burst.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    // Every token came back: four refusals still fit, the fifth does not.
    const forged = await Promise.all([5n, 6n, 7n, 8n].map((tabId) => paid('GET', '/v1/quote', { ip: '203.0.113.5', tabId, seed: FORGER })));
    expect(forged.map((r) => r.status)).toEqual([402, 402, 402, 402]);
    expect((await paid('GET', '/v1/quote', { ip: '203.0.113.5', tabId: 9n, seed: FORGER })).status).toBe(429);
  });

  it('counts answers the chain could not be read for: while the node fails, forged requests are not read for free', async () => {
    f = await fixture({ paidRefusalLimit: { capacity: 2, refillPerSecond: 0.001 } });
    let reads = 0;
    fx().bureau.tabOf = async () => {
      reads++;
      throw new Error('UNAVAILABLE: 429 Too Many Requests');
    };
    for (const tabId of [5n, 6n]) {
      const res = await paid('GET', '/v1/quote', { tabId, seed: FORGER });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'chain_unavailable' });
    }
    expect((await paid('GET', '/v1/quote', { tabId: 7n, seed: FORGER })).status).toBe(429);
    expect((await req('/tab/7')).status).toBe(429);
    expect(reads).toBe(2);
  });

  it("never counts the upstream's own 4xx answers to exact payments, which nothing settled", async () => {
    const fac = new IdempotentFacilitator();
    f = await fixture({ paidRefusalLimit: { capacity: 1, refillPerSecond: 0.001 } }, { exact: fac.offer });
    fx().upstream.respond = () => new Response('{"error":"no such agent"}', { status: 404, headers: { 'content-type': 'application/json' } });
    for (const marker of ['a', 'b', 'c']) {
      const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader({ marker, nonce: marker.charCodeAt(0) }) } });
      expect(res.status).toBe(404);
    }
    expect(fac.transfers).toBe(0);
  });

  it('refuses tab ids more than 100 above any tab that exists without reading them: the bound is probed at most once per interval', async () => {
    f = await fixture();
    expect(fx().gate.engine.config.maxTabIdAhead).toBe(DEFAULT_GATE_MAX_TAB_ID_AHEAD);
    expect((await paid('GET', '/v1/quote')).status).toBe(200);
    const reads = countTabReads(fx().bureau);
    const far = await paid('GET', '/v1/quote', { tabId: 4n + 101n, seed: FORGER });
    expect(far.status).toBe(402);
    expect(await far.json()).toMatchObject({ error: 'unknown_tab' });
    // One probe of the bound (tab 104, which does not exist), never the id asked for; then none.
    expect(reads.count).toBe(1);
    for (const tabId of [4n + 102n, 4n + 5_000n]) expect((await paid('GET', '/v1/quote', { tabId, seed: FORGER })).status).toBe(402);
    expect(reads.count).toBe(1);
    // Within the bound, the tab is read (it does not exist either).
    expect((await paid('GET', '/v1/quote', { tabId: 4n + 100n, seed: FORGER })).status).toBe(402);
    expect(reads.count).toBe(2);
    await f.close();
    f = await fixture({ maxTabIdAhead: 1_000n });
    expect(fx().gate.engine.config.maxTabIdAhead).toBe(1_000n);
  });

  it('refills over time and forgets the least recently refused client beyond its bound', () => {
    let now = 0;
    const limiter = new RefusalLimiter({ capacity: 2, refillPerSecond: 1, maxKeys: 2 }, () => now);
    expect(limiter.retryAfter('a')).toBeNull();
    limiter.charge('a', 2);
    expect(limiter.retryAfter('a')).toBe(1);
    now = 1_000;
    expect(limiter.retryAfter('a')).toBeNull();
    limiter.charge('a', 5);
    limiter.charge('b');
    limiter.charge('c');
    // `a` was dropped: it starts again with a full bucket.
    expect(limiter.retryAfter('a')).toBeNull();
    expect(() => new RefusalLimiter({ capacity: 0, refillPerSecond: 1 })).toThrow();
  });

  it('takes a token per admitted request, gives it back on refund, and lets a flood be paid back', () => {
    let now = 0;
    const limiter = new RefusalLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);
    expect(limiter.admit('a')).toBeNull();
    expect(limiter.admit('a')).toBeNull();
    // Both tokens are taken by requests still being checked: a third waits.
    expect(limiter.admit('a')).toBe(1);
    limiter.refund('a');
    expect(limiter.admit('a')).toBeNull();
    // Refunds never fill a bucket beyond its burst.
    for (let i = 0; i < 5; i++) limiter.refund('a');
    expect(limiter.admit('a')).toBeNull();
    expect(limiter.admit('a')).toBeNull();
    expect(limiter.admit('a')).not.toBeNull();
    // Further refusals take the bucket down to minus its burst, no lower: 3 s to the next request.
    limiter.charge('a', 10);
    expect(limiter.admit('a')).toBe(3);
    now = 2_000;
    expect(limiter.admit('a')).toBe(1);
    now = 3_000;
    expect(limiter.admit('a')).toBeNull();
    // Nothing to give back for a client never seen.
    limiter.refund('b');
    expect(limiter.retryAfter('b')).toBeNull();
  });
});

describe('an upstream body that fails part way (COR-16)', () => {
  it('is answered 502 charged 0 with a receipt, and the lane moves on at once', async () => {
    f = await fixture();
    fx().upstream.respond = () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) controller.error(new Error('upstream reset'));
          else controller.enqueue(new TextEncoder().encode('{"partial":'));
          sent = true;
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const res = await paid('GET', '/v1/quote', { lane: 0 });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: 'upstream_failed' });
    expect(receiptOf(res)).toMatchObject({ lane: 0, seq: 1n, charged: 0n });
    expect(fx().gate.metrics.get('tabgate_paid_calls_total', { payment: 'tab', via: 'http' })).toBe(0n);
    // Nothing holds the lane.
    expect(await fx().gate.engine.laneSnapshot(4n)).toHaveLength(1);
  });
});

describe('/metrics', () => {
  it('counts paid calls by charged receipts only', async () => {
    f = await fixture();
    fx().upstream.respond = () => new Response('{"error":"nope"}', { status: 404, headers: { 'content-type': 'application/json' } });
    const free = await paid('GET', '/v1/quote', { lane: 0 });
    expect(free.status).toBe(404);
    expect(receiptOf(free).charged).toBe(0n);
    fx().upstream.respond = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    expect((await paid('GET', '/v1/quote', { lane: 1 })).status).toBe(200);
    expect(fx().gate.metrics.get('tabgate_paid_calls_total', { payment: 'tab', via: 'http' })).toBe(1n);
    expect(fx().gate.metrics.render()).toContain('tabgate_paid_calls_total{payment="tab",via="http"} 1');
  });

  it("reports the finalized-block watcher's streams, errors and last block", async () => {
    const stats: ChainEventSourceStats = { streams: 3, errors: 2, blocks: 40, lastBlockHeight: 1234n, lastBlockAtMs: T0 };
    const events: ChainEventSource = { subscribe: (_h: ChainEventHandler) => () => {}, stats };
    const gate = createTabGate({
      config: { genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN, publicUrl: PUBLIC, payTo: PAY_TO, upstream: new URL('https://u.internal'), prices: parsePrices(PRICES), mode: 'full' },
      signer: {} as never,
      bureau: new FakeBureau(),
      store: {} as never,
      relay: {} as never,
      handshakeChain: {} as never,
      events,
    });
    const text = gate.metrics.render();
    expect(text).toContain('tabgate_watcher_streams_total 3');
    expect(text).toContain('tabgate_watcher_errors_total 2');
    expect(text).toContain('tabgate_watcher_blocks_total 40');
    expect(text).toContain('tabgate_watcher_last_block_height 1234');
    expect(text).toContain(`tabgate_watcher_last_block_seconds ${Math.floor(T0 / 1000)}`);
  });

  it("logs the watcher's stream errors", async () => {
    const logged: { level: string; msg: string; fields: Record<string, unknown> | undefined }[] = [];
    let streams = 0;
    const client = {
      async *getFinalizedBlocks() {
        streams++;
        if (streams === 1) throw new Error('UNAVAILABLE: 429 Too Many Requests');
        await new Promise(() => {});
        yield* [];
      },
      async *getBlockTransactionEvents() {},
    } as unknown as Parameters<typeof finalizedWatcher>[0];
    const watcher = finalizedWatcher(client, BUREAU, (level, msg, fields) => logged.push({ level, msg, fields }));
    const stop = watcher.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 20));
    stop();
    expect(logged).toEqual([
      {
        level: 'warn',
        msg: expect.stringContaining('finalized-block stream failed; reconnecting'),
        fields: { error: 'UNAVAILABLE: 429 Too Many Requests', errors: 1, lastBlockHeight: null },
      },
    ]);
    expect(watcher.stats.errors).toBe(1);
  });
});
