import { type ReceiptV1, receiptHash, type VoucherV1, zeroHash } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { KeydError } from '../src/errors.js';
import { cycleOf, isLaneSynced, MAX_VOUCHER_AHEAD_MS, planClose, planResync, planVoucher, type VoucherContext } from '../src/policy/rules.js';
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

  it('refuses issued_at more than 120 s behind or 15 s ahead of keyd, or before the tab opened', () => {
    const older = ctx({ terms: tabTerms(TAB, { openedAt: NOW - 200_000n }) });
    refused(() => planVoucher(undefined, voucher({ issuedAt: NOW - 120_001n }), POLICY, older), 'clock_skew');
    expect(() => planVoucher(undefined, voucher({ issuedAt: NOW - 120_000n }), POLICY, older)).not.toThrow();
    // Dated ahead: at most MAX_VOUCHER_AHEAD_MS (15 s), well inside the contract's 60 s credit-stop slack.
    expect(MAX_VOUCHER_AHEAD_MS).toBe(15_000);
    expect(() => planVoucher(undefined, voucher({ issuedAt: NOW + 15_000n }), POLICY, ctx())).not.toThrow();
    refused(() => planVoucher(undefined, voucher({ issuedAt: NOW + 15_001n }), POLICY, ctx()), 'clock_skew');
    refused(() => planVoucher(undefined, voucher({ issuedAt: NOW + 120_000n }), POLICY, ctx()), 'clock_skew');
    // A smaller operator skew bounds the future side too.
    refused(() => planVoucher(undefined, voucher({ issuedAt: NOW + 5_001n }), POLICY, ctx({ maxSkewMs: 5_000 })), 'clock_skew');
    expect(() => planVoucher(undefined, voucher({ issuedAt: NOW + 5_000n }), POLICY, ctx({ maxSkewMs: 5_000 }))).not.toThrow();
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

  it('refuses a receipt for a lane keyd never used, unless that lane is unsynced and the receipt comes with its voucher', () => {
    const v = voucher({ lane: 1 });
    refused(() => planResync(undefined, receiptFor(v, 5n), rctx), 'receipt_mismatch');
    const restoredCtx = { terms, restoredAt: T0 };
    // A seller-signed receipt alone sets nothing, whatever it claims.
    refused(() => planResync(undefined, { ...receiptFor(v, 5n), seq: 12n, chargedCumulative: 900n }, restoredCtx), 'receipt_mismatch');
    // With the voucher it answers (here seq 1: acked 0, zero prev hash) the lane resyncs.
    const { tab, head } = planResync(undefined, receiptFor(v, 5n), restoredCtx, v);
    expect(head).toMatchObject({ seq: 1n, cumulative: 5n });
    expect(tab.lanes.get(1)).toMatchObject({ synced: true, cycle: 0, boundary: null, issuedAt: v.issuedAt });
    // A later voucher on the lane (keyd's record is lost): it resyncs too, and the receipt before it is an undated tail.
    const later = voucher({ lane: 1, seq: 12n, ackedCumulative: 800n, prevReceiptHash: testBytes32('receipt 11') });
    const r12 = receiptFor(later, 100n);
    const { tab: t12 } = planResync(undefined, r12, restoredCtx, later);
    expect(t12.lanes.get(1)).toMatchObject({ head: { seq: 12n, cumulative: 900n }, boundary: { cycle: null, before: 0, seq: 11n, cumulative: 800n } });
    // A seq-1 receipt must answer a voucher that acknowledges nothing.
    const bad = voucher({ lane: 1, ackedCumulative: 7n });
    refused(() => planResync(undefined, receiptFor(bad, 5n), restoredCtx, bad), 'receipt_mismatch');
  });

  it('on an unsynced lane accepts a later receipt only with the voucher it answers, within that voucher', () => {
    const lane = new Lane(TAB, 0);
    let s = run(undefined, lane, 3)!;
    const restored: TabState = { ...s, lanes: new Map([...s.lanes].map(([k, v]) => [k, { ...v, synced: false }])) };
    // keyd goes on signing after the backup it is later restored from: vouchers 4 to 6.
    s = run(s, lane, 3)!;
    const r6 = lane.lastReceipt!;
    const v6 = lane.lastVoucher!;
    // The receipt alone, or with a voucher it does not answer, never resyncs the lane.
    refused(() => planResync(restored, r6, rctx), 'receipt_mismatch');
    refused(() => planResync(restored, r6, rctx, { ...v6, maxPrice: 99n }), 'receipt_mismatch');
    // More than the voucher's max_price, or a cumulative that does not continue its acked total.
    refused(() => planResync(restored, { ...r6, charged: 101n, chargedCumulative: v6.ackedCumulative + 101n }, rctx, v6), 'receipt_mismatch');
    refused(() => planResync(restored, { ...r6, chargedCumulative: 50_000_000n }, rctx, v6), 'receipt_mismatch');
    // Another position than the voucher's.
    refused(() => planResync(restored, { ...r6, seq: 10n }, rctx, v6), 'receipt_mismatch');
    // A voucher that acknowledges less than keyd already knew.
    const low = lane.next(100n, NOW, { seq: 10n, ackedCumulative: 10n });
    refused(() => planResync(restored, receiptFor(low, 1n), rctx, low), 'receipt_mismatch');
    // The honest one: receipt 6 with voucher 6 (a gap after keyd's head 3), dated in cycle 0.
    const { tab, head } = planResync(restored, r6, rctx, v6);
    expect(head).toMatchObject({ seq: 6n, cumulative: 360n });
    expect(tab.lanes.get(0)).toMatchObject({
      synced: true,
      cycle: 0,
      issuedAt: v6.issuedAt,
      boundary: { cycle: null, before: 0, seq: 5n, cumulative: 300n },
    });
    // Older receipts are still refused, and the next voucher chains from receipt 6.
    refused(() => planResync(restored, { ...lane.lastReceipt!, seq: 1n }, rctx), 'stale_receipt');
    expect(() => planVoucher(tab, lane.next(100n, NOW + 10n), POLICY, ctx())).not.toThrow();
  });

  it('on an unsynced lane checks a voucher right after the known receipt as keyd would have signed it', () => {
    const lane = new Lane(TAB, 0);
    let s = run(undefined, lane, 2)!;
    // keyd learned receipt 2 (its head is receipted), then was restored.
    s = planResync(s, lane.lastReceipt!, rctx).tab;
    const restored: TabState = { ...s, lanes: new Map([...s.lanes].map(([k, v]) => [k, { ...v, synced: false }])) };
    const v3 = lane.next(100n, NOW);
    // A voucher 3 that does not continue receipt 2 exactly is refused, though it is "later".
    const skewed = { ...v3, ackedCumulative: v3.ackedCumulative + 1n };
    refused(() => planResync(restored, receiptFor(skewed, 1n), rctx, skewed), 'receipt_mismatch');
    const forged = { ...v3, prevReceiptHash: testBytes32('not receipt 2') };
    refused(() => planResync(restored, receiptFor(forged, 1n), rctx, forged), 'receipt_mismatch');
    // A voucher dated before keyd's last one on the lane is not one keyd signed later.
    const early = { ...v3, issuedAt: NOW - 1n };
    refused(() => planResync(restored, receiptFor(early, 1n), rctx, early), 'receipt_mismatch');
    const r3 = lane.receive(v3, 60n);
    const { tab } = planResync(restored, r3, rctx, v3);
    expect(tab.lanes.get(0)).toMatchObject({ head: { seq: 3n, cumulative: 180n }, synced: true, cycle: 0, boundary: null });
  });

  it('the 50-on-10 probe: a restored keyd takes no fabricated receipt and closes at most the on-chain bound', () => {
    const bounded = tabTerms(TAB, { onChainLimit: 10_000_000n });
    const policy = { tabLimit: 100_000_000n };
    const lane = new Lane(TAB, 0);
    let s: TabState | undefined;
    for (let i = 0; i < 2; i++) {
      const v = lane.next(1_000_000n, NOW);
      s = planVoucher(s, v, policy, { ...ctx(), terms: bounded });
      lane.receive(v, 1_000_000n);
    }
    const restored: TabState = { ...s!, lanes: new Map([...s!.lanes].map(([k, v]) => [k, { ...v, synced: false }])) };
    // The seller signs a receipt for 50 CCD on a voucher keyd never signed.
    const fake = lane.next(1_000_000n, NOW, { seq: 9n, ackedCumulative: 40_000_000n, maxPrice: 10_000_000n });
    const r = receiptFor(fake, 10_000_000n);
    expect(r.chargedCumulative).toBe(50_000_000n);
    refused(() => planResync(restored, r, { terms: bounded, restoredAt: T0 }), 'receipt_mismatch');
    // So the lane stays unsynced and no close is signed on it.
    const fakeLane = Object.assign(new Lane(TAB, 0), { seq: 9n, cumulative: 50_000_000n, lastReceipt: r });
    refused(() => planClose(restored, closeFor(TAB, 0, [fakeLane], NOW), { ...ctx(), terms: bounded }), 'lane_unsynced');
    // Even a synced lane is never closed above settled_total + limit (settleTab itself has no cap).
    const head = { kind: 'receipted' as const, seq: 9n, cumulative: 50_000_000n, receiptHash: receiptHash(r) };
    const synced: TabState = { ...restored, lanes: new Map([[0, { ...restored.lanes.get(0)!, synced: true, head }]]) };
    refused(() => planClose(synced, closeFor(TAB, 0, [fakeLane], NOW), { ...ctx(), terms: bounded }), 'over_tab_limit');
    expect(() => planClose(synced, closeFor(TAB, 0, [fakeLane], NOW), { ...ctx(), terms: tabTerms(TAB, { onChainLimit: 50_000_000n }) })).not.toThrow();
  });

  it('dates an undated earlier tail from an older receipt and its voucher, and keeps a dated one', () => {
    // Lane 0: receipts 1-2 dated in cycle 0, then 3-4 in cycle 1. keyd is restored from before all of them.
    const lane = new Lane(TAB, 0);
    const vs: VoucherV1[] = [];
    const rs: ReceiptV1[] = [];
    for (const at of [NOW, NOW + 1n, NOW + CYCLE_MS, NOW + CYCLE_MS + 1n]) {
      const v = lane.next(100n, at);
      vs.push(v);
      rs.push(lane.receive(v, 60n));
    }
    const restoredCtx = { terms, restoredAt: T0 };
    const undated = planResync(undefined, rs[3]!, restoredCtx, vs[3]).tab;
    expect(undated.lanes.get(0)).toMatchObject({ cycle: 1, boundary: { cycle: null, before: 1, seq: 3n, cumulative: 180n } });
    const later = ctx({ now: T0 + Number(CYCLE_MS) });

    // keyd cannot tell what the lane held in cycle 0: a close of cycle 0 may leave it out ...
    const other = new Lane(TAB, 1);
    const w = other.next(100n, NOW);
    const withOther = planResync(undefined, other.receive(w, 50n), restoredCtx, w).tab;
    const both: TabState = { ...undated, lanes: new Map([...undated.lanes, ...withOther.lanes]) };
    expect(() => planClose(both, closeFor(TAB, 0, [other], NOW + CYCLE_MS), later)).not.toThrow();
    // ... or state its undated tail (receipt 3, paying early), but nothing else.
    const at2 = Object.assign(new Lane(TAB, 0), { seq: 2n, cumulative: 120n, lastReceipt: rs[1]! });
    refused(() => planClose(undated, closeFor(TAB, 0, [at2], NOW + CYCLE_MS), later), 'close_mismatch');

    // Receipt 3 itself, dated in the head's cycle, cannot date it.
    refused(() => planResync(undated, rs[2]!, restoredCtx, vs[2]), 'stale_receipt');
    // Receipt 2, its voucher dated in cycle 0, does: then a close of cycle 0 states exactly receipt 2.
    const datedPlan = planResync(undated, rs[1]!, restoredCtx, vs[1]);
    const dated = datedPlan.tab;
    expect(dated.lanes.get(0)).toMatchObject({ head: { seq: 4n }, boundary: { cycle: 0, before: 1, seq: 2n, cumulative: 120n } });
    // The lane stays at receipt 4: that is keyd's answer, not the older receipt it took as a tail.
    expect(datedPlan.head).toMatchObject({ seq: 4n, cumulative: 240n });
    expect(planClose(dated, closeFor(TAB, 0, [at2], NOW + CYCLE_MS), later).lanes.get(0)).toMatchObject({ closed: { seq: 2n, cumulative: 120n } });
    // A dated tail takes itself again (changing nothing, the lane still at receipt 4); other older receipts stay refused.
    const again = planResync(dated, rs[1]!, restoredCtx, vs[1]);
    expect(again.tab.lanes.get(0)).toEqual(dated.lanes.get(0));
    expect(again.head).toMatchObject({ seq: 4n, cumulative: 240n });
    refused(() => planResync(dated, rs[0]!, restoredCtx, vs[0]), 'stale_receipt');
  });

  it('answers the last receipt it knows exactly when an older receipt only dates a tail of a lane with a voucher out', () => {
    const lane = new Lane(TAB, 0);
    const vs: VoucherV1[] = [];
    const rs: ReceiptV1[] = [];
    for (const at of [NOW, NOW + CYCLE_MS, NOW + CYCLE_MS + 1n]) {
      const v = lane.next(100n, at);
      vs.push(v);
      rs.push(lane.receive(v, 60n));
    }
    const restoredCtx = { terms, restoredAt: T0 };
    const undated = planResync(undefined, rs[2]!, restoredCtx, vs[2]).tab;
    // keyd signs voucher 4; its receipt has not come.
    const pending = planVoucher(undated, lane.next(100n, NOW + CYCLE_MS + 2n), POLICY, ctx({ now: T0 + Number(CYCLE_MS) }));
    const plan = planResync(pending, rs[0]!, restoredCtx, vs[0]);
    expect(plan.tab.lanes.get(0)).toMatchObject({ head: { kind: 'pending', seq: 4n }, boundary: { cycle: 0, before: 1, seq: 1n } });
    expect(plan.head).toMatchObject({ seq: 3n, cumulative: 180n, receiptHash: receiptHash(rs[2]!) });
  });

  it('moves a tail dated from a shown receipt forward to a later one of an earlier cycle, never past the undated tail, and never back', () => {
    // Lane 0: receipts 1-3 dated in cycle 0, then 4-5 in cycle 1. keyd is restored from before all of them.
    const lane = new Lane(TAB, 0);
    const vs: VoucherV1[] = [];
    const rs: ReceiptV1[] = [];
    for (const at of [NOW, NOW + 1n, NOW + 2n, NOW + CYCLE_MS, NOW + CYCLE_MS + 1n]) {
      const v = lane.next(100n, at);
      vs.push(v);
      rs.push(lane.receive(v, 60n));
    }
    const restoredCtx = { terms, restoredAt: T0 };
    const later = ctx({ now: T0 + Number(CYCLE_MS) });
    // Resynced from receipt 5: the undated tail is receipt 4 (from voucher 5), which is in cycle 1.
    const undated = planResync(undefined, rs[4]!, restoredCtx, vs[4]).tab;
    expect(undated.lanes.get(0)!.boundary).toMatchObject({ cycle: null, before: 1, seq: 4n, cumulative: 240n });
    // A snapshot that left receipt 3 out dates the tail at receipt 2 ...
    const early = planResync(undated, rs[1]!, restoredCtx, vs[1]).tab;
    expect(early.lanes.get(0)!.boundary).toMatchObject({ cycle: 0, before: 1, seq: 2n, cumulative: 120n, bound: { seq: 4n, cumulative: 240n } });
    const at = (n: number) => Object.assign(new Lane(TAB, 0), { seq: BigInt(n), cumulative: 60n * BigInt(n), lastReceipt: rs[n - 1]! });
    expect(() => planClose(early, closeFor(TAB, 0, [at(2)], NOW + CYCLE_MS), later)).not.toThrow();
    // ... and the honest receipt 3 (voucher dated in cycle 0) moves it forward: a close of cycle 0 then states receipt 3.
    const honest = planResync(early, rs[2]!, restoredCtx, vs[2]);
    expect(honest.tab.lanes.get(0)!.boundary).toMatchObject({ cycle: 0, before: 1, seq: 3n, cumulative: 180n, bound: { seq: 4n } });
    expect(honest.head).toMatchObject({ seq: 5n, cumulative: 300n });
    refused(() => planClose(honest.tab, closeFor(TAB, 0, [at(2)], NOW + CYCLE_MS), later), 'close_mismatch');
    expect(planClose(honest.tab, closeFor(TAB, 0, [at(3)], NOW + CYCLE_MS), later).lanes.get(0)).toMatchObject({ closed: { seq: 3n, cumulative: 180n } });
    // Never back to receipt 2 or 1, and never to receipt 4, whose voucher is in cycle 1.
    refused(() => planResync(honest.tab, rs[1]!, restoredCtx, vs[1]), 'stale_receipt');
    refused(() => planResync(honest.tab, rs[0]!, restoredCtx, vs[0]), 'stale_receipt');
    refused(() => planResync(honest.tab, rs[3]!, restoredCtx, vs[3]), 'stale_receipt');
    // A receipt past the undated tail's cumulative never moves it, even one of a voucher dated in cycle 0
    // (here a dearer voucher at position 3 that was replaced; the seller charges it 200).
    const dear = voucher({ ...vs[2]!, maxPrice: 1_000n, issuedAt: NOW + 3n });
    refused(() => planResync(early, receiptFor(dear, 200n), restoredCtx, dear), 'stale_receipt');
    // Within the bound it would move (the same voucher charged 100: cumulative 220 <= 240).
    expect(planResync(early, receiptFor(dear, 100n), restoredCtx, dear).tab.lanes.get(0)!.boundary).toMatchObject({ seq: 3n, cumulative: 220n });
    // A tail keyd dated from its own vouchers never moves.
    const own = new Lane(TAB, 0);
    let s: TabState | undefined;
    const ownRs: ReceiptV1[] = [];
    const ownVs: VoucherV1[] = [];
    for (const t of [NOW, NOW + 1n, NOW + CYCLE_MS]) {
      const v = own.next(100n, t);
      s = planVoucher(s, v, POLICY, ctx({ now: Number(t) }));
      s = planResync(s, own.receive(v, 60n), rctx).tab;
      ownRs.push(own.lastReceipt!);
      ownVs.push(v);
    }
    const ownTail = s!.lanes.get(0)!.boundary!;
    expect(ownTail).toMatchObject({ cycle: 0, before: 1, seq: 2n });
    expect(ownTail.bound).toBeUndefined();
    refused(() => planResync(s, ownRs[0]!, restoredCtx, ownVs[0]), 'stale_receipt');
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
