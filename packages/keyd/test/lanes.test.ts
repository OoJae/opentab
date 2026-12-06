/**
 * Lane liveness and cycle closes:
 * - a seq-1 voucher refused before the lane's first receipt can be signed again at seq 1 (acked 0);
 * - receipts of vouchers keyd replaced or rewound at the lane's open position stay acceptable (a
 *   seller's zero-charge receipt for a stale call, or a late receipt), within their own max_price;
 * - a close may name the previous cycle and state each lane at its last receipt of that cycle (by
 *   voucher issued_at), so vouchers in the current cycle go on.
 */
import { commitmentId } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { KeydError } from '../src/errors.js';
import { planClose, planResync, planVoucher, type VoucherContext } from '../src/policy/rules.js';
import { laneWorstCase, MAX_SUPERSEDED, stateFromJson, stateToJson, type TabState } from '../src/policy/state.js';
import { closeFor, CYCLE_MS, Lane, OPENED_AT, receiptFor, T0, tabTerms, testBytes32, voucher } from './helpers.js';

const TAB = 7n;
const terms = tabTerms(TAB);
const NOW = BigInt(T0);
/** 5 s into cycle 1 (keyd's clock moves with it). */
const C1 = OPENED_AT + CYCLE_MS + 5_000n;

function ctx(over: Partial<VoucherContext> = {}): VoucherContext {
  return { terms, now: T0, maxSkewMs: 120_000, restoredAt: null, maxPricePerCall: undefined, ...over };
}
const at = (t: bigint) => ctx({ now: Number(t) });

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

/** `n` receipted calls on `lane` at time `t`. */
function calls(state: TabState | undefined, lane: Lane, n: number, t: bigint, charged = 60n): TabState | undefined {
  let s = state;
  for (let i = 0; i < n; i++) {
    const v = lane.next(100n, t);
    s = planVoucher(s, v, POLICY, at(t));
    lane.receive(v, charged);
  }
  return s;
}

describe('a lane refused before its first receipt', () => {
  it('re-signs the still-pending seq 1 with acked 0, so the lane is not stuck', () => {
    const first = voucher({ requestHash: testBytes32('first call') });
    const s = planVoucher(undefined, first, POLICY, ctx());
    const again = voucher({ requestHash: testBytes32('second call'), issuedAt: NOW + 1_000n });
    const s2 = planVoucher(s, again, POLICY, ctx());
    const lane = s2.lanes.get(0)!;
    expect(lane.head).toMatchObject({ kind: 'pending', seq: 1n, acked: 0n });
    expect(lane.head.kind === 'pending' && lane.head.commitment).toEqual(commitmentId(again));
    expect(lane.superseded.map((x) => x.commitment)).toEqual([commitmentId(first)]);
  });

  it('refuses a seq-1 re-sign that claims debt or chains to a receipt', () => {
    const s = planVoucher(undefined, voucher(), POLICY, ctx());
    refused(() => planVoucher(s, voucher({ ackedCumulative: 1n }), POLICY, ctx()), 'acked_mismatch');
    refused(() => planVoucher(s, voucher({ prevReceiptHash: testBytes32('x') }), POLICY, ctx()), 'prev_receipt_mismatch');
  });

  it('only re-signs seq 1: a receipted lane or a later seq needs a receipt to rewind to', () => {
    const lane = new Lane(TAB, 0);
    const s = calls(undefined, lane, 1, NOW);
    const pending2 = planVoucher(s, lane.next(100n, NOW), POLICY, ctx());
    refused(() => planVoucher(pending2, voucher({ requestHash: testBytes32('again') }), POLICY, ctx()), 'seq_not_next');
    refused(() => planVoucher(pending2, lane.next(100n, NOW, { requestHash: testBytes32('again') }), POLICY, ctx()), 'seq_not_next');
  });

  it('accepts the receipt of either seq-1 voucher, within its own max price, and only one of them', () => {
    const first = voucher({ maxPrice: 100n, requestHash: testBytes32('first') });
    const second = voucher({ maxPrice: 1_000n, requestHash: testBytes32('second'), issuedAt: NOW + 1n });
    const s = planVoucher(planVoucher(undefined, first, POLICY, ctx()), second, POLICY, ctx());
    // The seller had served the first voucher after all: its receipt is the lane's seq 1.
    refused(() => planResync(s, receiptFor(first, 101n), { terms, restoredAt: null }), 'receipt_mismatch');
    const { tab, head } = planResync(s, receiptFor(first, 70n), { terms, restoredAt: null });
    expect(head).toMatchObject({ seq: 1n, cumulative: 70n });
    // The other voucher of that position can no longer be receipted.
    refused(() => planResync(tab, receiptFor(second, 10n), { terms, restoredAt: null }), 'receipt_mismatch');
    expect(tab.lanes.get(0)!.superseded).toEqual([]);
  });

  it('counts the larger max price of a re-signed position against the tab limit', () => {
    const first = voucher({ maxPrice: 900n, requestHash: testBytes32('first') });
    const s = planVoucher(planVoucher(undefined, first, POLICY, ctx()), voucher({ maxPrice: 10n, issuedAt: NOW + 1n }), POLICY, ctx());
    expect(laneWorstCase(s.lanes.get(0)!)).toBe(900n);
    refused(() => planVoucher(s, voucher({ lane: 1, maxPrice: 101n }), { tabLimit: 1_000n }, ctx()), 'over_tab_limit');
  });
});

