import { receiptHash, zeroHash } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { KeydError } from '../src/errors.js';
import { cycleOf, isLaneSynced, planClose, planResync, planVoucher, type VoucherContext } from '../src/policy/rules.js';
import { laneExposure, type TabState } from '../src/policy/state.js';
import { closeFor, CYCLE_MS, Lane, OPENED_AT, receiptFor, T0, tabTerms, testBytes32, voucher } from './helpers.js';

const TAB = 7n;
const terms = tabTerms(TAB);
const NOW = BigInt(T0);

function ctx(over: Partial<VoucherContext> = {}): VoucherContext {
  return { terms, now: T0, maxSkewMs: 120_000, restoredAt: null, maxPricePerCall: undefined, ...over };
}

const POLICY = { tabLimit: 1_000_000n };

function refused(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(KeydError);
    expect((err as KeydError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

/** Signs `n` calls on `lane` through planVoucher, receipting each, and returns the state. */
function run(state: TabState | undefined, lane: Lane, n: number, maxPrice = 100n, charged = 60n): TabState | undefined {
  let s = state;
  for (let i = 0; i < n; i++) {
    const v = lane.next(maxPrice, NOW);
    s = planVoucher(s, v, POLICY, ctx());
    lane.receive(v, charged);
  }
  return s;
}

describe('cycleOf', () => {
  it('counts cycles from opened_at and is -1 before it', () => {
    expect(cycleOf(OPENED_AT, terms)).toBe(0);
    expect(cycleOf(OPENED_AT + CYCLE_MS - 1n, terms)).toBe(0);
    expect(cycleOf(OPENED_AT + CYCLE_MS, terms)).toBe(1);
    expect(cycleOf(OPENED_AT - 1n, terms)).toBe(-1);
  });
});

describe('planVoucher', () => {
  it('accepts seq 1 with acked 0 and a zero prev hash on a fresh lane', () => {
    const s = planVoucher(undefined, voucher(), POLICY, ctx());
    const lane = s.lanes.get(0)!;
    expect(lane.head).toMatchObject({ kind: 'pending', seq: 1n, acked: 0n, maxPrice: 1_000n });
    expect(lane.synced).toBe(true);
    expect(s.spend).toEqual({ cycle: 0, amount: 1_000n });
  });

  it('chains seq, acked and prev hash through receipts', () => {
    const lane = new Lane(TAB, 1);
    const s = run(undefined, lane, 5);
    expect(s!.lanes.get(1)!.head).toMatchObject({ kind: 'pending', seq: 5n, acked: 240n });
  });

  it('refuses a seq that is not last + 1 (replay, gap, reuse)', () => {
    const lane = new Lane(TAB, 0);
    const s = run(undefined, lane, 2);
    refused(() => planVoucher(s, lane.next(100n, NOW, { seq: 2n }), POLICY, ctx()), 'seq_not_next');
    refused(() => planVoucher(s, lane.next(100n, NOW, { seq: 4n }), POLICY, ctx()), 'seq_not_next');
    refused(() => planVoucher(undefined, voucher({ seq: 2n }), POLICY, ctx()), 'seq_not_next');
    refused(() => planVoucher(undefined, voucher({ seq: 0n }), POLICY, ctx()), 'seq_not_next');
  });

  it('refuses an acked total below the last one (cumulative must not decrease)', () => {
    const lane = new Lane(TAB, 0);
    const s = run(undefined, lane, 2);
    refused(() => planVoucher(s, lane.next(100n, NOW, { ackedCumulative: 59n }), POLICY, ctx()), 'acked_mismatch');
  });

  it('refuses an acked total above the pending voucher max price (overstated debt)', () => {
    const lane = new Lane(TAB, 0);
    const s = run(undefined, lane, 1, 100n);
    // pending voucher 1 had acked 0 and max 100, so voucher 2 may acknowledge at most 100
    refused(() => planVoucher(s, lane.next(100n, NOW, { ackedCumulative: 101n }), POLICY, ctx()), 'acked_mismatch');
    expect(() => planVoucher(s, lane.next(100n, NOW, { ackedCumulative: 100n }), POLICY, ctx())).not.toThrow();
  });

  it('refuses a non-zero acked on seq 1', () => {
    refused(() => planVoucher(undefined, voucher({ ackedCumulative: 1n }), POLICY, ctx()), 'acked_mismatch');
  });

  it('refuses a wrong prev receipt hash', () => {
    refused(() => planVoucher(undefined, voucher({ prevReceiptHash: testBytes32('x') }), POLICY, ctx()), 'prev_receipt_mismatch');
    const lane = new Lane(TAB, 0);
    const s = run(undefined, lane, 2);
    refused(() => planVoucher(s, lane.next(100n, NOW, { prevReceiptHash: zeroHash() }), POLICY, ctx()), 'prev_receipt_mismatch');
    // re-using the hash the pending voucher already named
    const pendingPrev = (s!.lanes.get(0)!.head as { prevReceiptHash: Uint8Array }).prevReceiptHash;
    refused(() => planVoucher(s, lane.next(100n, NOW, { prevReceiptHash: pendingPrev }), POLICY, ctx()), 'prev_receipt_mismatch');
  });

  it('refuses lanes outside the tab and outside MAX_LANES', () => {
    refused(() => planVoucher(undefined, voucher({ lane: 4 }), POLICY, ctx()), 'lane_out_of_range');
    const wide = tabTerms(TAB, { maxLanes: 16 });
    expect(() => planVoucher(undefined, voucher({ lane: 15 }), POLICY, ctx({ terms: wide }))).not.toThrow();
    refused(() => planVoucher(undefined, voucher({ lane: 16 }), POLICY, ctx({ terms: wide })), 'lane_out_of_range');
  });

  it('refuses issued_at outside the skew or before the tab opened', () => {
    refused(() => planVoucher(undefined, voucher({ issuedAt: NOW + 120_001n }), POLICY, ctx()), 'clock_skew');
    refused(() => planVoucher(undefined, voucher({ issuedAt: NOW - 120_001n }), POLICY, ctx()), 'clock_skew');
    expect(() => planVoucher(undefined, voucher({ issuedAt: NOW + 120_000n }), POLICY, ctx())).not.toThrow();
    const late = tabTerms(TAB, { openedAt: NOW + 1n });
    refused(() => planVoucher(undefined, voucher(), POLICY, ctx({ terms: late })), 'clock_skew');
  });

  it('enforces tabLimit over the worst-case exposure of every lane', () => {
    const a = new Lane(TAB, 0);
    const b = new Lane(TAB, 1);
    let s = run(undefined, a, 1, 400n, 300n); // lane 0 pending: 0 + 400
    s = run(s, b, 1, 400n, 400n); // lane 1 pending: 0 + 400
    const policy = { tabLimit: 1_200n };
    // lane 0 next: acked 300 + max 500 = 800; plus lane 1 exposure 400 = 1200 <= 1200
    expect(() => planVoucher(s, a.next(500n, NOW), policy, ctx())).not.toThrow();
    refused(() => planVoucher(s, a.next(501n, NOW), policy, ctx()), 'over_tab_limit');
    refused(() => planVoucher(undefined, voucher({ maxPrice: 1_000_001n }), POLICY, ctx()), 'over_tab_limit');
  });

  it('enforces the optional cycle budget per cycle and resets it next cycle', () => {
    const lane = new Lane(TAB, 0);
    const policy = { tabLimit: 1_000_000n, cycleBudget: 250n };
    let s = planVoucher(undefined, lane.next(100n, NOW), policy, ctx());
    lane.receive(lane.next(100n, NOW), 50n);
    s = planVoucher(s, lane.next(150n, NOW), policy, ctx());
    lane.receive(lane.next(150n, NOW), 50n);
    refused(() => planVoucher(s, lane.next(1n, NOW), policy, ctx()), 'over_cycle_budget');
    // next cycle: the budget starts again
    const later = NOW + CYCLE_MS;
    const next = planVoucher(s, lane.next(250n, later), policy, ctx({ now: Number(later) }));
    expect(next.spend).toEqual({ cycle: 1, amount: 250n });
  });

  it('applies the operator price cap', () => {
    refused(() => planVoucher(undefined, voucher({ maxPrice: 11n }), POLICY, ctx({ maxPricePerCall: 10n })), 'over_price_cap');
    expect(() => planVoucher(undefined, voucher({ maxPrice: 10n }), POLICY, ctx({ maxPricePerCall: 10n }))).not.toThrow();
  });

  it('rejects malformed policies', () => {
    refused(() => planVoucher(undefined, voucher(), { tabLimit: -1n }, ctx()), 'invalid_params');
    refused(() => planVoucher(undefined, voucher(), { tabLimit: 5n, cycleBudget: -1n }, ctx()), 'invalid_params');
    refused(() => planVoucher(undefined, voucher(), { tabLimit: 5 as unknown as bigint }, ctx()), 'invalid_params');
  });

  it('refuses vouchers in a closed cycle', () => {
    const lane = new Lane(TAB, 0);
    let s = run(undefined, lane, 1);
    s = planClose(s, closeFor(TAB, 0, [lane], NOW), ctx());
    refused(() => planVoucher(s, lane.next(100n, NOW), POLICY, ctx()), 'cycle_closed');
    const later = NOW + CYCLE_MS;
    expect(() => planVoucher(s, lane.next(100n, later), POLICY, ctx({ now: Number(later) }))).not.toThrow();
  });

  it('refuses unsynced lanes after a restore, but not lanes of tabs opened afterwards', () => {
    const restoredAt = T0;
    refused(() => planVoucher(undefined, voucher(), POLICY, ctx({ restoredAt })), 'lane_unsynced');
    const fresh = tabTerms(TAB, { openedAt: NOW + 1n });
    expect(isLaneSynced(undefined, 0, fresh, restoredAt)).toBe(true);
    expect(() =>
      planVoucher(undefined, voucher({ issuedAt: NOW + 2n }), POLICY, ctx({ restoredAt, terms: fresh })),
    ).not.toThrow();
  });
});

describe('planClose', () => {
  function twoLanes() {
    const a = new Lane(TAB, 0);
    const b = new Lane(TAB, 2);
    let s = run(undefined, a, 3, 100n, 60n);
    s = run(s, b, 2, 100n, 70n);
    return { a, b, s: s! };
  }

  it('accepts a close that states each lane at its last receipt and the right total', () => {
    const { a, b, s } = twoLanes();
    const next = planClose(s, closeFor(TAB, 0, [a, b], NOW), ctx());
    expect(next.closedCycle).toBe(0);
    expect(laneExposure(next.lanes.get(0)!.head)).toBe(180n);
    expect(laneExposure(next.lanes.get(2)!.head)).toBe(140n);
    expect(next.lanes.get(0)!.closed).toEqual({ seq: 3n, cumulative: 180n });
  });

  it('accepts stating a lane one seq back when its last voucher was never receipted', () => {
    const a = new Lane(TAB, 0);
    let s = run(undefined, a, 2);
    s = planVoucher(s, a.next(100n, NOW), POLICY, ctx()); // voucher 3 pending, never receipted
    const next = planClose(s, closeFor(TAB, 0, [a], NOW), ctx());
    expect(next.lanes.get(0)!.head).toMatchObject({ kind: 'receipted', seq: 2n, cumulative: 120n });
  });

  it('refuses a total that differs from the lane high-water marks', () => {
    const { a, b, s } = twoLanes();
    refused(() => planClose(s, closeFor(TAB, 0, [a, b], NOW, 321n), ctx()), 'close_total_mismatch');
  });

  it('refuses a lane cumulative above the pending voucher bound (overpaying)', () => {
    const { a, b, s } = twoLanes();
    const close = closeFor(TAB, 0, [a, b], NOW);
    close.lanes[0] = { ...close.lanes[0]!, chargedCumulative: 120n + 101n };
    close.total = 221n + 140n;
    refused(() => planClose(s, close, ctx()), 'close_mismatch');
  });

  it('refuses a lane cumulative below the acknowledged total', () => {
    const { a, b, s } = twoLanes();
    const close = closeFor(TAB, 0, [a, b], NOW);
    close.lanes[0] = { ...close.lanes[0]!, chargedCumulative: 119n };
    close.total = 119n + 140n;
    refused(() => planClose(s, close, ctx()), 'close_mismatch');
  });

  it('refuses a seq neither the pending one nor the one before', () => {
    const { a, b, s } = twoLanes();
    const close = closeFor(TAB, 0, [a, b], NOW);
    close.lanes[0] = { ...close.lanes[0]!, seq: 1n };
    refused(() => planClose(s, close, ctx()), 'close_mismatch');
  });

  it('refuses a zero or recycled last receipt hash', () => {
    const { a, b, s } = twoLanes();
    const close = closeFor(TAB, 0, [a, b], NOW);
    close.lanes[0] = { ...close.lanes[0]!, lastReceiptHash: zeroHash() };
    refused(() => planClose(s, close, ctx()), 'close_mismatch');
  });

  it('refuses a close that leaves out a lane with new activity', () => {
    const { a, s } = twoLanes();
    refused(() => planClose(s, closeFor(TAB, 0, [a], NOW, 180n + 140n), ctx()), 'close_incomplete');
  });

  it('lets a later close omit lanes unchanged since the last close, counting them in the total', () => {
    const { a, b, s } = twoLanes();
    const closed = planClose(s, closeFor(TAB, 0, [a, b], NOW), ctx());
    const later = NOW + CYCLE_MS;
    const v = a.next(100n, later);
    const s3 = planVoucher(closed, v, POLICY, ctx({ now: Number(later) }));
    a.receive(v, 10n);
    const next = planClose(s3, closeFor(TAB, 1, [a], later, 190n + 140n), ctx({ now: Number(later) }));
    expect(next.closedCycle).toBe(1);
    refused(() => planClose(s3, closeFor(TAB, 1, [a], later), ctx({ now: Number(later) })), 'close_total_mismatch');
  });

  it('refuses unknown lanes, unsorted lanes and lanes out of range', () => {
    const { a, b, s } = twoLanes();
    const c = new Lane(TAB, 3);
    refused(() => planClose(s, closeFor(TAB, 0, [a, b, c], NOW), ctx()), 'close_mismatch');
    const close = closeFor(TAB, 0, [a, b], NOW);
    close.lanes.reverse();
    refused(() => planClose(s, close, ctx()), 'close_mismatch');
    const dup = closeFor(TAB, 0, [a, b], NOW);
    dup.lanes = [dup.lanes[0]!, dup.lanes[0]!];
    refused(() => planClose(s, dup, ctx()), 'close_mismatch');
    const wide = closeFor(TAB, 0, [a, b], NOW);
    wide.lanes.push({ lane: 9, seq: 1n, chargedCumulative: 0n, lastReceiptHash: zeroHash() });
    refused(() => planClose(s, wide, ctx()), 'lane_out_of_range');
  });

  it('refuses empty closes and closes on tabs with no vouchers', () => {
    const { s } = twoLanes();
    refused(() => planClose(s, { ...closeFor(TAB, 0, [], NOW), lanes: [], total: 320n }, ctx()), 'close_mismatch');
    refused(() => planClose(undefined, closeFor(TAB, 0, [new Lane(TAB, 0)], NOW), ctx()), 'close_mismatch');
  });

  it('refuses a cycle that is not the current or previous one, or before the last close', () => {
    const { a, b, s } = twoLanes();
    refused(() => planClose(s, closeFor(TAB, 1, [a, b], NOW), ctx()), 'cycle_out_of_range');
    const later = NOW + 3n * CYCLE_MS;
    refused(() => planClose(s, closeFor(TAB, 0, [a, b], later), ctx({ now: Number(later) })), 'cycle_out_of_range');
    expect(() => planClose(s, closeFor(TAB, 2, [a, b], later), ctx({ now: Number(later) }))).not.toThrow();
    const closed = planClose(s, closeFor(TAB, 2, [a, b], later), ctx({ now: Number(later) }));
    const after = later + CYCLE_MS;
    refused(() => planClose(closed, closeFor(TAB, 1, [a, b], after), ctx({ now: Number(after) })), 'cycle_out_of_range');
  });

  it('refuses issued_at outside the skew and unsynced lanes', () => {
    const { a, b, s } = twoLanes();
    refused(() => planClose(s, closeFor(TAB, 0, [a, b], NOW + 200_000n), ctx()), 'clock_skew');
    const unsynced: TabState = { ...s, lanes: new Map([...s.lanes].map(([k, v]) => [k, { ...v, synced: false }])) };
    refused(() => planClose(unsynced, closeFor(TAB, 0, [a, b], NOW), ctx()), 'lane_unsynced');
  });
});

describe('planResync', () => {
  const rctx = { terms, restoredAt: null };

  it('learns the receipt of the pending voucher', () => {
    const lane = new Lane(TAB, 0);
    const v = lane.next(100n, NOW);
    const s = planVoucher(undefined, v, POLICY, ctx());
    const r = receiptFor(v, 42n);
    const { tab, head } = planResync(s, r, rctx);
    expect(head).toMatchObject({ kind: 'receipted', seq: 1n, cumulative: 42n });
    expect(head.receiptHash).toEqual(receiptHash(r));
    // the next voucher must chain exactly from it
    lane.receive(v, 42n);
    expect(() => planVoucher(tab, lane.next(100n, NOW), POLICY, ctx())).not.toThrow();
    refused(() => planVoucher(tab, lane.next(100n, NOW, { ackedCumulative: 43n }), POLICY, ctx()), 'acked_mismatch');
  });

  it('rewinds to the receipt before a voucher that never reached the seller', () => {
    const lane = new Lane(TAB, 0);
    let s = run(undefined, lane, 2);
    const lost = lane.next(100n, NOW);
    s = planVoucher(s, lost, POLICY, ctx());
    const { tab, head } = planResync(s, lane.lastReceipt!, rctx);
    expect(head.seq).toBe(2n);
    // seq 3 may be signed again, chained from receipt 2
    expect(() => planVoucher(tab, lane.next(100n, NOW), POLICY, ctx())).not.toThrow();
  });

  it('refuses receipts that do not fit the lane', () => {
    const lane = new Lane(TAB, 0);
    let s = run(undefined, lane, 2);
    const v = lane.next(100n, NOW);
    s = planVoucher(s, v, POLICY, ctx());
    // over the max price
    refused(() => planResync(s, receiptFor(v, 101n), rctx), 'receipt_mismatch');
    // answers another voucher
    refused(() => planResync(s, { ...receiptFor(v, 5n), voucherHash: testBytes32('other') }, rctx), 'receipt_mismatch');
    // cumulative inconsistent with acked + charged
    refused(() => planResync(s, { ...receiptFor(v, 5n), chargedCumulative: 999n }, rctx), 'receipt_mismatch');
    // a later receipt on a synced lane: keyd never signed that voucher
    refused(() => planResync(s, { ...receiptFor(v, 5n), seq: 9n }, rctx), 'receipt_mismatch');
    // an older receipt
    refused(() => planResync(s, { ...receiptFor(v, 5n), seq: 1n }, rctx), 'stale_receipt');
    // seq 0 and charged above cumulative
    refused(() => planResync(s, { ...receiptFor(v, 5n), seq: 0n }, rctx), 'receipt_mismatch');
    refused(() => planResync(s, { ...receiptFor(v, 5n), charged: 10_000n }, rctx), 'receipt_mismatch');
    // the receipt before must match what the pending voucher acknowledged
    refused(() => planResync(s, { ...lane.lastReceipt!, responseHash: testBytes32('forged') }, rctx), 'receipt_mismatch');
  });

  it('refuses a receipt for a lane keyd never used, unless that lane is unsynced', () => {
    const v = voucher({ lane: 1 });
    refused(() => planResync(undefined, receiptFor(v, 5n), rctx), 'receipt_mismatch');
    const { head } = planResync(undefined, { ...receiptFor(v, 5n), seq: 12n, chargedCumulative: 900n }, { terms, restoredAt: T0 });
    expect(head).toMatchObject({ seq: 12n, cumulative: 900n });
  });

  it('on an unsynced lane accepts a later receipt but not one below the known total', () => {
    const lane = new Lane(TAB, 0);
    const s = run(undefined, lane, 3)!;
    const restored: TabState = { ...s, lanes: new Map([...s.lanes].map(([k, v]) => [k, { ...v, synced: false }])) };
    const later = { ...lane.lastReceipt!, seq: 10n, chargedCumulative: 1_000n };
    expect(planResync(restored, later, rctx).head.seq).toBe(10n);
    refused(() => planResync(restored, { ...later, chargedCumulative: 10n }, rctx), 'receipt_mismatch');
    refused(() => planResync(restored, { ...lane.lastReceipt!, seq: 1n }, rctx), 'stale_receipt');
  });

  it('is idempotent for the known receipt and refuses a different one with the same seq', () => {
    const lane = new Lane(TAB, 0);
    const v = lane.next(100n, NOW);
    const s = planVoucher(undefined, v, POLICY, ctx());
    const r = receiptFor(v, 42n);
    const once = planResync(s, r, rctx).tab;
    expect(planResync(once, r, rctx).head.seq).toBe(1n);
    refused(() => planResync(once, { ...r, responseHash: testBytes32('different') }, rctx), 'receipt_mismatch');
    refused(() => planResync(once, { ...r, lane: 7 }, rctx), 'lane_out_of_range');
  });
});
