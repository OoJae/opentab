/**
 * The buyer-side voucher policy as pure functions over a tab's persisted state. Each planner
 * either throws a {@link KeydError} (the request is refused, nothing changes) or returns the
 * tab's next state, which the engine persists before any signature is released.
 *
 * Lane facts keyd relies on (spec §2.4-2.6): voucher `seq` on a lane carries the receipted lane
 * total before it (`acked_cumulative`) and H(receipt seq-1); its receipt charges at most
 * `max_price`. So after signing voucher n keyd knows receipt n-1 exactly and bounds receipt n.
 *
 * Cycles: a call belongs to the cycle of its voucher's `issued_at` (the same instant
 * `reportDefault` judges evidence by). keyd keeps, per lane, the cycle of its last voucher and the
 * last receipt of the lane's previous cycle segment, so a close may name the previous cycle and
 * state each lane exactly at its last receipt of that cycle while vouchers go on in the current one.
 *
 * Restores: a lane keyd lost track of (unsynced) moves on only with a seller receipt sent with the
 * buyer-signed voucher it answers. That voucher is keyd's own earlier decision: its
 * acked_cumulative and max_price bound what the receipt may claim, and its issued_at dates it. A
 * close never states more than the tab's on-chain bound (`settled_total + limit`).
 */
