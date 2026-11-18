/**
 * Close matching (spec §2.6, §2.7, §4). The seller acks a CloseVoucherV1 only when it states
 * exactly what the seller's receipts say at the end of the cycle it names, so the receipts it
 * covers fall in that cycle (or earlier) and none from a later cycle is included or missing. A call
 * falls in the cycle of its voucher's issued_at (the instant `reportDefault` judges evidence by,
 * signed by the buyer), not of the seller's receipt time, so a buyer that settles the previous
 * cycle while it calls on in the current one states exactly what the seller expects:
 *
 * - the named cycle is one `settleTab` accepts now (the current cycle or the one before it, and not
 *   before the last settled cycle);
 * - stated lanes are strictly increasing and below the tab's `max_lanes`;
 * - every stated lane equals the seller's last receipt on that lane whose voucher was issued before the cycle ends
 *   (seq, charged_cumulative and the receipt hash; an unused lane is seq 0, 0, zero hash);
 * - every lane the close leaves out keeps its on-chain recorded state, which must already equal
 *   that last receipt;
 * - `total` is the sum over all lanes of the stated or recorded charged_cumulative.
 */
import { bytesEqual, type CloseVoucherV1, type TabView, zeroHash } from '@opentab/codec';
import { laneHeadOf, type LaneHead, type SignedReceipt } from './lanes.js';

export type CloseMismatchField =
  | 'cycle'
  | 'lane_order'
  | 'lane_range'
  | 'seq'
  | 'charged_cumulative'
  | 'last_receipt_hash'
  | 'omitted_lane'
  | 'total';

export interface CloseMismatch {
  /** The lane concerned, or null for the cycle and the total. */
  readonly lane: number | null;
  readonly field: CloseMismatchField;
}

/**
 * Everything in `close` that disagrees with the seller's receipts. `receipts` are the last receipt
 * of each lane whose voucher was issued before the end of `close.cycle`; `currentCycle` is the tab's cycle now.
 */
export function closeMismatches(
  close: CloseVoucherV1,
  tab: Pick<TabView, 'maxLanes' | 'lanes' | 'lastSettledCycle'>,
  receipts: readonly SignedReceipt[],
  currentCycle: bigint,
): CloseMismatch[] {
  const out: CloseMismatch[] = [];
  const named = BigInt(close.cycle);
  if (named > currentCycle || named + 1n < currentCycle || close.cycle < (tab.lastSettledCycle ?? 0)) {
    out.push({ lane: null, field: 'cycle' });
  }

  const heads = new Map<number, LaneHead>(receipts.map((r) => [r.receipt.lane, laneHeadOf(r)]));
  const stated = new Map<number, bigint>();
  let previous = -1;
  for (const s of close.lanes) {
    if (s.lane <= previous) out.push({ lane: s.lane, field: 'lane_order' });
    previous = Math.max(previous, s.lane);
    if (s.lane >= tab.maxLanes) {
      out.push({ lane: s.lane, field: 'lane_range' });
      continue;
    }
    stated.set(s.lane, s.chargedCumulative);
    const head = heads.get(s.lane);
    if (s.seq !== (head?.seq ?? 0n)) out.push({ lane: s.lane, field: 'seq' });
    if (s.chargedCumulative !== (head?.chargedCumulative ?? 0n)) out.push({ lane: s.lane, field: 'charged_cumulative' });
    if (!bytesEqual(s.lastReceiptHash, head?.receiptHash ?? zeroHash())) out.push({ lane: s.lane, field: 'last_receipt_hash' });
  }

  for (const head of heads.values()) {
    if (stated.has(head.lane)) continue;
    const recorded = tab.lanes[head.lane];
    if (recorded?.seq !== head.seq || recorded.chargedCumulative !== head.chargedCumulative) {
      out.push({ lane: head.lane, field: 'omitted_lane' });
    }
  }

  let effective = 0n;
  for (let lane = 0; lane < tab.maxLanes; lane++) {
    effective += stated.get(lane) ?? tab.lanes[lane]?.chargedCumulative ?? 0n;
  }
  if (close.total !== effective) out.push({ lane: null, field: 'total' });
  return out;
}