describe('a lane position replaced more often than keyd remembers', () => {
  /** Signs `n` more seq-1 vouchers on lane 0 of `s` (each refused by the seller, so re-signed), dated after `from`. */
  function resign(s: TabState, n: number, maxPrice: bigint, from: bigint, label: string): TabState {
    let t = s;
    for (let i = 0; i < n; i++) {
      t = planVoucher(t, voucher({ maxPrice, requestHash: testBytes32(`${label} ${i}`), issuedAt: from + BigInt(i) }), POLICY, ctx());
    }
    return t;
  }

  it('keeps signing there, forgetting the replaced voucher with the smallest max_price', () => {
    const first = voucher({ maxPrice: 5_000n, requestHash: testBytes32('first') });
    // The first voucher and 3 * MAX_SUPERSEDED re-signs: every call refused without a receipt.
    const s = resign(planVoucher(undefined, first, POLICY, ctx()), 3 * MAX_SUPERSEDED, 10n, NOW + 1n, 're-sign');
    const lane = s.lanes.get(0)!;
    expect(lane.head).toMatchObject({ kind: 'pending', seq: 1n });
    expect(lane.superseded).toHaveLength(MAX_SUPERSEDED);
    // The dearest voucher is never the one forgotten: it still counts, and its receipt still fits.
    expect(laneWorstCase(lane)).toBe(5_000n);
    refused(() => planVoucher(s, voucher({ lane: 1, maxPrice: 1n }), { tabLimit: 5_000n }, ctx()), 'over_tab_limit');
    expect(planResync(s, receiptFor(first, 4_000n), { terms, restoredAt: null }).head).toMatchObject({ seq: 1n, cumulative: 4_000n });
  });

  it('counts a dearer voucher replaced after the position is full (the newest is never the one dropped)', () => {
    const full = resign(planVoucher(undefined, voucher({ maxPrice: 10n }), POLICY, ctx()), MAX_SUPERSEDED, 10n, NOW + 1n, 'cheap');
    expect(full.lanes.get(0)!.superseded).toHaveLength(MAX_SUPERSEDED);
    const dear = voucher({ maxPrice: 9_000n, requestHash: testBytes32('dear'), issuedAt: NOW + 100n });
    const s = resign(planVoucher(full, dear, POLICY, ctx()), 2, 10n, NOW + 101n, 'after');
    expect(laneWorstCase(s.lanes.get(0)!)).toBe(9_000n);
    refused(() => planVoucher(s, voucher({ lane: 1, maxPrice: 1n, issuedAt: NOW + 200n }), { tabLimit: 9_000n }, ctx()), 'over_tab_limit');
    expect(planResync(s, receiptFor(dear, 8_000n), { terms, restoredAt: null }).head).toMatchObject({ seq: 1n, cumulative: 8_000n });
  });

  it("still chains the next voucher to a forgotten voucher's receipt, which is within the bound the lane counts", () => {
    const forgotten = voucher({ maxPrice: 1n, requestHash: testBytes32('cheapest') });
    const s = resign(planVoucher(undefined, forgotten, POLICY, ctx()), MAX_SUPERSEDED + 1, 10n, NOW + 1n, 're-sign');
    expect(s.lanes.get(0)!.superseded.some((x) => x.maxPrice === 1n)).toBe(false);
    const r = receiptFor(forgotten, 1n);
    refused(() => planResync(s, r, { terms, restoredAt: null }), 'receipt_mismatch');
    const lane = new Lane(TAB, 0);
    lane.receive(forgotten, 1n);
    expect(() => planVoucher(s, lane.next(100n, NOW + 1_000n), POLICY, ctx())).not.toThrow();
  });

  it('keeps a lane rewound at one position many times usable, and closes it one seq back', () => {
    const lane = new Lane(TAB, 0);
    let s = calls(undefined, lane, 1, NOW)!;
    for (let i = 0; i < 3 * MAX_SUPERSEDED; i++) {
      // A call refused without a receipt (403 past_due, 503 chain_unavailable): the client rewinds the lane.
      s = planVoucher(s, lane.next(100n, NOW + 1n, { requestHash: testBytes32(`refused ${i}`) }), POLICY, ctx());
      s = planResync(s, lane.lastReceipt!, { terms, restoredAt: null }).tab;
    }
    expect(s.lanes.get(0)!.superseded).toHaveLength(MAX_SUPERSEDED);
    expect(laneWorstCase(s.lanes.get(0)!)).toBe(60n + 100n);
    s = planVoucher(s, lane.next(100n, NOW + 1n), POLICY, ctx());
    const close = closeFor(TAB, 0, [lane], NOW + 100n);
    const closed = planClose(s, close, ctx({ now: Number(NOW + 100n) }));
    expect(closed.lanes.get(0)!.superseded).toHaveLength(MAX_SUPERSEDED);
    expect(laneWorstCase(closed.lanes.get(0)!)).toBe(60n + 100n);
  });

  it('keeps the largest max_price when a full position overflows on a rewind', () => {
    const first = voucher({ maxPrice: 5_000n, requestHash: testBytes32('first') });
    const s = resign(planVoucher(undefined, first, POLICY, ctx()), MAX_SUPERSEDED, 1n, NOW + 1n, 're-sign');
    const close = { ...closeFor(TAB, 0, [], NOW), lanes: [new Lane(TAB, 0).laneState()], total: 0n };
    const after = planClose(s, close, ctx()).lanes.get(0)!;
    expect(after.superseded).toHaveLength(MAX_SUPERSEDED);
    expect(after.superseded.some((x) => x.maxPrice === 5_000n)).toBe(true);
    expect(laneWorstCase(after)).toBe(5_000n);
  });
});

