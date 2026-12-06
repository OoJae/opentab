import {
  contractAddress,
  decodeReceiptV1,
  decodeVoucherV1,
  ed25519KeyId,
  ed25519PublicKey,
  receiptHash,
  ReceiptV1Codec,
  responseHash,
  sha256,
  toHex,
  utf8,
  zeroHash,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { SellerEngine, SellerError, sellerConfig, SpendGate, SqliteSellerStore, TAB_BOUND_MAX_READS, unprovenAfter } from '../src/index.js';
import { BUREAU, BUYER_SEED, CCD, FakeBureau, type Fixture, GENESIS, HOUR, makeLine, makeTab, MutableClock, OTHER_SEED, SeedSellerSigner, SELLER_PUB, SELLER_TOKEN, serve, setup, T0, TestBuyer } from './helpers.js';

const REQ = { method: 'GET', pathAndQuery: '/data', body: new Uint8Array() };

async function refusal(p: Promise<unknown>): Promise<SellerError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SellerError) return e;
    throw e;
  }
  throw new Error('expected a SellerError');
}

async function laneTotal(f: Fixture): Promise<bigint> {
  return (await f.engine.laneSnapshot(f.tabId)).reduce((s, r) => s + r.receipt.chargedCumulative, 0n);
}

describe('SellerEngine: admitting vouchers and issuing receipts', () => {
  it('serves a first call and signs a receipt that continues the lane', async () => {
    const f = setup();
    const { voucher, payment } = f.buyer.voucher({ maxPrice: 2n * CCD });
    const begun = await f.engine.begin(payment, REQ, CCD);
    expect(begun.kind).toBe('serve');
    if (begun.kind !== 'serve') return;
    expect(toHex(begun.ticket.commitmentId)).toBe(toHex(sha256(payment.voucherBytes)));
    const body = utf8('{"answer":42}');
    const done = await f.engine.complete(begun.ticket, {
      charge: 600_000n,
      response: { status: 200, contentType: 'application/json', body },
      retain: true,
    });
    expect(done.fresh).toBe(true);
    const r = done.receipt.receipt;
    expect(ReceiptV1Codec.verify(r, done.receipt.sig, SELLER_PUB)).toBe(true);
    expect(r).toMatchObject({ tabId: f.tabId, lane: 0, seq: 1n, charged: 600_000n, chargedCumulative: 600_000n });
    expect(toHex(r.voucherHash)).toBe(toHex(sha256(payment.voucherBytes)));
    expect(toHex(r.responseHash)).toBe(toHex(responseHash(body)));
    expect(r.issuedAt).toBe(f.clock.now);
    expect(voucher.seq).toBe(1n);

    // The next voucher continues from the receipt: acked cumulative and the receipt hash.
    f.buyer.accept(done.receipt.bytes, done.receipt.sig);
    f.clock.advance(1000n);
    const second = await serve(f, { charge: 400_000n });
    expect(second).toMatchObject({ seq: 2n, charged: 400_000n, chargedCumulative: CCD });
  });

  it('clamps the charge to the route price (never above the voucher max_price)', async () => {
    const f = setup();
    const r = await serve(f, { price: CCD, charge: 5n * CCD, maxPrice: 3n * CCD });
    expect(r.charged).toBe(CCD);
    const z = await serve(f, { price: CCD, charge: -5n });
    expect(z.charged).toBe(0n);
  });

  it('returns the same receipt for a duplicate voucher and never charges it twice', async () => {
    const f = setup();
    const { payment } = f.buyer.voucher();
    const begun = await f.engine.begin(payment, REQ, CCD);
    if (begun.kind !== 'serve') throw new Error('serve');
    const stored = { status: 200, contentType: 'text/plain', body: utf8('hello') };
    const done = await f.engine.complete(begun.ticket, { charge: CCD, response: stored, retain: true });

    for (let i = 0; i < 3; i++) {
      const again = await f.engine.begin(payment, REQ, CCD);
      expect(again.kind).toBe('replay');
      if (again.kind !== 'replay') return;
      expect(toHex(again.receipt.bytes)).toBe(toHex(done.receipt.bytes));
      expect(toHex(again.receipt.sig)).toBe(toHex(done.receipt.sig));
      expect(again.response).toEqual(stored);
    }
    expect(await laneTotal(f)).toBe(CCD);
    expect(f.signer.calls.filter((c) => c === 'receipt')).toHaveLength(1);
    // A replay is answered even after the freshness window.
    f.clock.advance(HOUR);
    expect((await f.engine.begin(payment, REQ, CCD)).kind).toBe('replay');
  });

  it('refuses a duplicate while the first is in flight, and a replay with another signature', async () => {
    const f = setup();
    const { payment } = f.buyer.voucher();
    await f.engine.begin(payment, REQ, CCD);
    expect((await refusal(f.engine.begin(payment, REQ, CCD))).code).toBe('voucher_in_flight');
    const forged = { ...payment, sig: new Uint8Array(64).fill(7) };
    expect((await refusal(f.engine.begin(forged, REQ, CCD))).code).toBe('voucher_conflict');
  });

  it('answers out-of-order seq with a corrective snapshot of the last receipt per lane', async () => {
    const f = setup();
    const r1 = await serve(f, { lane: 0 });
    await serve(f, { lane: 1 });
    // Skip ahead: seq 3 on lane 0 while the last receipt is seq 1.
    const { payment } = f.buyer.voucher({ lane: 0, over: { seq: 3n } });
    const err = await refusal(f.engine.begin(payment, REQ, CCD));
    expect(err.status).toBe(402);
    expect(err.code).toBe('lane_out_of_sync');
    expect(err.details['mismatch']).toBe('seq');
    const lanes = err.details['lanes'] as { lane: number; seq: string; receipt: string; sig: string }[];
    expect(lanes.map((l) => [l.lane, l.seq])).toEqual([
      [0, '1'],
      [1, '1'],
    ]);
    const snap = decodeReceiptV1(Buffer.from(lanes[0]!.receipt, 'hex'));
    expect(toHex(receiptHash(snap))).toBe(toHex(receiptHash(r1)));
    expect(ReceiptV1Codec.verify(snap, Buffer.from(lanes[0]!.sig, 'hex'), SELLER_PUB)).toBe(true);

    // A buyer that lost state (seq 1 again, different request) gets the same correction.
    const lost = f.buyer.voucher({ lane: 0, path: '/other', over: { seq: 1n, ackedCumulative: 0n, prevReceiptHash: zeroHash() } });
    const err2 = await refusal(f.engine.begin(lost.payment, { ...REQ, pathAndQuery: '/other' }, CCD));
    expect(err2.code).toBe('lane_out_of_sync');
  });

  it("refuses a voucher dated no later than the lane's previous voucher (spec §2.4, COR-22)", async () => {
    const f = setup();
    await serve(f, { lane: 0 });
    const head = (await f.engine.laneSnapshot(f.tabId))[0]!;
    const previous = decodeVoucherV1(head.voucher!).issuedAt;
    for (const issuedAt of [previous, previous - 1n]) {
      const { payment } = f.buyer.voucher({ lane: 0, issuedAt });
      const err = await refusal(f.engine.begin(payment, REQ, CCD));
      expect([err.status, err.code]).toEqual([402, 'voucher_stale']);
    }
    // One millisecond later continues the lane; another lane has its own clock.
    expect((await serve(f, { lane: 1, issuedAt: previous })).seq).toBe(1n);
    const { payment } = f.buyer.voucher({ lane: 0, issuedAt: previous + 1n });
    expect((await f.engine.begin(payment, REQ, CCD)).kind).toBe('serve');
  });

  it('refuses a voucher whose acked cumulative decreases (or differs) and a wrong prev_receipt_hash', async () => {
    const f = setup();
    await serve(f, { charge: CCD });
    const lower = f.buyer.voucher({ over: { ackedCumulative: CCD - 1n } });
    const e1 = await refusal(f.engine.begin(lower.payment, REQ, CCD));
    expect([e1.code, e1.details['mismatch']]).toEqual(['lane_out_of_sync', 'acked_cumulative']);
    const higher = f.buyer.voucher({ over: { ackedCumulative: CCD + 1n } });
    expect((await refusal(f.engine.begin(higher.payment, REQ, CCD))).details['mismatch']).toBe('acked_cumulative');
    const badPrev = f.buyer.voucher({ over: { prevReceiptHash: sha256(utf8('nope')) } });
    expect((await refusal(f.engine.begin(badPrev.payment, REQ, CCD))).details['mismatch']).toBe('prev_receipt_hash');
    const first = f.buyer.voucher({ over: { seq: 0n } });
    expect((await refusal(f.engine.begin(first.payment, REQ, CCD))).details['mismatch']).toBe('seq');
  });

  it('refuses a call that would take the tab over its limit, counting in-flight calls on other lanes', async () => {
    const f = setup({ tab: { limit: 3n * CCD } });
    await serve(f, { lane: 0, charge: CCD, price: CCD });
    // Lane 1 in flight with a 1 CCD reservation.
    const inflight = f.buyer.voucher({ lane: 1 });
    expect((await f.engine.begin(inflight.payment, REQ, CCD)).kind).toBe('serve');
    // 1 receipted + 1 in flight + 1 = 3: allowed.
    const ok = f.buyer.voucher({ lane: 2 });
    expect((await f.engine.begin(ok.payment, REQ, CCD)).kind).toBe('serve');
    // 1 + 1 + 1 in flight + 1 = 4 > 3.
    const over = f.buyer.voucher({ lane: 3 });
    const err = await refusal(f.engine.begin(over.payment, REQ, CCD));
    expect([err.status, err.code, err.details['reason']]).toEqual([403, 'over_limit', 'OverLimit']);
  });

  it('stops counting a stale in-flight call on another lane against the limit', async () => {
    const f = setup({ tab: { limit: 2n * CCD } });
    await f.engine.begin(f.buyer.voucher({ lane: 1 }).payment, REQ, CCD);
    await f.engine.begin(f.buyer.voucher({ lane: 2 }).payment, REQ, CCD);
    expect((await refusal(f.engine.begin(f.buyer.voucher({ lane: 0 }).payment, REQ, CCD))).code).toBe('over_limit');
    f.clock.advance(120_000n);
    expect((await f.engine.begin(f.buyer.voucher({ lane: 0 }).payment, REQ, CCD)).kind).toBe('serve');
  });

  it('counts settled_total when deciding the limit', async () => {
    const f = setup({ tab: { limit: 2n * CCD } });
    await serve(f, { charge: CCD });
    await serve(f, { charge: CCD });
    expect((await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD))).code).toBe('over_limit');
    f.bureau.update(f.tabId, { settledTotal: 2n * CCD, lanes: [{ seq: 2n, chargedCumulative: 2n * CCD }, ...makeLanes(3)] });
    f.gate.invalidateTab(f.tabId);
    expect((await f.engine.begin(f.buyer.voucher().payment, REQ, CCD)).kind).toBe('serve');
  });

  it('refuses a voucher whose max_price is below the route price', async () => {
    const f = setup();
    const { payment } = f.buyer.voucher({ maxPrice: CCD - 1n });
    const err = await refusal(f.engine.begin(payment, REQ, CCD));
    expect([err.status, err.code, err.details['price']]).toEqual([402, 'max_price_too_low', CCD.toString()]);
  });

  it("refuses a voucher signed by a key other than the line's pinned key", async () => {
    const f = setup();
    const { payment } = f.buyer.voucher({ seed: OTHER_SEED });
    const err = await refusal(f.engine.begin(payment, REQ, CCD));
    expect([err.status, err.code]).toEqual([402, 'bad_signature']);
  });

  it('refuses when the line pins a key that is neither a ccdtab:session-v1 ed25519 key nor an eip155 secp256k1 key', async () => {
    const f = setup({ line: { sessionKey: ed25519KeyId(ed25519PublicKey(BUYER_SEED), 'ccdtab:attestor-v1') } });
    const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
    expect([err.status, err.code, err.message]).toEqual([403, 'key_not_bound', 'the line does not pin a supported session key']);
  });

  it('refuses the next call once a CIS-8 revocation of the buyer key arrives, despite a cached Go', async () => {
    const f = setup();
    await serve(f);
    f.bureau.noGo.set(f.tabId, 'KeyRevokedOrDisplaced');
    await serve(f); // the cached Go still applies
    f.gate.apply({ source: 'cis8', event: { type: 'ExternalKeyRevoked', owner: new Uint8Array(32), externalKey: makeLine().sessionKey } });
    const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
    expect([err.status, err.code]).toEqual([403, 'key_revoked_or_displaced']);
  });

  it('refuses a displaced or revoked buyer key through check_spend (403 with the reason)', async () => {
    const f = setup();
    f.bureau.noGo.set(f.tabId, 'KeyRevokedOrDisplaced');
    const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
    expect(err.status).toBe(403);
    expect(err.code).toBe('key_revoked_or_displaced');
    expect(err.details).toMatchObject({ reason: 'KeyRevokedOrDisplaced', reasonCode: 7 });
  });

  it.each([
    ['TabNotActive', 'tab_not_active', 1],
    ['LineNotActive', 'line_not_active', 2],
    ['LineExpired', 'line_expired', 3],
    ['OwnerDefaulted', 'owner_defaulted', 4],
    ['AgentRevoked', 'agent_revoked', 5],
    ['OwnerChanged', 'owner_changed', 6],
    ['SellerNotActive', 'seller_not_active', 8],
    ['RegistryChanged', 'registry_changed', 11],
  ] as const)('refuses check_spend NoGo %s with 403 %s', async (reason, code, reasonCode) => {
    const f = setup();
    f.bureau.noGo.set(f.tabId, reason);
    const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
    expect([err.status, err.code, err.details['reasonCode']]).toEqual([403, code, reasonCode]);
    expect(f.store).toBeDefined();
    expect(await f.store.pendingCalls(f.tabId)).toHaveLength(0);
  });

  it('refuses a voucher that does not bind this request (method, path, query or body)', async () => {
    const f = setup();
    const { payment } = f.buyer.voucher({ method: 'POST', path: '/q?x=1', body: 'abc' });
    for (const req of [
      { method: 'GET', pathAndQuery: '/q?x=1', body: utf8('abc') },
      { method: 'POST', pathAndQuery: '/q?x=2', body: utf8('abc') },
      { method: 'POST', pathAndQuery: '/q?x=1', body: utf8('abd') },
    ]) {
      const err = await refusal(f.engine.begin(payment, req, CCD));
      expect([err.status, err.code]).toEqual([402, 'request_hash_mismatch']);
    }
    expect((await f.engine.begin(payment, { method: 'POST', pathAndQuery: '/q?x=1', body: utf8('abc') }, CCD)).kind).toBe('serve');
  });

  it('refuses vouchers for another chain, bureau, seller or an unknown tab', async () => {
    const f = setup();
    const genesis = new Uint8Array(32).fill(1);
    expect((await refusal(f.engine.begin(f.buyer.voucher({ over: { genesis } }).payment, REQ, CCD))).code).toBe('wrong_domain');
    const bureau = contractAddress(1n, 0n);
    expect((await refusal(f.engine.begin(f.buyer.voucher({ over: { bureau } }).payment, REQ, CCD))).code).toBe('wrong_domain');
    expect((await refusal(f.engine.begin(f.buyer.voucher({ over: { tabId: 99n } }).payment, REQ, CCD))).code).toBe('unknown_tab');
    f.bureau.update(f.tabId, { sellerToken: 5n });
    expect((await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD))).code).toBe('wrong_seller');
  });

  it('refuses a lane at or beyond the tab max_lanes', async () => {
    const f = setup({ tab: { maxLanes: 2 } });
    const err = await refusal(f.engine.begin(f.buyer.voucher({ lane: 2 }).payment, REQ, CCD));
    expect([err.status, err.code]).toEqual([402, 'lane_out_of_range']);
    expect((await f.engine.begin(f.buyer.voucher({ lane: 1 }).payment, REQ, CCD)).kind).toBe('serve');
  });

  it('enforces freshness: at most 120 s old, at most 15 s ahead, and not before the tab opened', async () => {
    const now = T0 + HOUR;
    for (const [issuedAt, ok] of [
      [now - 120_000n, true],
      [now - 120_001n, false],
      [now + 15_000n, true],
      [now + 15_001n, false],
      // The old symmetric window let a voucher be dated two minutes ahead.
      [now + 120_000n, false],
    ] as const) {
      const g = setup({ now });
      const p = g.engine.begin(g.buyer.voucher({ issuedAt }).payment, REQ, CCD);
      if (ok) expect((await p).kind).toBe('serve');
      else expect((await refusal(p)).code).toBe('voucher_stale');
    }
    const early = setup({ now: T0 + 1000n });
    const err = await refusal(early.engine.begin(early.buyer.voucher({ issuedAt: T0 - 1n }).payment, REQ, CCD));
    expect(err.code).toBe('voucher_stale');
  });

  it('never lets the future window exceed the past one', () => {
    const f = setup();
    expect(f.config.maxFutureSkewMs).toBe(15_000n);
    const tight = sellerConfig({ genesis: f.config.genesis, bureau: f.config.bureau, sellerToken: f.config.sellerToken, maxClockSkewMs: 5_000 });
    expect([tight.maxClockSkewMs, tight.maxFutureSkewMs]).toEqual([5_000n, 5_000n]);
  });

  it("refuses a voucher dated at or after the tab's close_requested_at, before check_spend is asked", async () => {
    const now = T0 + HOUR;
    const stop = now + 5_000n;
    for (const [issuedAt, ok] of [
      [stop - 1n, true],
      [stop, false],
      [stop + 1n, false],
    ] as const) {
      const g = setup({ now, tab: { closeRequestedAt: stop } });
      const p = g.engine.begin(g.buyer.voucher({ issuedAt }).payment, REQ, CCD);
      if (ok) {
        // A voucher before the stop reaches check_spend, which answers for the closing tab.
        expect((await refusal(p)).code).toBe('tab_not_active');
        expect(g.bureau.calls.checkSpend).toBe(1);
      } else {
        const err = await refusal(p);
        expect([err.status, err.code]).toEqual([403, 'tab_not_active']);
        expect(g.bureau.calls.checkSpend).toBe(0);
      }
    }
  });

  it("refuses a voucher dated at or after the line's valid_until", async () => {
    const now = T0 + HOUR;
    const until = now + 10_000n;
    for (const [issuedAt, ok] of [
      [until - 1n, true],
      [until, false],
      [until + 1n, false],
    ] as const) {
      const g = setup({ now, line: { validUntil: until } });
      const p = g.engine.begin(g.buyer.voucher({ issuedAt }).payment, REQ, CCD);
      if (ok) {
        expect((await p).kind).toBe('serve');
      } else {
        const err = await refusal(p);
        expect([err.status, err.code]).toEqual([403, 'line_expired']);
        expect(g.bureau.calls.checkSpend).toBe(0);
      }
    }
  });

  it('refuses a Defaulted or close-requested tab (check_spend TabNotActive)', async () => {
    const f = setup({ tab: { status: 'Defaulted' } });
    expect((await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD))).code).toBe('tab_not_active');
    const g = setup({ tab: { closeRequestedAt: T0 } });
    expect((await refusal(g.engine.begin(g.buyer.voucher().payment, REQ, CCD))).code).toBe('tab_not_active');
  });

  it('fails closed with 503 when the bureau cannot be read', async () => {
    const f = setup();
    f.bureau.failWith = new Error('node down');
    const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
    expect([err.status, err.code]).toEqual([503, 'chain_unavailable']);
  });

  it('refuses a second voucher on a lane while a call is in flight there', async () => {
    const f = setup();
    const a = f.buyer.voucher({ path: '/a' });
    await f.engine.begin(a.payment, { ...REQ, pathAndQuery: '/a' }, CCD);
    const b = f.buyer.voucher({ path: '/b' });
    const err = await refusal(f.engine.begin(b.payment, { ...REQ, pathAndQuery: '/b' }, CCD));
    expect([err.status, err.code]).toEqual([409, 'lane_busy']);
  });

  it('re-serves a stale in-flight voucher when it is replayed, without a second charge', async () => {
    const f = setup();
    const { payment } = f.buyer.voucher();
    expect((await f.engine.begin(payment, REQ, CCD)).kind).toBe('serve');
    f.clock.advance(120_001n);
    const again = await f.engine.begin(payment, REQ, CCD);
    expect(again.kind).toBe('serve');
    if (again.kind !== 'serve') return;
    const done = await f.engine.complete(again.ticket, { charge: CCD, response: { status: 200, contentType: null, body: utf8('x') }, retain: true });
    expect(done.receipt.receipt.chargedCumulative).toBe(CCD);
    expect(await laneTotal(f)).toBe(CCD);
  });

  it('closes a stale in-flight call on a lane with a zero-charge receipt when another voucher arrives', async () => {
    const f = setup();
    const stale = f.buyer.voucher({ path: '/a' });
    await f.engine.begin(stale.payment, { ...REQ, pathAndQuery: '/a' }, CCD);
    f.clock.advance(120_001n);
    const other = f.buyer.voucher({ path: '/b' });
    const err = await refusal(f.engine.begin(other.payment, { ...REQ, pathAndQuery: '/b' }, CCD));
    // The lane moved on to the abandoned seq: the buyer resyncs from the zero-charge receipt.
    expect(err.code).toBe('lane_out_of_sync');
    const lanes = err.details['lanes'] as { receipt: string; sig: string }[];
    const abandoned = decodeReceiptV1(Buffer.from(lanes[0]!.receipt, 'hex'));
    expect(abandoned).toMatchObject({ seq: 1n, charged: 0n, chargedCumulative: 0n });
    expect(toHex(abandoned.responseHash)).toBe(toHex(responseHash(new Uint8Array())));
    f.buyer.accept(Buffer.from(lanes[0]!.receipt, 'hex'), Buffer.from(lanes[0]!.sig, 'hex'));
    const next = f.buyer.voucher({ path: '/b' });
    expect((await f.engine.begin(next.payment, { ...REQ, pathAndQuery: '/b' }, CCD)).kind).toBe('serve');
  });

  it('admits concurrent calls on different lanes but never past the limit', async () => {
    const f = setup({ tab: { limit: 5n * CCD, maxLanes: 16 } });
    const vouchers = Array.from({ length: 16 }, (_, lane) => f.buyer.voucher({ lane }).payment);
    const results = await Promise.allSettled(vouchers.map((p) => f.engine.begin(p, REQ, CCD)));
    const served = results.filter((r) => r.status === 'fulfilled');
    expect(served).toHaveLength(5);
    for (const r of results) if (r.status === 'rejected') expect((r.reason as SellerError).code).toBe('over_limit');
  });

  it('keeps receipts across a store reopen (durable idempotency)', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { SqliteSellerStore, SellerEngine } = await import('../src/index.js');
    const dir = mkdtempSync(join(tmpdir(), 'opentab-seller-'));
    try {
      const f = setup();
      const path = join(dir, 'seller.db');
      const store1 = new SqliteSellerStore(path);
      const e1 = new SellerEngine({ config: f.config, gate: f.gate, store: store1, signer: f.signer, clock: f.clock.fn });
      const { payment } = f.buyer.voucher();
      const begun = await e1.begin(payment, REQ, CCD);
      if (begun.kind !== 'serve') throw new Error('serve');
      const done = await e1.complete(begun.ticket, { charge: CCD, response: { status: 200, contentType: null, body: utf8('x') }, retain: false });
      store1.close();
      const store2 = new SqliteSellerStore(path);
      const e2 = new SellerEngine({ config: f.config, gate: f.gate, store: store2, signer: f.signer, clock: f.clock.fn });
      const again = await e2.begin(payment, REQ, CCD);
      expect(again.kind).toBe('replay');
      if (again.kind === 'replay') {
        expect(toHex(again.receipt.bytes)).toBe(toHex(done.receipt.bytes));
        expect(again.response).toBeNull();
      }
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SellerEngine: PastDue from receipts (spec §4)', () => {
  // cycle 1 h, grace 10 min, opened at T0.
  async function withCycle0Charge(): Promise<Fixture> {
    const f = setup({ now: T0 + 30n * 60_000n });
    await serve(f, { charge: CCD });
    return f;
  }

  it('serves during the grace period of a finished cycle and refuses just after it', async () => {
    const f = await withCycle0Charge();
    f.clock.now = T0 + HOUR + 10n * 60_000n; // exactly the end of grace: still allowed
    await serve(f, { charge: CCD });
    f.clock.now = T0 + HOUR + 10n * 60_000n + 1n;
    const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
    expect(err.status).toBe(403);
    expect(err.code).toBe('past_due');
    // Only the cycle-0 receipt is due: the call served in cycle 1 is not.
    expect(err.details).toMatchObject({ cycle: '0', amountDue: CCD.toString(), graceEndedAt: (T0 + HOUR + 600_000n).toString() });
  });

  it('serves again once settled_total covers the finished cycle', async () => {
    const f = await withCycle0Charge();
    f.clock.now = T0 + HOUR + 11n * 60_000n;
    expect((await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD))).code).toBe('past_due');
    f.bureau.update(f.tabId, { settledTotal: CCD, lanes: [{ seq: 1n, chargedCumulative: CCD }, ...makeLanes(3)] });
    f.gate.invalidateTab(f.tabId);
    expect((await f.engine.begin(f.buyer.voucher().payment, REQ, CCD)).kind).toBe('serve');
  });

  it('never freezes an idle tab: no receipts beyond settled means no PastDue', async () => {
    const f = setup({ now: T0 + 50n * HOUR });
    expect((await f.engine.begin(f.buyer.voucher().payment, REQ, CCD)).kind).toBe('serve');
  });

  it('reports settlement due and past due in tabStatus', async () => {
    const f = await withCycle0Charge();
    f.clock.now = T0 + HOUR + 5n * 60_000n;
    let s = await f.engine.tabStatus(f.tabId);
    expect(s?.settlementDue).toMatchObject({ cycle: 0n, amount: CCD });
    expect(s?.pastDue).toBeNull();
    expect(s?.outstanding).toBe(CCD);
    f.clock.now = T0 + HOUR + 11n * 60_000n;
    s = await f.engine.tabStatus(f.tabId);
    expect(s?.settlementDue).toBeNull();
    expect(s?.pastDue).toMatchObject({ cycle: 0n, amount: CCD });
    expect(await f.engine.tabStatus(99n)).toBeNull();
  });
});