import {
  bytesEqual,
  type CloseVoucherV1,
  commitmentId,
  contractAddressEqual,
  MAX_LANES,
  type ReceiptV1,
  receiptHash,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import { ensure, KeydError } from '../errors.js';
import type { VoucherPolicy } from '../signer.js';
import {
  type CycleTail,
  FRESH_HEAD,
  type LaneHead,
  type LaneState,
  laneExposure,
  laneWorstCase,
  MAX_SUPERSEDED,
  type ReceiptedHead,
  type SupersededVoucher,
  supersededMax,
  type TabState,
} from './state.js';
import type { TabTerms } from './tabs.js';

const ZERO_HASH = zeroHash();

/**
 * Furthest a voucher's issued_at may be ahead of keyd's clock, ms (the past side keeps the full
 * clock skew). The contract stops credit 60 s after a close is requested; a voucher dated further
 * ahead would fall in a cycle the buyer can leave unreported, so keyd signs none.
 */
export const MAX_VOUCHER_AHEAD_MS = 15_000;

export interface PolicyClock {
  /** keyd's clock, ms. */
  now: number;
  /** Allowed distance between a message's issued_at and `now`, ms. */
  maxSkewMs: number;
}

export interface VoucherContext extends PolicyClock {
  terms: TabTerms;
  restoredAt: number | null;
  /** Optional operator cap on any voucher's max_price. */
  maxPricePerCall: bigint | undefined;
}

export interface CloseContext extends PolicyClock {
  terms: TabTerms;
}

export interface ResyncContext {
  terms: TabTerms;
  restoredAt: number | null;
}

/** The 0-based cycle containing `t` (spec §2.4: a call belongs to the cycle of its voucher's issued_at), or -1 before the tab opened. */
export function cycleOf(t: bigint, terms: TabTerms): number {
  if (t < terms.openedAt) return -1;
  return Number((t - terms.openedAt) / terms.cycleMs);
}

/** A lane is usable unless a restore made it unsynced; a lane with no record is fresh unless its tab predates the restore. */
export function isLaneSynced(tab: TabState | undefined, lane: number, terms: TabTerms, restoredAt: number | null): boolean {
  const rec = tab?.lanes.get(lane);
  if (rec !== undefined) return rec.synced;
  return restoredAt === null || terms.openedAt > BigInt(restoredAt);
}

function checkLane(lane: number, terms: TabTerms): void {
  ensure(
    lane < terms.maxLanes && lane < MAX_LANES,
    'lane_out_of_range',
    `lane ${lane} is outside the tab's ${terms.maxLanes} lanes`,
  );
}

function checkSkew(t: bigint, clock: PolicyClock, what: string): void {
  const d = t - BigInt(clock.now);
  const skew = BigInt(clock.maxSkewMs);
  ensure(d <= skew && d >= -skew, 'clock_skew', `${what} ${t} is more than ${clock.maxSkewMs} ms from keyd's clock`);
}

/** A voucher's issued_at: at most the clock skew behind keyd's clock, and at most {@link MAX_VOUCHER_AHEAD_MS} ahead (or the skew, when smaller). */
function checkVoucherTime(t: bigint, clock: PolicyClock): void {
  checkSkew(t, clock, 'voucher issued_at');
  const ahead = Math.min(clock.maxSkewMs, MAX_VOUCHER_AHEAD_MS);
  ensure(t - BigInt(clock.now) <= BigInt(ahead), 'clock_skew', `voucher issued_at ${t} is more than ${ahead} ms ahead of keyd's clock`);
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/** Validates a voucher policy supplied by a caller. */
export function checkPolicy(policy: VoucherPolicy): void {
  ensure(typeof policy.tabLimit === 'bigint' && policy.tabLimit >= 0n, 'invalid_params', 'policy.tabLimit must be a non-negative bigint');
  ensure(
    policy.cycleBudget === undefined || (typeof policy.cycleBudget === 'bigint' && policy.cycleBudget >= 0n),
    'invalid_params',
    'policy.cycleBudget must be a non-negative bigint when present',
  );
}

/**
 * The caller's policy within the tab's on-chain bound (`settled_total + limit`) when the tab
 * directory knows it: a caller can only tighten what the chain allows, never widen it.
 */
export function clampPolicy(policy: VoucherPolicy, onChainLimit: bigint | undefined): VoucherPolicy {
  if (onChainLimit === undefined) return policy;
  const tabLimit = policy.tabLimit < onChainLimit ? policy.tabLimit : onChainLimit;
  if (policy.cycleBudget === undefined) return { tabLimit };
  return { tabLimit, cycleBudget: policy.cycleBudget < onChainLimit ? policy.cycleBudget : onChainLimit };
}

/**
 * Remembers a replaced voucher at its position; entries of other positions are dropped. A position
 * keeps at most {@link MAX_SUPERSEDED} replaced vouchers: past that, the one with the smallest
 * max_price is forgotten (the oldest of equals), never the newest. Exposure counts only the largest
 * max_price at a position (`supersededMax`, `laneWorstCase`), so it stays exact, and signing never
 * stops at a position however often a call is refused and re-signed. A receipt for a forgotten
 * voucher is refused by `resyncLane` unless it charges nothing, but it charges at most the max_price
 * the lane still counts, so the next voucher can acknowledge it once that position is pending.
 */
function withSuperseded(list: readonly SupersededVoucher[], entry: SupersededVoucher): SupersededVoucher[] {
  const kept = list.filter((s) => s.seq === entry.seq);
  if (kept.some((s) => bytesEqual(s.commitment, entry.commitment))) return kept;
  const next = [...kept, entry];
  while (next.length > MAX_SUPERSEDED) {
    let drop = 0;
    for (let i = 1; i < next.length; i++) if (next[i]!.maxPrice < next[drop]!.maxPrice) drop = i;
    next.splice(drop, 1);
  }
  return next;
}

/**
 * Voucher rules: lane in range; issued_at at most the skew behind keyd's clock and at most
 * {@link MAX_VOUCHER_AHEAD_MS} ahead, not before the tab opened, and later than the lane's last
 * voucher; its cycle not closed; max_price within the operator cap; the lane synced; seq = last + 1
 * (or seq 1 again while the lane's seq-1 voucher has no receipt); the acked total consistent with
 * the lane head (exactly the known receipt, or within the pending voucher's bound); Σ lane
 * exposure <= tabLimit; Σ max_price this cycle <= cycleBudget.
 *
 * A seq-1 voucher can be signed again at seq 1 because it proves no debt (acked_cumulative 0) and
 * the seller serves at most one voucher per lane position (and charges each commitment once), so
 * at most one of them is ever receipted; the replaced one is remembered so its receipt still fits
 * (see `withSuperseded` for a position replaced more than {@link MAX_SUPERSEDED} times).
 *
 * issued_at strictly increases on a lane. The contract takes a voucher dated exactly end(c) as
 * evidence for cycle c, while keyd (and every cycle clock) puts it in c + 1. With a strict increase,
 * a voucher dated end(c) is the lane's first of c + 1, so its acked_cumulative is the lane's last
 * receipt of c, which a close of c states: it can never prove more debt in c than was settled.
 */
export function planVoucher(tab: TabState | undefined, v: VoucherV1, caller: VoucherPolicy, ctx: VoucherContext): TabState {
  const { terms } = ctx;
  checkPolicy(caller);
  const policy = clampPolicy(caller, terms.onChainLimit);
  checkLane(v.lane, terms);
  checkVoucherTime(v.issuedAt, ctx);
  ensure(v.issuedAt >= terms.openedAt, 'clock_skew', 'voucher issued_at is before the tab opened');
  const cycle = cycleOf(v.issuedAt, terms);
  const closedCycle = tab?.closedCycle ?? null;
  ensure(closedCycle === null || cycle > closedCycle, 'cycle_closed', `cycle ${cycle} is already closed (closed through ${closedCycle})`);
  ensure(
    ctx.maxPricePerCall === undefined || v.maxPrice <= ctx.maxPricePerCall,
    'over_price_cap',
    `max_price ${v.maxPrice} exceeds keyd's per-call cap ${ctx.maxPricePerCall}`,
  );
  ensure(isLaneSynced(tab, v.lane, terms, ctx.restoredAt), 'lane_unsynced', `lane ${v.lane} must be resynced from a seller receipt after a restore`);

  const rec = tab?.lanes.get(v.lane);
  ensure(
    rec === undefined || rec.cycle === null || cycle >= rec.cycle,
    'clock_skew',
    `lane ${v.lane}: voucher issued_at is in cycle ${cycle}, before the lane's last voucher (cycle ${rec?.cycle})`,
  );
  const head: LaneHead = rec?.head ?? FRESH_HEAD;
  const commitment = commitmentId(v);
  // A different seq-1 voucher in place of one that has no receipt (never the same voucher twice).
  const resign =
    head.kind === 'pending' &&
    head.seq === 1n &&
    v.seq === 1n &&
    !bytesEqual(commitment, head.commitment) &&
    !(rec?.superseded ?? []).some((s) => bytesEqual(s.commitment, commitment));
  if (resign) {
    ensure(v.ackedCumulative === 0n, 'acked_mismatch', `lane ${v.lane}: a seq-1 voucher acknowledges nothing (acked 0)`);
    ensure(bytesEqual(v.prevReceiptHash, ZERO_HASH), 'prev_receipt_mismatch', `lane ${v.lane}: a seq-1 voucher has a zero prev_receipt_hash`);
  } else {
    ensure(v.seq === head.seq + 1n, 'seq_not_next', `lane ${v.lane}: expected seq ${head.seq + 1n}, got ${v.seq}`);
    if (head.kind === 'pending') {
      const bound = head.acked + max(head.maxPrice, supersededMax(rec, head.seq));
      ensure(
        v.ackedCumulative >= head.acked && v.ackedCumulative <= bound,
        'acked_mismatch',
        `lane ${v.lane}: acked ${v.ackedCumulative} is outside [${head.acked}, ${bound}]`,
      );
      ensure(
        !bytesEqual(v.prevReceiptHash, ZERO_HASH) && !bytesEqual(v.prevReceiptHash, head.prevReceiptHash),
        'prev_receipt_mismatch',
        `lane ${v.lane}: prev_receipt_hash cannot be the hash of an earlier receipt`,
      );
    } else {
      ensure(v.ackedCumulative === head.cumulative, 'acked_mismatch', `lane ${v.lane}: acked must be ${head.cumulative}, got ${v.ackedCumulative}`);
      ensure(bytesEqual(v.prevReceiptHash, head.receiptHash), 'prev_receipt_mismatch', `lane ${v.lane}: prev_receipt_hash does not match the last receipt`);
    }
  }
  const lastIssued = rec?.issuedAt ?? null;
  ensure(
    lastIssued === null || v.issuedAt > lastIssued,
    'clock_skew',
    `lane ${v.lane}: voucher issued_at ${v.issuedAt} is not later than the lane's last voucher (${lastIssued})`,
  );

  const superseded =
    resign && head.kind === 'pending'
      ? withSuperseded(rec?.superseded ?? [], {
          seq: head.seq,
          acked: head.acked,
          maxPrice: head.maxPrice,
          commitment: head.commitment,
          cycle: rec?.cycle ?? null,
        })
      : (rec?.superseded ?? []).filter((s) => s.seq === v.seq);
  const lane: LaneState = {
    head: {
      kind: 'pending',
      seq: v.seq,
      acked: v.ackedCumulative,
      maxPrice: v.maxPrice,
      prevReceiptHash: Uint8Array.from(v.prevReceiptHash),
      commitment,
    },
    synced: true,
    closed: rec?.closed ?? null,
    cycle,
    boundary: nextBoundary(rec, v, cycle, resign),
    superseded,
    issuedAt: v.issuedAt,
  };

  let exposure = laneWorstCase(lane);
  for (const [n, ls] of tab?.lanes ?? []) if (n !== v.lane) exposure += laneWorstCase(ls);
  ensure(exposure <= policy.tabLimit, 'over_tab_limit', `tab exposure ${exposure} would exceed tabLimit ${policy.tabLimit}`);

  const prev = tab?.spend ?? null;
  const sameOrLater = prev !== null && prev.cycle >= cycle;
  const spend = { cycle: sameOrLater ? prev.cycle : cycle, amount: (sameOrLater ? prev.amount : 0n) + v.maxPrice };
  ensure(
    policy.cycleBudget === undefined || spend.amount <= policy.cycleBudget,
    'over_cycle_budget',
    `cycle spend ${spend.amount} would exceed cycleBudget ${policy.cycleBudget}`,
  );

  const lanes = new Map(tab?.lanes ?? []);
  lanes.set(v.lane, lane);
  return { closedCycle, spend, lanes };
}

/**
 * The lane's boundary after signing `v` in `cycle`: when `v` is the lane's first voucher of a
 * later cycle, the receipt it acknowledges (seq - 1, exactly known from `v`) ends the earlier segment.
 */
function nextBoundary(rec: LaneState | undefined, v: VoucherV1, cycle: number, resign: boolean): CycleTail | null {
  const current = rec?.boundary ?? null;
  if (rec === undefined || resign || v.seq < 2n) return current;
  if (rec.cycle !== null && rec.cycle >= cycle) return current;
  return { cycle: rec.cycle, before: cycle, seq: v.seq - 1n, cumulative: v.ackedCumulative, receiptHash: Uint8Array.from(v.prevReceiptHash) };
}

/**
 * The boundary once the lane's head is the receipt at `seq` of a voucher from `cycle` (a replaced
 * voucher's receipt was accepted): a transition into the head's position now lands in that cycle.
 */
function boundaryAt(b: CycleTail | null, seq: bigint, cycle: number | null): CycleTail | null {
  if (b === null || b.seq !== seq - 1n || cycle === null) return b;
  if (b.cycle !== null && b.cycle >= cycle) return null;
  return { ...b, before: cycle };
}

/** What a close naming cycle `c` must state for a lane. */
type Tail =
  /** The lane's head: every voucher it holds is from cycle `c` or before (or keyd cannot date it). */
  | { readonly kind: 'head' }
  /**
   * Exactly this receipt: the lane's last one of cycle `c`; later vouchers are from later cycles.
   * `undated` when keyd cannot date it (a lane resynced after a restore): it is the lane's last
   * receipt before the segment's cycle, but keyd cannot tell whether the lane had any receipt in
   * cycle `c` itself, so a close may also leave the lane out (stating no more than the chain holds).
   */
  | { readonly kind: 'exact'; readonly seq: bigint; readonly cumulative: bigint; readonly receiptHash: Uint8Array; readonly undated: boolean }
  /** Nothing: every voucher of the lane is from a later cycle. */
  | { readonly kind: 'none' };

function tailAt(ls: LaneState, lane: number, c: number): Tail {
  if (ls.cycle === null || ls.cycle <= c) return { kind: 'head' };
  const b = ls.boundary;
  if (b === null) return { kind: 'none' };
  if (b.before > c && (b.cycle === null || b.cycle <= c)) {
    return { kind: 'exact', seq: b.seq, cumulative: b.cumulative, receiptHash: b.receiptHash, undated: b.cycle === null };
  }
  throw new KeydError('close_mismatch', `lane ${lane}: keyd does not know the lane's last receipt of cycle ${c}`);
}

/**
 * A close statement at the lane's head: the known receipt exactly; or, for a pending voucher, its
 * own seq (within its bound) or the seq before it (exactly). Returns the lane after the close.
 */
function closeAtHead(rec: LaneState, s: CloseVoucherV1['lanes'][number]): LaneState {
  const head = rec.head;
  const closed = { seq: s.seq, cumulative: s.chargedCumulative };
  if (head.kind === 'receipted') {
    ensure(
      s.seq === head.seq && s.chargedCumulative === head.cumulative && bytesEqual(s.lastReceiptHash, head.receiptHash),
      'close_mismatch',
      `lane ${s.lane}: the close must state seq ${head.seq}, cumulative ${head.cumulative} and the known receipt hash`,
    );
    return { ...rec, closed };
  }
  if (s.seq === head.seq) {
    const bound = head.acked + max(head.maxPrice, supersededMax(rec, head.seq));
    ensure(
      s.chargedCumulative >= head.acked && s.chargedCumulative <= bound,
      'close_mismatch',
      `lane ${s.lane}: cumulative ${s.chargedCumulative} is outside [${head.acked}, ${bound}]`,
    );
    ensure(
      !bytesEqual(s.lastReceiptHash, ZERO_HASH) && !bytesEqual(s.lastReceiptHash, head.prevReceiptHash),
      'close_mismatch',
      `lane ${s.lane}: last_receipt_hash cannot be the hash of an earlier receipt`,
    );
    const receipted: ReceiptedHead = { kind: 'receipted', seq: s.seq, cumulative: s.chargedCumulative, receiptHash: Uint8Array.from(s.lastReceiptHash) };
    return { ...rec, head: receipted, closed, superseded: [] };
  }
  if (s.seq === head.seq - 1n) {
    ensure(
      s.chargedCumulative === head.acked && bytesEqual(s.lastReceiptHash, head.prevReceiptHash),
      'close_mismatch',
      `lane ${s.lane}: seq ${s.seq} must state cumulative ${head.acked} and the receipt hash voucher ${head.seq} named`,
    );
    // The pending voucher is set aside, like a rewind: its receipt still fits if it comes.
    return { ...rewound(rec, head), closed };
  }
  throw new KeydError('close_mismatch', `lane ${s.lane}: seq ${s.seq} is neither ${head.seq} nor ${head.seq - 1n}`);
}

/** The lane rewound from its pending voucher to the receipt before it; the voucher is remembered as replaced. */
function rewound(rec: LaneState, head: Extract<LaneHead, { kind: 'pending' }>): LaneState {
  const receipted: ReceiptedHead = { kind: 'receipted', seq: head.seq - 1n, cumulative: head.acked, receiptHash: head.prevReceiptHash };
  const superseded = withSuperseded(rec.superseded, {
    seq: head.seq,
    acked: head.acked,
    maxPrice: head.maxPrice,
    commitment: head.commitment,
    cycle: rec.cycle,
  });
  // Voucher seq-1 was signed in the boundary's cycle when the boundary is its receipt, else in the same cycle.
  const b = rec.boundary;
  if (b !== null && b.seq === receipted.seq) return { ...rec, head: receipted, cycle: b.cycle, boundary: null, superseded };
  return { ...rec, head: receipted, superseded };
}

/**
 * Close rules: issued_at within the skew; the cycle is the current one or the one before and not
 * before the last close; lanes strictly increasing, in range and synced. Each stated lane is the
 * lane's last receipt of the named cycle: the head (as known or bounded) when the lane's vouchers
 * are all from that cycle or before, else exactly the receipt that ended that cycle on the lane;
 * a lane whose vouchers are all from later cycles is not stated. Every lane whose last receipt of
 * the cycle differs from what the last close stated must be stated (except one whose earlier
 * receipts keyd cannot date, see {@link Tail}), and `total` is the sum over all lanes of the stated
 * (or last closed) cumulative, at most the tab's on-chain bound (`settled_total + limit`) when the
 * tab directory knows it.
 */
export function planClose(tab: TabState | undefined, close: CloseVoucherV1, ctx: CloseContext): TabState {
  const { terms } = ctx;
  ensure(tab !== undefined && tab.lanes.size > 0, 'close_mismatch', `tab ${close.tabId}: keyd signed no vouchers on it`);
  ensure(close.lanes.length > 0, 'close_mismatch', 'a close must state at least one lane');
  checkSkew(close.issuedAt, ctx, 'close issued_at');
  const earliest = Math.max(0, cycleOf(BigInt(ctx.now - ctx.maxSkewMs), terms) - 1);
  const latest = cycleOf(BigInt(ctx.now + ctx.maxSkewMs), terms);
  ensure(
    close.cycle >= earliest && close.cycle <= latest,
    'cycle_out_of_range',
    `close cycle ${close.cycle} must be the current cycle or the one before (${earliest}..${latest})`,
  );
  ensure(
    tab.closedCycle === null || close.cycle >= tab.closedCycle,
    'cycle_out_of_range',
    `close cycle ${close.cycle} is before the last closed cycle ${tab.closedCycle}`,
  );
  const c = close.cycle;

  const lanes = new Map<number, LaneState>(tab.lanes);
  const stated = new Map<number, bigint>();
  let previous = -1;
  for (const s of close.lanes) {
    ensure(s.lane > previous, 'close_mismatch', 'close lanes must be strictly increasing');
    previous = s.lane;
    checkLane(s.lane, terms);
    const rec = tab.lanes.get(s.lane);
    ensure(rec !== undefined, 'close_mismatch', `lane ${s.lane}: keyd signed no voucher on it`);
    ensure(rec.synced, 'lane_unsynced', `lane ${s.lane} must be resynced before it can be closed`);
    const tail = tailAt(rec, s.lane, c);
    if (tail.kind === 'none') throw new KeydError('close_mismatch', `lane ${s.lane}: it has no voucher in cycle ${c} or before`);
    if (tail.kind === 'exact') {
      ensure(
        s.seq === tail.seq && s.chargedCumulative === tail.cumulative && bytesEqual(s.lastReceiptHash, tail.receiptHash),
        'close_mismatch',
        `lane ${s.lane}: the close must state the lane's last receipt of cycle ${c}: seq ${tail.seq}, cumulative ${tail.cumulative}`,
      );
      lanes.set(s.lane, { ...rec, closed: { seq: s.seq, cumulative: s.chargedCumulative } });
    } else {
      lanes.set(s.lane, closeAtHead(rec, s));
    }
    stated.set(s.lane, s.chargedCumulative);
  }

  let total = 0n;
  for (const [lane, ls] of tab.lanes) {
    const cum = stated.get(lane);
    if (cum !== undefined) {
      total += cum;
      continue;
    }
    const tail = tailAt(ls, lane, c);
    if (tail.kind === 'head') {
      const h = ls.head;
      ensure(
        h.kind === 'receipted' && ls.closed !== null && ls.closed.seq === h.seq && ls.closed.cumulative === h.cumulative,
        'close_incomplete',
        `lane ${lane} changed since the last close and must be stated`,
      );
      total += laneExposure(h);
    } else if (tail.kind === 'exact' && !tail.undated) {
      ensure(
        ls.closed !== null && ls.closed.seq === tail.seq && ls.closed.cumulative === tail.cumulative,
        'close_incomplete',
        `lane ${lane} has receipts in cycle ${c} the last close did not state; it must be stated`,
      );
      total += tail.cumulative;
    } else {
      total += ls.closed?.cumulative ?? 0n;
    }
  }
  ensure(close.total === total, 'close_total_mismatch', `close total must be ${total}, got ${close.total}`);
  // settleTab pays total - settled_total and has no cap of its own; a buyer never owes more than the
  // limit above what is settled (every call passed check_spend against it).
  ensure(
    terms.onChainLimit === undefined || close.total <= terms.onChainLimit,
    'over_tab_limit',
    `close total ${close.total} exceeds the tab's on-chain bound ${terms.onChainLimit} (settled_total + limit)`,
  );
  return {
    closedCycle: tab.closedCycle === null ? c : Math.max(tab.closedCycle, c),
    spend: tab.spend,
    lanes,
  };
}

/**
 * Checks the buyer-signed voucher sent with a resync receipt (the engine has checked the buyer's
 * signature over it): it is the voucher the receipt answers (it hashes to the receipt's
 * voucher_hash and sits at the receipt's domain, tab, lane and seq), it is dated after the tab
 * opened, and the receipt charges at most its max_price on top of its acked_cumulative.
 */
function checkAnswered(r: ReceiptV1, v: VoucherV1, terms: TabTerms): void {
  ensure(bytesEqual(commitmentId(v), r.voucherHash), 'receipt_mismatch', `lane ${r.lane}: the voucher sent with receipt ${r.seq} is not the one it answers`);
  ensure(
    bytesEqual(v.genesis, r.genesis) && contractAddressEqual(v.bureau, r.bureau) && v.tabId === r.tabId && v.lane === r.lane && v.seq === r.seq,
    'receipt_mismatch',
    `lane ${r.lane}: the voucher sent with receipt ${r.seq} is for another position`,
  );
  ensure(v.issuedAt >= terms.openedAt, 'receipt_mismatch', `lane ${r.lane}: voucher ${v.seq} is dated before the tab opened`);
  ensure(
    r.charged <= v.maxPrice && r.chargedCumulative === v.ackedCumulative + r.charged,
    'receipt_mismatch',
    `lane ${r.lane}: receipt ${r.seq} does not fit its voucher (charged at most max_price ${v.maxPrice}, cumulative exactly acked ${v.ackedCumulative} plus the charge)`,
  );
}

function requireAnswered(answered: VoucherV1 | undefined, lane: number): VoucherV1 {
  ensure(
    answered !== undefined,
    'receipt_mismatch',
    `lane ${lane} is unsynced: keyd resyncs it only from a seller receipt sent with the buyer-signed voucher it answers`,
  );
  return answered;
}

/**
 * The lane after an unsynced resync from receipt `r` of voucher `v`, at or
 * after the open position of `base` (keyd's record of the lane, receipted or pending; undefined
 * when keyd has none). `v` must fit there: right after `base`'s head it continues it exactly as a
 * voucher keyd signs would (after a pending voucher, within that voucher's bound); further on it
 * acknowledges at least the total keyd knew, and it is dated after every voucher keyd signed on the
 * lane. The voucher dates the new head; the receipt before it ends the lane's previous cycle
 * segment, exactly when `v` comes right after `base`, otherwise undated (see {@link Tail}).
 */
function resyncedAhead(base: LaneState | undefined, r: ReceiptV1, head: ReceiptedHead, v: VoucherV1, terms: TabTerms): LaneState {
  const vc = cycleOf(v.issuedAt, terms);
  const known = base?.head ?? FRESH_HEAD;
  const adjacent = v.seq === known.seq + 1n;
  if (known.kind === 'receipted') {
    ensure(
      adjacent ? v.ackedCumulative === known.cumulative && bytesEqual(v.prevReceiptHash, known.receiptHash) : v.ackedCumulative >= known.cumulative,
      'receipt_mismatch',
      `lane ${r.lane}: voucher ${v.seq} does not continue keyd's last known receipt ${known.seq}`,
    );
  } else {
    const bound = known.acked + max(known.maxPrice, supersededMax(base, known.seq));
    ensure(
      adjacent
        ? v.ackedCumulative >= known.acked &&
            v.ackedCumulative <= bound &&
            !bytesEqual(v.prevReceiptHash, ZERO_HASH) &&
            !bytesEqual(v.prevReceiptHash, known.prevReceiptHash)
        : v.ackedCumulative >= known.acked,
      'receipt_mismatch',
      `lane ${r.lane}: voucher ${v.seq} does not continue keyd's pending voucher ${known.seq}`,
    );
  }
  const lastIssued = base?.issuedAt ?? null;
  ensure(
    lastIssued === null || v.issuedAt > lastIssued,
    'receipt_mismatch',
    `lane ${r.lane}: voucher ${v.seq} is not dated after keyd's last voucher on the lane`,
  );
  let boundary: CycleTail | null;
  if (v.seq === 1n) boundary = null;
  else if (adjacent && base !== undefined) boundary = nextBoundary(base, v, vc, false);
  else boundary = { cycle: null, before: vc, seq: v.seq - 1n, cumulative: v.ackedCumulative, receiptHash: Uint8Array.from(v.prevReceiptHash) };
  return { head, synced: true, closed: base?.closed ?? null, cycle: vc, boundary, superseded: [], issuedAt: v.issuedAt };
}

/**
 * The lane once an earlier receipt (before the last receipt keyd knows exactly), sent with its
 * voucher dated in cycle `vc`, dates the lane's previous cycle segment: allowed when keyd cannot
 * date that segment itself (an undated boundary, after a resync from a restore) and the receipt
 * comes at or before the boundary, before the boundary's cycle, and not before the last close. The
 * receipt keyd already holds as a dated boundary changes nothing. Null when neither applies.
 *
 * A tail dated that way (it keeps the undated tail as its `bound`) may later move forward to a later
 * such receipt, dated no earlier and still before the boundary's cycle, never past the bound: the
 * receipt that dated it may have been an earlier one than the segment's last (a seller snapshot that
 * left receipts out). Moving forward only makes a close state more in that cycle, paying earlier,
 * never more in all. A tail keyd dated from its own vouchers never moves.
 */
function datedTail(rec: LaneState, r: ReceiptV1, rh: Uint8Array, vc: number): LaneState | null {
  const b = rec.boundary;
  if (b === null) return null;
  if (b.cycle !== null && b.seq === r.seq && bytesEqual(b.receiptHash, rh)) return rec;
  const upTo = b.cycle === null ? b : b.bound;
  if (upTo === undefined) return null;
  const fits =
    r.seq <= upTo.seq &&
    r.chargedCumulative <= upTo.cumulative &&
    (r.seq < upTo.seq || bytesEqual(upTo.receiptHash, rh)) &&
    vc < b.before &&
    (b.cycle === null || (r.seq > b.seq && r.chargedCumulative >= b.cumulative && vc >= b.cycle)) &&
    (rec.closed === null || (r.seq >= rec.closed.seq && r.chargedCumulative >= rec.closed.cumulative));
  if (!fits) return null;
  const bound = { seq: upTo.seq, cumulative: upTo.cumulative, receiptHash: Uint8Array.from(upTo.receiptHash) };
  return { ...rec, boundary: { cycle: vc, before: b.before, seq: r.seq, cumulative: r.chargedCumulative, receiptHash: rh, bound } };
}

/** The last receipt keyd knows exactly on a lane: its receipted head, or the one its pending voucher acknowledged. */
function exactHead(head: LaneHead): ReceiptedHead {
  return head.kind === 'receipted' ? head : { kind: 'receipted', seq: head.seq - 1n, cumulative: head.acked, receiptHash: head.prevReceiptHash };
}

/**
 * Resync rules for a seller receipt whose signature the caller has already verified against the
 * tab's seller keys, with the buyer-signed voucher it answers when the caller has it (`answered`,
 * whose buyer signature the caller has verified too; when given it must fit the receipt).
 *
 * - A synced lane accepts the receipt for its pending voucher (it must answer that voucher's
 *   commitment within its max_price) or for the voucher before (a rewind: the pending voucher is
 *   set aside as replaced, because the seller may still hold it).
 * - At the lane's open position it also accepts the receipt of a replaced voucher (within that
 *   voucher's max_price), and a zero-charge receipt for any voucher (a seller closing a stale call:
 *   it adds no debt, its cumulative is exactly the known total).
 * - An unsynced lane (after a restore) also accepts a later receipt, only with its voucher: the
 *   voucher must fit where keyd's record of the lane ends ({@link resyncedAhead}), and the receipt
 *   charges at most its max_price on top of its acked_cumulative. A seller cannot set any other
 *   debt: without the voucher the lane stays unsynced.
 * - An earlier receipt with its voucher may date the lane's previous cycle segment when keyd
 *   cannot ({@link datedTail}); the lane stays where it is. Other older receipts are refused.
 *
 * Returns the tab and the lane's head after the resync: the receipt, except when it only dated an
 * earlier cycle tail; then the last receipt keyd knows exactly on the lane, which did not move (a
 * caller never moves its own lane back to an earlier receipt keyd took only as a tail).
 */
export function planResync(
  tab: TabState | undefined,
  r: ReceiptV1,
  ctx: ResyncContext,
  answered?: VoucherV1,
): { tab: TabState; head: ReceiptedHead } {
  checkLane(r.lane, ctx.terms);
  ensure(r.seq >= 1n, 'receipt_mismatch', 'a receipt seq starts at 1');
  ensure(r.charged <= r.chargedCumulative, 'receipt_mismatch', 'receipt charged exceeds its cumulative');
  if (answered !== undefined) checkAnswered(r, answered, ctx.terms);
  const fromReceipt: ReceiptedHead = { kind: 'receipted', seq: r.seq, cumulative: r.chargedCumulative, receiptHash: receiptHash(r) };
  const rec = tab?.lanes.get(r.lane);
  let next: LaneState;
  // The lane's head after the resync: this receipt, unless it only dated an earlier cycle tail.
  let recorded = fromReceipt;
  if (rec === undefined) {
    ensure(!isLaneSynced(tab, r.lane, ctx.terms, ctx.restoredAt), 'receipt_mismatch', `lane ${r.lane}: keyd signed no voucher on it`);
    next = resyncedAhead(undefined, r, fromReceipt, requireAnswered(answered, r.lane), ctx.terms);
  } else {
    const head = rec.head;
    const open = head.kind === 'pending' ? head.seq : head.seq + 1n;
    const known = head.kind === 'pending' ? head.acked : head.cumulative;
    // The last receipt keyd knows exactly: the head, or the one a pending voucher acknowledged.
    const exact = head.kind === 'pending' ? head.seq - 1n : head.seq;
    const pendingOwn = head.kind === 'pending' && r.seq === head.seq && bytesEqual(r.voucherHash, head.commitment);
    const replaced = rec.superseded.find((s) => s.seq === r.seq && bytesEqual(s.commitment, r.voucherHash));
    if (r.seq === open && !pendingOwn && replaced !== undefined) {
      ensure(
        replaced.acked === known && r.charged <= replaced.maxPrice && r.chargedCumulative === replaced.acked + r.charged,
        'receipt_mismatch',
        `lane ${r.lane}: the receipt's charge does not fit the replaced voucher ${r.seq}`,
      );
      next = { ...rec, head: fromReceipt, synced: true, cycle: replaced.cycle, boundary: boundaryAt(rec.boundary, r.seq, replaced.cycle), superseded: [] };
    } else if (r.seq === open && !pendingOwn && r.charged === 0n && r.chargedCumulative === known && rec.synced) {
      // A zero-charge receipt at the open position: the seller closed a call of this lane; it adds no debt.
      next = { ...rec, head: fromReceipt, cycle: null, superseded: [] };
    } else if (r.seq < exact && answered !== undefined && rec.synced) {
      const dated = datedTail(rec, r, fromReceipt.receiptHash, cycleOf(answered.issuedAt, ctx.terms));
      if (dated === null) throw new KeydError('stale_receipt', `lane ${r.lane}: receipt ${r.seq} is older than the known receipt ${exact}`);
      next = dated;
      // The lane does not move back to it: the answer stays the last receipt keyd knows exactly.
      recorded = exactHead(head);
    } else if (head.kind === 'pending') {
      if (r.seq === head.seq && !pendingOwn && !rec.synced) {
        // Another voucher at the pending one's position, signed after the state keyd was restored
        // from (the pending one was refused and rewound): it continues the receipt before it.
        next = resyncedAhead(rewound(rec, head), r, fromReceipt, requireAnswered(answered, r.lane), ctx.terms);
      } else if (r.seq === head.seq) {
        ensure(pendingOwn, 'receipt_mismatch', `lane ${r.lane}: the receipt answers a different voucher`);
        ensure(
          r.charged <= head.maxPrice && r.chargedCumulative === head.acked + r.charged,
          'receipt_mismatch',
          `lane ${r.lane}: the receipt's charge does not fit voucher ${head.seq}`,
        );
        next = { ...rec, head: fromReceipt, synced: true, superseded: [] };
      } else if (r.seq === head.seq - 1n) {
        ensure(
          r.chargedCumulative === head.acked && bytesEqual(fromReceipt.receiptHash, head.prevReceiptHash),
          'receipt_mismatch',
          `lane ${r.lane}: receipt ${r.seq} is not the one voucher ${head.seq} acknowledged`,
        );
        next = { ...rewound(rec, head), synced: true };
      } else if (r.seq > head.seq && !rec.synced) {
        next = resyncedAhead(rec, r, fromReceipt, requireAnswered(answered, r.lane), ctx.terms);
      } else if (r.seq > head.seq) {
        throw new KeydError('receipt_mismatch', `lane ${r.lane}: receipt ${r.seq} is for a voucher keyd never signed`);
      } else {
        throw new KeydError('stale_receipt', `lane ${r.lane}: receipt ${r.seq} is older than voucher ${head.seq - 1n}`);
      }
    } else if (r.seq === head.seq) {
      ensure(bytesEqual(fromReceipt.receiptHash, head.receiptHash), 'receipt_mismatch', `lane ${r.lane}: a different receipt ${r.seq} is already known`);
      next = { ...rec, synced: true };
    } else if (r.seq > head.seq && !rec.synced) {
      next = resyncedAhead(rec, r, fromReceipt, requireAnswered(answered, r.lane), ctx.terms);
    } else if (r.seq > head.seq) {
      throw new KeydError('receipt_mismatch', `lane ${r.lane}: receipt ${r.seq} is for a voucher keyd never signed`);
    } else {
      throw new KeydError('stale_receipt', `lane ${r.lane}: receipt ${r.seq} is older than the known receipt ${head.seq}`);
    }
  }
  const lanes = new Map<number, LaneState>(tab?.lanes ?? []);
  lanes.set(r.lane, next);
  return { tab: { closedCycle: tab?.closedCycle ?? null, spend: tab?.spend ?? null, lanes }, head: recorded };
}
