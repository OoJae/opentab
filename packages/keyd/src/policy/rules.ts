/**
 * The buyer-side voucher policy as pure functions over a tab's persisted state. Each planner
 * either throws a {@link KeydError} (the request is refused, nothing changes) or returns the
 * tab's next state, which the engine persists before any signature is released.
 *
 * Lane facts keyd relies on (spec §2.4-2.6): voucher `seq` on a lane carries the receipted lane
 * total before it (`acked_cumulative`) and H(receipt seq-1); its receipt charges at most
 * `max_price`. So after signing voucher n keyd knows receipt n-1 exactly and bounds receipt n.
 */
import {
  bytesEqual,
  type CloseVoucherV1,
  commitmentId,
  MAX_LANES,
  type ReceiptV1,
  receiptHash,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import { ensure, KeydError } from '../errors.js';
import type { VoucherPolicy } from '../signer.js';
import { FRESH_HEAD, type LaneHead, type LaneState, laneExposure, type ReceiptedHead, type TabState } from './state.js';
import type { TabTerms } from './tabs.js';

const ZERO_HASH = zeroHash();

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

/** The 0-based cycle containing `t` (spec §3.6), or -1 before the tab opened. */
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
 * Voucher rules: lane in range; issued_at within the skew and not before the tab opened; its
 * cycle not closed; max_price within the operator cap; the lane synced; seq = last + 1; the acked
 * total consistent with the lane head (exactly the known receipt, or within the pending voucher's
 * bound); Σ lane exposure <= tabLimit; Σ max_price this cycle <= cycleBudget.
 */
export function planVoucher(tab: TabState | undefined, v: VoucherV1, policy: VoucherPolicy, ctx: VoucherContext): TabState {
  const { terms } = ctx;
  checkPolicy(policy);
  checkLane(v.lane, terms);
  checkSkew(v.issuedAt, ctx, 'voucher issued_at');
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
  const head: LaneHead = rec?.head ?? FRESH_HEAD;
  ensure(v.seq === head.seq + 1n, 'seq_not_next', `lane ${v.lane}: expected seq ${head.seq + 1n}, got ${v.seq}`);
  if (head.kind === 'pending') {
    ensure(
      v.ackedCumulative >= head.acked && v.ackedCumulative <= head.acked + head.maxPrice,
      'acked_mismatch',
      `lane ${v.lane}: acked ${v.ackedCumulative} is outside [${head.acked}, ${head.acked + head.maxPrice}]`,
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

  let exposure = v.ackedCumulative + v.maxPrice;
  for (const [lane, ls] of tab?.lanes ?? []) if (lane !== v.lane) exposure += laneExposure(ls.head);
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
  lanes.set(v.lane, {
    head: {
      kind: 'pending',
      seq: v.seq,
      acked: v.ackedCumulative,
      maxPrice: v.maxPrice,
      prevReceiptHash: Uint8Array.from(v.prevReceiptHash),
      commitment: commitmentId(v),
    },
    synced: true,
    closed: rec?.closed ?? null,
  });
  return { closedCycle, spend, lanes };
}

/** The receipted head a close's lane state implies, given keyd's head for that lane. */
function closeLaneHead(head: LaneHead, s: CloseVoucherV1['lanes'][number]): ReceiptedHead {
  if (head.kind === 'receipted') {
    ensure(
      s.seq === head.seq && s.chargedCumulative === head.cumulative && bytesEqual(s.lastReceiptHash, head.receiptHash),
      'close_mismatch',
      `lane ${s.lane}: the close must state seq ${head.seq}, cumulative ${head.cumulative} and the known receipt hash`,
    );
    return head;
  }
  if (s.seq === head.seq) {
    ensure(
      s.chargedCumulative >= head.acked && s.chargedCumulative <= head.acked + head.maxPrice,
      'close_mismatch',
      `lane ${s.lane}: cumulative ${s.chargedCumulative} is outside [${head.acked}, ${head.acked + head.maxPrice}]`,
    );
    ensure(
      !bytesEqual(s.lastReceiptHash, ZERO_HASH) && !bytesEqual(s.lastReceiptHash, head.prevReceiptHash),
      'close_mismatch',
      `lane ${s.lane}: last_receipt_hash cannot be the hash of an earlier receipt`,
    );
    return { kind: 'receipted', seq: s.seq, cumulative: s.chargedCumulative, receiptHash: Uint8Array.from(s.lastReceiptHash) };
  }
  if (s.seq === head.seq - 1n) {
    ensure(
      s.chargedCumulative === head.acked && bytesEqual(s.lastReceiptHash, head.prevReceiptHash),
      'close_mismatch',
      `lane ${s.lane}: seq ${s.seq} must state cumulative ${head.acked} and the receipt hash voucher ${head.seq} named`,
    );
    return { kind: 'receipted', seq: s.seq, cumulative: head.acked, receiptHash: head.prevReceiptHash };
  }
  throw new KeydError('close_mismatch', `lane ${s.lane}: seq ${s.seq} is neither ${head.seq} nor ${head.seq - 1n}`);
}

/**
 * Close rules: issued_at within the skew; the cycle is the current one or the one before and not
 * before the last close; lanes strictly increasing, in range, synced and consistent with the
 * persisted lane heads; every lane that changed since the last close is stated; `total` equals
 * the sum over all lanes ever used of their (new) receipted cumulative.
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

  const lanes = new Map<number, LaneState>(tab.lanes);
  const stated = new Set<number>();
  let previous = -1;
  for (const s of close.lanes) {
    ensure(s.lane > previous, 'close_mismatch', 'close lanes must be strictly increasing');
    previous = s.lane;
    checkLane(s.lane, terms);
    const rec = tab.lanes.get(s.lane);
    ensure(rec !== undefined, 'close_mismatch', `lane ${s.lane}: keyd signed no voucher on it`);
    ensure(rec.synced, 'lane_unsynced', `lane ${s.lane} must be resynced before it can be closed`);
    const head = closeLaneHead(rec.head, s);
    lanes.set(s.lane, { head, synced: true, closed: { seq: head.seq, cumulative: head.cumulative } });
    stated.add(s.lane);
  }

  let total = 0n;
  for (const [lane, ls] of lanes) {
    const h = ls.head;
    if (!stated.has(lane)) {
      ensure(
        h.kind === 'receipted' && ls.closed !== null && ls.closed.seq === h.seq && ls.closed.cumulative === h.cumulative,
        'close_incomplete',
        `lane ${lane} changed since the last close and must be stated`,
      );
    }
    total += laneExposure(h);
  }
  ensure(close.total === total, 'close_total_mismatch', `close total must be ${total}, got ${close.total}`);
  return {
    closedCycle: tab.closedCycle === null ? close.cycle : Math.max(tab.closedCycle, close.cycle),
    spend: tab.spend,
    lanes,
  };
}

/**
 * Resync rules for a seller receipt whose signature the caller has already verified against the
 * tab's seller keys. A synced lane accepts the receipt for its pending voucher (it must answer
 * that voucher's commitment within its max_price) or for the voucher before (a rewind: the pending
 * voucher never reached the seller). An unsynced lane also accepts a later receipt, whose
 * cumulative may not be below what keyd already knew. Older receipts are refused.
 */
export function planResync(tab: TabState | undefined, r: ReceiptV1, ctx: ResyncContext): { tab: TabState; head: ReceiptedHead } {
  checkLane(r.lane, ctx.terms);
  ensure(r.seq >= 1n, 'receipt_mismatch', 'a receipt seq starts at 1');
  ensure(r.charged <= r.chargedCumulative, 'receipt_mismatch', 'receipt charged exceeds its cumulative');
  const fromReceipt: ReceiptedHead = { kind: 'receipted', seq: r.seq, cumulative: r.chargedCumulative, receiptHash: receiptHash(r) };
  const rec = tab?.lanes.get(r.lane);
  let next: ReceiptedHead;
  if (rec === undefined) {
    ensure(!isLaneSynced(tab, r.lane, ctx.terms, ctx.restoredAt), 'receipt_mismatch', `lane ${r.lane}: keyd signed no voucher on it`);
    next = fromReceipt;
  } else if (rec.head.kind === 'pending') {
    const head = rec.head;
    if (r.seq === head.seq) {
      ensure(bytesEqual(r.voucherHash, head.commitment), 'receipt_mismatch', `lane ${r.lane}: the receipt answers a different voucher`);
      ensure(
        r.charged <= head.maxPrice && r.chargedCumulative === head.acked + r.charged,
        'receipt_mismatch',
        `lane ${r.lane}: the receipt's charge does not fit voucher ${head.seq}`,
      );
      next = fromReceipt;
    } else if (r.seq === head.seq - 1n) {
      ensure(
        r.chargedCumulative === head.acked && bytesEqual(fromReceipt.receiptHash, head.prevReceiptHash),
        'receipt_mismatch',
        `lane ${r.lane}: receipt ${r.seq} is not the one voucher ${head.seq} acknowledged`,
      );
      next = fromReceipt;
    } else if (r.seq > head.seq && !rec.synced) {
      ensure(r.chargedCumulative >= head.acked, 'receipt_mismatch', `lane ${r.lane}: the receipt's cumulative is below the known total`);
      next = fromReceipt;
    } else if (r.seq > head.seq) {
      throw new KeydError('receipt_mismatch', `lane ${r.lane}: receipt ${r.seq} is for a voucher keyd never signed`);
    } else {
      throw new KeydError('stale_receipt', `lane ${r.lane}: receipt ${r.seq} is older than voucher ${head.seq - 1n}`);
    }
  } else {
    const head = rec.head;
    if (r.seq === head.seq) {
      ensure(bytesEqual(fromReceipt.receiptHash, head.receiptHash), 'receipt_mismatch', `lane ${r.lane}: a different receipt ${r.seq} is already known`);
      next = head;
    } else if (r.seq > head.seq && !rec.synced) {
      ensure(r.chargedCumulative >= head.cumulative, 'receipt_mismatch', `lane ${r.lane}: the receipt's cumulative is below the known total`);
      next = fromReceipt;
    } else if (r.seq > head.seq) {
      throw new KeydError('receipt_mismatch', `lane ${r.lane}: receipt ${r.seq} is for a voucher keyd never signed`);
    } else {
      throw new KeydError('stale_receipt', `lane ${r.lane}: receipt ${r.seq} is older than the known receipt ${head.seq}`);
    }
  }
  const lanes = new Map<number, LaneState>(tab?.lanes ?? []);
  lanes.set(r.lane, { head: next, synced: true, closed: rec?.closed ?? null });
  return { tab: { closedCycle: tab?.closedCycle ?? null, spend: tab?.spend ?? null, lanes }, head: next };
}