describe('issued_at strictly increases on a lane', () => {
  /** end(0): the first instant of cycle 1. */
  const E = OPENED_AT + CYCLE_MS;

  it('refuses a second voucher dated end(c), so no voucher in the window of cycle c proves more than its close', () => {
    const a = new Lane(TAB, 0);
    let s = calls(undefined, a, 1, E - 1_000n, 60n); // seq 1 in cycle 0
    const tail0 = a.laneState(); // the lane's last receipt of cycle 0
    const atEnd = a.next(100n, E); // seq 2 dated exactly end(0): cycle 1 for keyd, still in the contract's evidence window of cycle 0
    s = planVoucher(s, atEnd, POLICY, at(E));
    a.receive(atEnd, 40n);
    refused(() => planVoucher(s, a.next(100n, E, { issuedAt: E }), POLICY, at(E)), 'clock_skew');
    refused(() => planVoucher(s, a.next(100n, E, { issuedAt: E - 1n }), POLICY, at(E)), 'clock_skew');
    s = planVoucher(s, a.next(100n, E, { issuedAt: E + 1n }), POLICY, at(E));
    // The only voucher dated end(0) acknowledges exactly what the close of cycle 0 states.
    expect(atEnd.ackedCumulative).toBe(tail0.chargedCumulative);
    const close = { ...closeFor(TAB, 0, [], E + 1n), lanes: [tail0], total: tail0.chargedCumulative };
    expect(planClose(s, close, at(E + 1n)).closedCycle).toBe(0);
  });

  it('counts replaced and rewound vouchers too', () => {
    const first = voucher({ requestHash: testBytes32('first') });
    const s = planVoucher(undefined, first, POLICY, ctx());
    refused(() => planVoucher(s, voucher({ requestHash: testBytes32('again') }), POLICY, ctx()), 'clock_skew');
    expect(() => planVoucher(s, voucher({ requestHash: testBytes32('again'), issuedAt: NOW + 1n }), POLICY, ctx())).not.toThrow();
    const lane = new Lane(TAB, 1);
    let r = calls(undefined, lane, 1, NOW);
    const lost = lane.next(100n, NOW + 5n);
    r = planVoucher(r, lost, POLICY, ctx());
    r = planResync(r, lane.lastReceipt!, { terms, restoredAt: null }).tab; // rewound
    refused(() => planVoucher(r, lane.next(100n, NOW + 5n, { issuedAt: NOW + 5n, requestHash: testBytes32('B') }), POLICY, ctx()), 'clock_skew');
    expect(() => planVoucher(r, lane.next(100n, NOW + 6n, { issuedAt: NOW + 6n }), POLICY, ctx())).not.toThrow();
  });
});

