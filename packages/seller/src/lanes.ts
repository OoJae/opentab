/**
 * Lane state from the seller's receipts (spec §2.4, §2.5). A lane's head is its last receipt; the
 * next voucher on the lane must continue it exactly:
 * - `seq` = head.seq + 1 (1 on an unused lane);
 * - `acked_cumulative` = head.charged_cumulative (0 on an unused lane);
 * - `prev_receipt_hash` = H(head receipt) (32 zero bytes on an unused lane).
 */
import { bytesEqual, decodeReceiptV1, type ReceiptV1, sha256, toHex, type VoucherV1, zeroHash } from '@opentab/codec';
import type { ReceiptRecord } from './store/types.js';

/** A seller-signed receipt, decoded. */
export interface SignedReceipt {
  readonly receipt: ReceiptV1;
  /** ReceiptV1 bytes (domain tag ‖ body). */
  readonly bytes: Uint8Array;
  readonly sig: Uint8Array;
  /** The buyer-signed VoucherV1 it answers, when known (the buyer dates the call by its issued_at). */
  readonly voucher?: Uint8Array;
  readonly voucherSig?: Uint8Array;
}

/** Decodes a stored receipt (strictly; a corrupt record throws). */
export function signedReceiptOf(record: ReceiptRecord): SignedReceipt {
  const base = { receipt: decodeReceiptV1(record.bytes), bytes: record.bytes, sig: record.sig };
  return record.voucher === undefined || record.voucherSig === undefined ? base : { ...base, voucher: record.voucher, voucherSig: record.voucherSig };
}

export interface LaneHead {
  readonly lane: number;
  readonly seq: bigint;
  readonly chargedCumulative: bigint;
  /** H(ReceiptV1) of the last receipt. */
  readonly receiptHash: Uint8Array;
}

export function laneHeadOf(r: SignedReceipt): LaneHead {
  return { lane: r.receipt.lane, seq: r.receipt.seq, chargedCumulative: r.receipt.chargedCumulative, receiptHash: sha256(r.bytes) };
}

/** The first rule a voucher breaks against its lane head, or null when it continues the lane. */
export type LaneMismatch = 'seq' | 'acked_cumulative' | 'prev_receipt_hash';

export function laneMismatch(voucher: VoucherV1, head: LaneHead | undefined): LaneMismatch | null {
  if (voucher.seq !== (head?.seq ?? 0n) + 1n) return 'seq';
  if (voucher.ackedCumulative !== (head?.chargedCumulative ?? 0n)) return 'acked_cumulative';
  if (!bytesEqual(voucher.prevReceiptHash, head?.receiptHash ?? zeroHash())) return 'prev_receipt_hash';
  return null;
}

/** Sum of the charged_cumulative of the given lane heads. */
export function totalOf(receipts: readonly SignedReceipt[]): bigint {
  return receipts.reduce((sum, r) => sum + r.receipt.chargedCumulative, 0n);
}

/**
 * One lane of a lane snapshot, as JSON: the lane's last receipt and the seller's signature, plus
 * the voucher it answers and the buyer's signature over it (so the buyer can date the call by the
 * voucher's issued_at; it checks `H(voucher) = receipt.voucher_hash` and its own signature).
 */
export interface LaneReceiptJSON {
  lane: number;
  seq: string;
  /** hex(ReceiptV1) */
  receipt: string;
  /** hex(seller signature) */
  sig: string;
  /** hex(VoucherV1), when known */
  voucher?: string;
  /** hex(buyer signature over the voucher), when known */
  voucherSig?: string;
}

export function laneReceiptJSON(r: SignedReceipt): LaneReceiptJSON {
  const base = { lane: r.receipt.lane, seq: r.receipt.seq.toString(), receipt: toHex(r.bytes), sig: toHex(r.sig) };
  return r.voucher === undefined || r.voucherSig === undefined ? base : { ...base, voucher: toHex(r.voucher), voucherSig: toHex(r.voucherSig) };
}
