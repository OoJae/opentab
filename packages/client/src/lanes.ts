/**
 * The buyer's lanes (spec §2.4): each lane carries at most one call without a receipt, so a tab
 * with `max_lanes` lanes runs that many calls at once. A lane's head is its last verified receipt;
 * the next voucher on the lane continues it (`seq + 1`, its `charged_cumulative`, its hash).
 */
import { receiptHash, type ReceiptV1, zeroHash } from '@opentab/codec';
import { ClientError } from './errors.js';

/** The verified state of one lane. */
export interface LaneHead {
  readonly seq: bigint;
  readonly cumulative: bigint;
  /** H(last receipt), 32 zero bytes on an unused lane. */
  readonly receiptHash: Uint8Array;
  /** issued_at of the last receipt (0 on an unused lane). */
  readonly issuedAt: bigint;
  /**
   * issued_at of the voucher the last receipt answers: the call belongs to that voucher's cycle.
   * Null when unknown (a snapshot receipt the seller sent without its voucher), and on an unused lane.
   */
  readonly voucherIssuedAt: bigint | null;
  /** The last receipt and its signature, kept to rewind keyd when a voucher never reached the seller. */
  readonly last: { readonly receipt: ReceiptV1; readonly sig: Uint8Array } | null;
}

export const FRESH_LANE: LaneHead = Object.freeze({
  seq: 0n,
  cumulative: 0n,
  receiptHash: zeroHash(),
  issuedAt: 0n,
  voucherIssuedAt: null,
  last: null,
});

export function headOf(receipt: ReceiptV1, sig: Uint8Array, voucherIssuedAt: bigint | null = null): LaneHead {
  return {
    seq: receipt.seq,
    cumulative: receipt.chargedCumulative,
    receiptHash: receiptHash(receipt),
    issuedAt: receipt.issuedAt,
    voucherIssuedAt,
    last: { receipt, sig: Uint8Array.from(sig) },
  };
}

/**
 * Lane heads plus a pool of free lanes: `acquire` hands out the lowest-numbered free, usable lane
 * (waiters are served FIFO) and `release` returns it. Reusing low lanes first keeps lanes that
 * already hold a receipt in use, so a refused voucher can usually be rewound (a lane refused before
 * its first receipt cannot). A blocked lane is never handed out; when no usable lane is left,
 * waiting and new callers fail with `no_usable_lane`.
 */
export class Lanes {
  readonly count: number;
  readonly #heads: LaneHead[];
  readonly #free: number[];
  /** Lanes that cannot be used until resynced from a seller receipt. */
  readonly #blocked = new Set<number>();
  readonly #waiters: { resolve: (lane: number) => void; reject: (e: Error) => void }[] = [];

  constructor(count: number) {
    if (!Number.isInteger(count) || count < 1) throw new RangeError('a tab has at least one lane');
    this.count = count;
    this.#heads = Array.from({ length: count }, () => FRESH_LANE);
    this.#free = Array.from({ length: count }, (_, i) => i);
  }

  head(lane: number): LaneHead {
    const h = this.#heads[lane];
    if (h === undefined) throw new RangeError(`lane ${lane} is out of range`);
    return h;
  }

  heads(): readonly LaneHead[] {
    return [...this.#heads];
  }

  /** Moves a lane to a verified receipt (never back) and unblocks it. */
  advance(lane: number, head: LaneHead): void {
    if (head.seq >= this.head(lane).seq) this.#heads[lane] = head;
    this.#blocked.delete(lane);
  }

  /** Sets a lane to the seller's signed snapshot (a corrective resync may move it back) and unblocks it. */
  reset(lane: number, head: LaneHead): void {
    this.head(lane);
    this.#heads[lane] = head;
    this.#blocked.delete(lane);
  }

  /** Marks a lane unusable until a receipt resyncs it (keyd holds a voucher the seller never saw). */
  block(lane: number): void {
    this.head(lane);
    this.#blocked.add(lane);
    if (this.usable() === 0) {
      for (const w of this.#waiters.splice(0)) w.reject(noLane());
    }
  }

  /** Makes a blocked lane usable again without moving it (keyd can sign its next voucher). */
  unblock(lane: number): void {
    this.head(lane);
    this.#blocked.delete(lane);
  }

  isBlocked(lane: number): boolean {
    return this.#blocked.has(lane);
  }

  /** Number of lanes not blocked. */
  usable(): number {
    return this.count - this.#blocked.size;
  }

  /** Waits for a free, usable lane. */
  acquire(): Promise<number> {
    if (this.usable() === 0) return Promise.reject(noLane());
    let best = -1;
    for (const [i, l] of this.#free.entries()) {
      if (!this.#blocked.has(l) && (best < 0 || l < (this.#free[best] as number))) best = i;
    }
    if (best >= 0) return Promise.resolve(this.#free.splice(best, 1)[0] as number);
    return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
  }

  /** Returns a lane to the pool, handing it to the next waiter when it is usable. */
  release(lane: number): void {
    if (!this.#blocked.has(lane)) {
      const next = this.#waiters.shift();
      if (next !== undefined) {
        next.resolve(lane);
        return;
      }
    }
    this.#free.push(lane);
  }
}

function noLane(): ClientError {
  return new ClientError('no_usable_lane', 'every lane of the tab waits for a resync from the seller');
}
