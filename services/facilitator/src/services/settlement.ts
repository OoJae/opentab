/**
 * The amount a `settleTab` must attach, recomputed from the tab's recorded lanes and the close
 * voucher exactly as `tab_bureau.settleTab` checks it (spec §2.6, §3.7).
 */
import type { CloseVoucherV1, TabView } from '@opentab/codec';
import { FacilitatorError } from '../errors.js';

export interface AmountDue {
  /** microCCD the transaction must attach: the new total minus what is already settled. */
  readonly due: bigint;
  /** Sum over all lanes of the larger of the recorded and stated charged_cumulative. */
  readonly total: bigint;
  /** Receipted calls this settlement covers: the sum of the seq advance on each stated lane. */
  readonly paidCalls: bigint;
}

function reject(code: string, message: string): FacilitatorError {
  return new FacilitatorError(code, 422, message);
}

/** Recomputes the amount due; throws 422 for any close the contract would reject. */
export function amountDue(tab: TabView, close: CloseVoucherV1): AmountDue {
  const stated = new Map<number, { seq: bigint; charged: bigint }>();
  const laneCount = Math.min(tab.maxLanes, tab.lanes.length);
  let previous = -1;
  for (const lane of close.lanes) {
    if (lane.lane <= previous) throw reject('lanes_not_increasing', 'close lanes must be strictly increasing');
    if (lane.lane >= laneCount) throw reject('lane_out_of_range', `lane ${lane.lane} is not below max_lanes ${tab.maxLanes}`);
    previous = lane.lane;
    stated.set(lane.lane, { seq: lane.seq, charged: lane.chargedCumulative });
  }
  let total = 0n;
  let paidCalls = 0n;
  tab.lanes.forEach((recorded, index) => {
    const s = stated.get(index);
    if (s === undefined) {
      total += recorded.chargedCumulative;
      return;
    }
    if (s.seq < recorded.seq || s.charged < recorded.chargedCumulative) {
      throw reject('lane_regressed', `lane ${index} is behind its recorded state`);
    }
    total += s.charged;
    paidCalls += s.seq - recorded.seq;
  });
  if (close.total !== total) throw reject('total_mismatch', `close total ${close.total} != recomputed ${total}`);
  return { due: total - tab.settledTotal, total, paidCalls };
}