function makeLanes(n: number) {
  return Array.from({ length: n }, () => ({ seq: 0n, chargedCumulative: 0n }));
}

describe('SellerEngine: charges no voucher acknowledges yet (maxUnproven)', () => {
  const ASK = 3n * CCD;
  const DATA = 5_000n;

  it("lets at most two 3 CCD asks stand unacknowledged at once, and refuses the third cleanly", async () => {
    const f = setup({ tab: { maxLanes: 16 }, config: { maxUnproven: 2n * ASK } });
    const a = await f.engine.begin(f.buyer.voucher({ lane: 0, maxPrice: ASK }).payment, REQ, ASK);
    const b = await f.engine.begin(f.buyer.voucher({ lane: 1, maxPrice: ASK }).payment, REQ, ASK);
    expect([a.kind, b.kind]).toEqual(['serve', 'serve']);
    const err = await refusal(f.engine.begin(f.buyer.voucher({ lane: 2, maxPrice: ASK }).payment, REQ, ASK));
    expect([err.status, err.code, err.details]).toEqual([409, 'unproven_limit', { limit: (2n * ASK).toString(), unproven: (3n * ASK).toString() }]);
    // Nothing was claimed or charged for the refused call.
    expect((await f.store.pendingCalls(f.tabId)).map((p) => p.lane).sort()).toEqual([0, 1]);
    expect(f.signer.calls).toEqual([]);
  });

  it('keeps refusing a buyer that uses each lane once, until a voucher acknowledges a receipt', async () => {
    const f = setup({ tab: { maxLanes: 16 }, config: { maxUnproven: 2n * ASK } });
    await serve(f, { lane: 0, price: ASK, maxPrice: ASK });
    await serve(f, { lane: 1, price: ASK, maxPrice: ASK });
    const err = await refusal(f.engine.begin(f.buyer.voucher({ lane: 2, maxPrice: ASK }).payment, REQ, ASK));
    expect(err.code).toBe('unproven_limit');
    // The next voucher on lane 0 acknowledges its 3 CCD receipt: 3 (lane 1) + 3 (this call) = 6.
    const r = await serve(f, { lane: 0, price: ASK, maxPrice: ASK });
    expect(r).toMatchObject({ seq: 2n, chargedCumulative: 2n * ASK });
    expect(await laneTotal(f)).toBe(3n * ASK);
  });

  it('serves 16-lane bursts of 0.005 CCD calls under the same bound, burst after burst', async () => {
    const f = setup({ tab: { maxLanes: 16, limit: 100n * CCD }, config: { maxUnproven: 2n * ASK } });
    for (let burst = 0; burst < 3; burst++) {
      const begun = await Promise.all(Array.from({ length: 16 }, (_, lane) => f.engine.begin(f.buyer.voucher({ lane, maxPrice: DATA }).payment, REQ, DATA)));
      for (const b of begun) {
        if (b.kind !== 'serve') throw new Error('expected serve');
        const done = await f.engine.complete(b.ticket, { charge: DATA, response: { status: 200, contentType: null, body: utf8('x') }, retain: true });
        f.buyer.accept(done.receipt.bytes, done.receipt.sig);
      }
    }
    expect(await laneTotal(f)).toBe(48n * DATA);
  });

  it('counts the last receipt on each lane, a call in flight instead of the receipt it acknowledges, and nothing for a stopped process', () => {
    // Each lane's last receipt: its charge, on top of 1000 charged earlier on the lane.
    const receipt = (lane: number, charged: bigint) =>
      ({ receipt: { lane, charged, chargedCumulative: 1000n + charged } }) as unknown as Parameters<typeof unprovenAfter>[2][number];
    const receipts = [receipt(0, 7n), receipt(1, 11n), receipt(2, 13n)];
    // Lane 0 is the call's own lane: its voucher acknowledges the 7.
    expect(unprovenAfter(0, 100n, receipts, [], 5n)).toBe(100n + 11n + 13n);
    // A live call on lane 1 acknowledges the 11 and reserves 50.
    expect(unprovenAfter(0, 100n, receipts, [{ lane: 1, epoch: 5n, reserved: 50n }], 5n)).toBe(100n + 50n + 13n);
    // A call a stopped process left on lane 1 is never charged; its voucher still acknowledges the 11.
    expect(unprovenAfter(0, 100n, receipts, [{ lane: 1, epoch: 4n, reserved: 50n }], 5n)).toBe(100n + 13n);
  });

  it('counts at most what is not settled yet', () => {
    const receipt = (lane: number, charged: bigint, cumulative: bigint) =>
      ({ receipt: { lane, charged, chargedCumulative: cumulative } }) as unknown as Parameters<typeof unprovenAfter>[2][number];
    // Two lanes, each one 3 CCD receipt: 6 CCD receipted, 6 unproven once lane 2 asks for 3 more.
    const receipts = [receipt(0, ASK, ASK), receipt(1, ASK, ASK)];
    expect(unprovenAfter(2, ASK, receipts, [], 1n)).toBe(3n * ASK);
    // The buyer settled 4 CCD: 5 CCD would be owed after the call, so 5 CCD is the most it can leave unpaid.
    expect(unprovenAfter(2, ASK, receipts, [], 1n, 4n * CCD)).toBe(5n * CCD);
    // Everything receipted is settled: only this call is at risk.
    expect(unprovenAfter(2, ASK, receipts, [], 1n, 2n * ASK)).toBe(ASK);
    expect(unprovenAfter(2, 0n, receipts, [], 1n, 9n * ASK)).toBe(0n);
  });

  it('admits another expensive call once the unacknowledged receipts are settled', async () => {
    const f = setup({ tab: { maxLanes: 16 }, config: { maxUnproven: 2n * ASK } });
    await serve(f, { lane: 0, price: ASK, maxPrice: ASK });
    await serve(f, { lane: 1, price: ASK, maxPrice: ASK });
    expect((await refusal(f.engine.begin(f.buyer.voucher({ lane: 2, maxPrice: ASK }).payment, REQ, ASK))).code).toBe('unproven_limit');
    // The buyer settles both receipts; the seller sees the new settled_total.
    f.bureau.update(f.tabId, { settledTotal: 2n * ASK });
    f.gate.invalidateTab(f.tabId);
    const r = await serve(f, { lane: 2, price: ASK, maxPrice: ASK });
    expect(r).toMatchObject({ lane: 2, seq: 1n, charged: ASK });
  });

  it('sets no bound unless one is configured', async () => {
    const f = setup({ tab: { maxLanes: 16 } });
    expect(f.config.maxUnproven).toBeNull();
    for (let lane = 0; lane < 16; lane++) await serve(f, { lane, price: ASK, maxPrice: ASK });
    expect(await laneTotal(f)).toBe(16n * ASK);
  });
});