describe('vouchers replaced at the open position', () => {
  /** Two receipted calls, then voucher 3 (A) rewound and voucher 3' (B) signed. */
  function rewoundAndResigned() {
    const lane = new Lane(TAB, 0);
    let s = calls(undefined, lane, 2, NOW);
    const a = lane.next(100n, NOW, { requestHash: testBytes32('A') });
    s = planVoucher(s, a, POLICY, ctx());
    s = planResync(s, lane.lastReceipt!, { terms, restoredAt: null }).tab;
    const b = lane.next(100n, NOW + 1_000n, { requestHash: testBytes32('B') });
    s = planVoucher(s, b, POLICY, ctx());
    return { lane, s: s!, a, b };
  }

  it("accepts the seller's zero-charge receipt for a stale call the buyer had rewound and re-signed", () => {
    const { lane, s, a } = rewoundAndResigned();
    const { tab, head } = planResync(s, receiptFor(a, 0n), { terms, restoredAt: null });
    expect(head).toMatchObject({ seq: 3n, cumulative: 120n });
    lane.receive(a, 0n);
    expect(() => planVoucher(tab, lane.next(100n, NOW), POLICY, ctx())).not.toThrow();
  });

  it('accepts a late charged receipt of the rewound voucher, within its max price', () => {
    const { s, a } = rewoundAndResigned();
    expect(planResync(s, receiptFor(a, 100n), { terms, restoredAt: null }).head).toMatchObject({ seq: 3n, cumulative: 220n });
    refused(() => planResync(s, receiptFor(a, 101n), { terms, restoredAt: null }), 'receipt_mismatch');
  });

  it('accepts a zero-charge receipt at the open position even for a voucher it no longer knows, but nothing that charges', () => {
    const { s, a } = rewoundAndResigned();
    const unknown = { ...receiptFor(a, 0n), voucherHash: testBytes32('forgotten voucher') };
    expect(planResync(s, unknown, { terms, restoredAt: null }).head).toMatchObject({ seq: 3n, cumulative: 120n });
    refused(() => planResync(s, { ...unknown, charged: 1n, chargedCumulative: 121n }, { terms, restoredAt: null }), 'receipt_mismatch');
    refused(() => planResync(s, { ...unknown, chargedCumulative: 119n }, { terms, restoredAt: null }), 'receipt_mismatch');
  });

  it('accepts the rewound voucher’s receipt before anything is re-signed, too', () => {
    const lane = new Lane(TAB, 0);
    let s = calls(undefined, lane, 1, NOW);
    const a = lane.next(100n, NOW);
    s = planVoucher(s, a, POLICY, ctx());
    s = planResync(s, lane.lastReceipt!, { terms, restoredAt: null }).tab;
    expect(planResync(s, receiptFor(a, 40n), { terms, restoredAt: null }).head).toMatchObject({ seq: 2n, cumulative: 100n });
  });
});

describe('closing the previous cycle while calls go on', () => {
  /**
   * Lane 0: two calls in cycle 0, one receipted in cycle 1 and one in flight in cycle 1.
   * Lane 1: one call in cycle 0. Lane 2: its first call in cycle 1.
   */
  function acrossTheBoundary() {
    const a = new Lane(TAB, 0);
    const b = new Lane(TAB, 1);
    const c = new Lane(TAB, 2);
    let s = calls(undefined, a, 2, NOW);
    s = calls(s, b, 1, NOW, 70n);
    const tailA = a.laneState();
    s = calls(s, a, 1, C1, 10n);
    const inFlight = a.next(100n, C1);
    s = planVoucher(s, inFlight, POLICY, at(C1));
    s = calls(s, c, 1, C1, 5n);
    return { a, b, c, s: s!, inFlight, tailA, tailB: b.laneState() };
  }

  function closeOf(cycle: number, lanes: ReturnType<Lane['laneState']>[], total?: bigint) {
    return { ...closeFor(TAB, cycle, [], C1), lanes, total: total ?? lanes.reduce((x, l) => x + l.chargedCumulative, 0n) };
  }

  it('states each lane at its last receipt of the named cycle, and vouchers go on in the current one', () => {
    const { a, b, c, s, inFlight, tailA, tailB } = acrossTheBoundary();
    const next = planClose(s, closeOf(0, [tailA, tailB]), at(C1));
    expect(next.closedCycle).toBe(0);
    // Lane 0 keeps its head (voucher 4 in flight); its closed mark is the cycle-0 receipt.
    expect(next.lanes.get(0)).toMatchObject({ head: { kind: 'pending', seq: 4n }, closed: { seq: 2n, cumulative: 120n } });
    // Calls in cycle 1 are not refused, on any lane.
    a.receive(inFlight, 1n);
    const later = C1 + 1_000n;
    expect(() => planVoucher(next, a.next(100n, later), POLICY, at(later))).not.toThrow();
    expect(() => planVoucher(next, b.next(100n, later), POLICY, at(later))).not.toThrow();
    expect(() => planVoucher(next, c.next(100n, later), POLICY, at(later))).not.toThrow();
  });

  it('refuses a close of the previous cycle that states a receipt of the current one', () => {
    const { a, s, tailB } = acrossTheBoundary();
    refused(() => planClose(s, closeOf(0, [a.laneState(), tailB]), at(C1)), 'close_mismatch');
  });

  it('refuses leaving out a lane with receipts in the named cycle, stating one with none, or a wrong total', () => {
    const { c, s, tailA, tailB } = acrossTheBoundary();
    refused(() => planClose(s, closeOf(0, [tailA], 120n + 70n), at(C1)), 'close_incomplete');
    refused(() => planClose(s, closeOf(0, [tailA, tailB, c.laneState()]), at(C1)), 'close_mismatch');
    refused(() => planClose(s, closeOf(0, [tailA, tailB], 120n + 70n + 1n), at(C1)), 'close_total_mismatch');
  });

  it('refuses a voucher backdated into the closed cycle, and a voucher going back a cycle on its lane', () => {
    const { a, b, s, inFlight, tailA, tailB } = acrossTheBoundary();
    const next = planClose(s, closeOf(0, [tailA, tailB]), at(C1));
    const backdated = C1 - 10_000n;
    refused(() => planVoucher(next, b.next(100n, backdated, { issuedAt: backdated }), POLICY, at(C1)), 'cycle_closed');
    // Without any close, a lane's vouchers still may not go back a cycle.
    a.receive(inFlight, 1n);
    refused(() => planVoucher(s, a.next(100n, backdated, { issuedAt: backdated }), POLICY, at(C1)), 'clock_skew');
  });

  it('closes the current cycle at the lane heads, as before', () => {
    const { a, c, s, tailB } = acrossTheBoundary();
    // Lane 0 states the receipt before its in-flight voucher; every changed lane is stated.
    const next = planClose(s, closeOf(1, [a.laneState(), tailB, c.laneState()]), at(C1));
    expect(next.closedCycle).toBe(1);
  });

  it('keeps the cycle boundary across a restart, and reads state files written before it was tracked', () => {
    const { s } = acrossTheBoundary();
    const json = stateToJson({ generation: 'abcdef0123', counter: 3, restoredAt: null, tabs: new Map([['k', s]]) });
    const back = stateFromJson(json).tabs.get('k')!.lanes.get(0)!;
    expect(back.cycle).toBe(1);
    expect(back.boundary).toMatchObject({ cycle: 0, before: 1, seq: 2n, cumulative: 120n });
    const legacy = JSON.parse(json) as { tabs: Record<string, { lanes: Record<string, Record<string, unknown>> }> };
    for (const lane of Object.values(legacy.tabs['k']!.lanes)) {
      delete lane['cycle'];
      delete lane['boundary'];
      delete lane['superseded'];
      delete lane['issuedAt'];
    }
    const old = stateFromJson(JSON.stringify(legacy)).tabs.get('k')!.lanes.get(0)!;
    expect(old).toMatchObject({ cycle: null, boundary: null, superseded: [], issuedAt: null });
    expect(back.issuedAt).toBe(s.lanes.get(0)!.issuedAt);
    expect(back.issuedAt).toBeGreaterThanOrEqual(C1);
    // A tail keyd's own vouchers dated is written without a bound, so older keyd reads it as before.
    expect(back.boundary!.bound).toBeUndefined();
    expect(JSON.stringify(legacy)).not.toContain('"bound"');
  });

  it("keeps a taught cycle tail's bound across a restart", () => {
    const { s } = acrossTheBoundary();
    const lane0 = s.lanes.get(0)!;
    const bound = { seq: 3n, cumulative: 180n, receiptHash: new Uint8Array(32).fill(7) };
    const taught: TabState = { ...s, lanes: new Map([...s.lanes, [0, { ...lane0, boundary: { ...lane0.boundary!, bound } }]]) };
    const json = stateToJson({ generation: 'abcdef0123', counter: 3, restoredAt: null, tabs: new Map([['k', taught]]) });
    const back = stateFromJson(json).tabs.get('k')!.lanes.get(0)!;
    expect(back.boundary).toEqual({ ...lane0.boundary!, bound });
    // A malformed bound is refused like any other malformed state.
    expect(() => stateFromJson(json.replace('"bound":{', '"bound":{"extra":1,'))).toThrow(/malformed/);
  });

  it('has nothing to state for a lane whose vouchers are all in a later cycle', () => {
    const lane = new Lane(TAB, 0);
    const s = calls(undefined, lane, 1, C1);
    refused(() => planClose(s, closeOf(0, [lane.laneState()]), at(C1)), 'close_mismatch');
  });
});