describe('SellerEngine: tab ids far above any tab that exists', () => {
  it('refuses them on the paid, close and status paths, with at most one probe of the chain per interval', async () => {
    const f = setup();
    await serve(f);
    const top = f.gate.highestTabId;
    expect(top).toBe(f.tabId);
    const near = top! + 1000n;
    const far = top! + 1001n;
    const reads = () => f.bureau.calls.tabOf;

    let before = reads();
    expect((await refusal(f.engine.begin(f.buyer.voucher({ over: { tabId: near } }).payment, REQ, CCD))).code).toBe('unknown_tab');
    expect(reads()).toBe(before + 1);
    before = reads();
    // The first far id probes the bound once (the tab 1000 above it does not exist), never the id asked for.
    const err = await refusal(f.engine.begin(f.buyer.voucher({ over: { tabId: far } }).payment, REQ, CCD));
    expect([err.status, err.code]).toEqual([402, 'unknown_tab']);
    expect(reads()).toBe(before + 1);
    before = reads();

    const farBuyer = new TestBuyer(far, f.clock);
    const c = farBuyer.close(0, [], 0n, f.clock.now);
    const closeErr = await refusal(f.engine.close(far, c.bytes, c.sig));
    expect([closeErr.status, closeErr.code]).toEqual([400, 'unknown_tab']);
    expect(await f.engine.tabStatus(far)).toBeNull();
    for (let i = 0; i < 20; i++) await refusal(f.engine.begin(f.buyer.voucher({ over: { tabId: far + BigInt(i) } }).payment, REQ, CCD));
    expect(reads()).toBe(before);
  });

  it('admits a real tab far above the bound when the event stream missed the tabs opened meanwhile', async () => {
    const f = setup();
    await serve(f);
    const top = f.gate.highestTabId!;
    // 2 500 tabs opened bureau-wide while the finalized watcher was down; the buyer's tab is the last.
    for (let id = top + 1n; id <= top + 2_500n; id++) f.bureau.tabs.set(id, f.bureau.tabs.get(f.tabId)!);
    const honest = top + 2_500n;
    const buyer = new TestBuyer(honest, f.clock);
    const before = f.bureau.calls.tabOf;
    // Before the fix every call on it was refused unknown_tab until the stream caught up.
    expect((await f.engine.begin(buyer.voucher().payment, REQ, CCD)).kind).toBe('serve');
    expect(f.gate.highestTabId! >= honest - f.config.maxTabIdAhead).toBe(true);
    expect(f.bureau.calls.tabOf - before).toBeLessThanOrEqual(TAB_BOUND_MAX_READS + 2);
  });

  it('raises the bound on TabOpened events and starts it from the store at recovery', async () => {
    const f = setup();
    await serve(f);
    f.gate.apply({ source: 'bureau', event: { type: 'TabOpened', tabId: 5_000n, lineId: 1n, sellerToken: 1n } });
    expect(f.gate.highestTabId).toBe(5_000n);

    const gate = new SpendGate(f.bureau, { now: () => Number(f.clock.now) });
    expect(gate.highestTabId).toBeNull();
    const engine = new SellerEngine({ config: f.config, gate, store: f.store, signer: f.signer, clock: f.clock.fn });
    await engine.recover();
    expect(gate.highestTabId).toBe(f.tabId);
  });

  it('refuses nothing while no tab id is known', async () => {
    const config = sellerConfig({ genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN });
    const bureau = new FakeBureau();
    const clock = new MutableClock(T0 + 1000n);
    const huge = 1n << 40n;
    bureau.tabs.set(huge, makeTab());
    bureau.lines.set(1n, makeLine());
    const store = new SqliteSellerStore(':memory:');
    const engine = new SellerEngine({ config, gate: new SpendGate(bureau, { now: () => Number(clock.now) }), store, signer: new SeedSellerSigner(), clock: clock.fn });
    const buyer = new TestBuyer(huge, clock);
    expect((await engine.begin(buyer.voucher().payment, REQ, CCD)).kind).toBe('serve');
  });
});