describe("the on-chain bound on a caller's voucher policy", () => {
  it('clamps tabLimit to settled_total + limit when the tab directory knows it', () => {
    const chain = tabTerms(TAB, { onChainLimit: 500n });
    const c = (over: Partial<VoucherContext> = {}) => ctx({ terms: chain, ...over });
    // The caller claims a far larger limit; keyd holds the voucher to what the chain allows.
    refused(() => planVoucher(undefined, voucher({ maxPrice: 501n }), { tabLimit: 1_000_000n }, c()), 'over_tab_limit');
    expect(() => planVoucher(undefined, voucher({ maxPrice: 500n }), { tabLimit: 1_000_000n }, c())).not.toThrow();
    // A smaller caller limit still applies.
    refused(() => planVoucher(undefined, voucher({ maxPrice: 300n }), { tabLimit: 200n }, c()), 'over_tab_limit');
  });

  it('clamps a cycle budget to the same bound', () => {
    const chain = tabTerms(TAB, { onChainLimit: 500n });
    refused(() => planVoucher(undefined, voucher({ maxPrice: 400n }), { tabLimit: 1_000_000n, cycleBudget: 300n }, ctx({ terms: chain })), 'over_cycle_budget');
    const lane = new Lane(TAB, 0);
    let s = planVoucher(undefined, lane.next(300n, NOW), { tabLimit: 10n ** 9n, cycleBudget: 10n ** 9n }, ctx({ terms: chain }));
    lane.receive(lane.next(300n, NOW), 0n);
    refused(() => planVoucher(s, lane.next(201n, NOW), { tabLimit: 10n ** 9n, cycleBudget: 10n ** 9n }, ctx({ terms: chain })), 'over_cycle_budget');
    s = planVoucher(s, lane.next(200n, NOW), { tabLimit: 10n ** 9n, cycleBudget: 10n ** 9n }, ctx({ terms: chain }));
    expect(s.spend?.amount).toBe(500n);
  });

  it('keeps the caller values when the directory has no on-chain bound (in-process test signers)', () => {
    expect(() => planVoucher(undefined, voucher({ maxPrice: 900_000n }), { tabLimit: 1_000_000n }, ctx())).not.toThrow();
  });
});
