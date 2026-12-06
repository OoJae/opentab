/**
 * Receipt and acknowledgement checks (spec §2.5, §2.7). The buyer signs the next voucher on a lane
 * only after the receipt for the previous one passes {@link verifyReceipt}, so every receipt it
 * builds on is the seller's signed statement of exactly that call.
 */
import {
  bytesEqual,
  closeAckFor,
  type CloseVoucherV1,
  contractAddressEqual,
  type ContractAddress,
  decodeReceiptV1,
  ed25519Verify,
  encodeCloseAckV1,
  decodeVoucherV1,
  type ExternalKeyId,
  type ReceiptV1,
  responseHash,
  sha256,
  verifySessionSignature,
  type VoucherV1,
} from '@opentab/codec';
import { ClientError } from './errors.js';

/** Off-chain checks use strict RFC 8032 verification for ed25519 keys (no small-order keys). */
const STRICT = { strict: true } as const;

/** Whether `sig` over `message` verifies under one of `keys` (seller keys: ed25519). */
export function signedByAny(sig: Uint8Array, message: Uint8Array, keys: readonly Uint8Array[]): boolean {
  return keys.some((k) => ed25519Verify(sig, message, k, STRICT));
}

function fail(field: string): never {
  throw new ClientError('bad_receipt', `the receipt does not match the voucher (${field})`, { details: { field } });
}

export interface ReceiptCheck {
  readonly voucher: VoucherV1;
  /** commitment_id = H(VoucherV1) of the voucher sent. */
  readonly commitmentId: Uint8Array;
  /** ReceiptV1 bytes and the seller's signature, as received. */
  readonly receipt: Uint8Array;
  readonly sig: Uint8Array;
  /** The tab's seller session keys (its snapshot key). */
  readonly sellerKeys: readonly Uint8Array[];
  /** The response body exactly as received; omitted when the seller did not resend it. */
  readonly body?: Uint8Array;
}

/**
 * Decodes and checks a receipt for `voucher`: same domain, tab, lane and seq; it answers this
 * commitment; it charges at most `max_price` and continues the voucher's acked cumulative; it binds
 * the response body; and the tab's seller key signed it.
 */
export function verifyReceipt(c: ReceiptCheck): ReceiptV1 {
  let r: ReceiptV1;
  try {
    r = decodeReceiptV1(c.receipt);
  } catch (e) {
    throw new ClientError('bad_receipt', `not a ReceiptV1: ${(e as Error).message}`);
  }
  const v = c.voucher;
  if (!bytesEqual(r.genesis, v.genesis) || !contractAddressEqual(r.bureau, v.bureau)) fail('domain');
  if (r.tabId !== v.tabId || r.lane !== v.lane || r.seq !== v.seq) fail('position');
  if (!bytesEqual(r.voucherHash, c.commitmentId)) fail('voucher_hash');
  if (r.charged > v.maxPrice) fail('charged');
  if (r.chargedCumulative !== v.ackedCumulative + r.charged) fail('charged_cumulative');
  if (c.body !== undefined && !bytesEqual(r.responseHash, responseHash(c.body))) fail('response_hash');
  if (!signedByAny(c.sig, c.receipt, c.sellerKeys)) {
    throw new ClientError('bad_receipt', "the receipt is not signed by the tab's seller key");
  }
  return r;
}

export interface SnapshotScope {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly tabId: bigint;
  readonly maxLanes: number;
  readonly sellerKeys: readonly Uint8Array[];
}

/**
 * Checks one lane of a seller's lane snapshot: a receipt of this tab and lane, signed by its seller
 * key. That alone says nothing about what the buyer agreed to pay: check the voucher it answers too
 * ({@link verifySnapshotVoucher}) before anything builds on it.
 */
export function verifySnapshotReceipt(scope: SnapshotScope, lane: number, receipt: Uint8Array, sig: Uint8Array): ReceiptV1 {
  let r: ReceiptV1;
  try {
    r = decodeReceiptV1(receipt);
  } catch (e) {
    throw new ClientError('bad_receipt', `not a ReceiptV1: ${(e as Error).message}`);
  }
  if (!bytesEqual(r.genesis, scope.genesis) || !contractAddressEqual(r.bureau, scope.bureau)) fail('domain');
  if (r.tabId !== scope.tabId || r.lane !== lane || lane >= scope.maxLanes || r.seq < 1n) fail('position');
  if (r.chargedCumulative < r.charged) fail('charged_cumulative');
  if (!signedByAny(sig, receipt, scope.sellerKeys)) throw new ClientError('bad_receipt', "the receipt is not signed by the tab's seller key");
  return r;
}

/**
 * Checks the voucher a snapshot receipt answers, as the seller sends it with the receipt: it must
 * be the buyer's own VoucherV1 (it hashes to the receipt's voucher_hash, sits at the receipt's
 * domain, tab, lane and seq, and carries the buyer's signature under `buyerKey`, the line's session
 * key id, in that key's scheme: ed25519, or EIP-191 for an EVM key), and the receipt
 * must charge at most its max_price on top of its acked_cumulative. A seller-signed receipt alone
 * could claim any debt; with the voucher it claims no more than the buyer signed for. Returns the
 * voucher (its issued_at dates the call); throws `bad_receipt` otherwise, also when there is none.
 */
export function verifySnapshotVoucher(r: ReceiptV1, voucher: Uint8Array | undefined, sig: Uint8Array | undefined, buyerKey: ExternalKeyId): VoucherV1 {
  if (voucher === undefined || sig === undefined) {
    throw new ClientError('bad_receipt', 'the seller sent the receipt without the voucher it answers', { details: { field: 'voucher' } });
  }
  let v: VoucherV1;
  try {
    v = decodeVoucherV1(voucher);
  } catch (e) {
    throw new ClientError('bad_receipt', `not a VoucherV1: ${(e as Error).message}`, { details: { field: 'voucher' } });
  }
  if (!bytesEqual(sha256(voucher), r.voucherHash)) fail('voucher_hash');
  if (!bytesEqual(v.genesis, r.genesis) || !contractAddressEqual(v.bureau, r.bureau)) fail('domain');
  if (v.tabId !== r.tabId || v.lane !== r.lane || v.seq !== r.seq) fail('position');
  if (!verifySessionSignature(buyerKey, sig, voucher, STRICT)) {
    throw new ClientError('bad_receipt', 'the voucher sent with the receipt is not signed by this buyer key', { details: { field: 'voucher_sig' } });
  }
  if (r.charged > v.maxPrice) fail('charged');
  if (r.chargedCumulative !== v.ackedCumulative + r.charged) fail('charged_cumulative');
  return v;
}

/**
 * The issued_at of the voucher a snapshot receipt answers, or null when the seller sent no voucher
 * or one that is not the buyer's own: it must hash to the receipt's voucher_hash, sit at the same
 * tab, lane and seq, and carry the buyer's signature under the line's session key id `buyerKey`.
 */
export function snapshotVoucherTime(r: ReceiptV1, voucher: Uint8Array | undefined, sig: Uint8Array | undefined, buyerKey: ExternalKeyId): bigint | null {
  if (voucher === undefined || sig === undefined) return null;
  let v: VoucherV1;
  try {
    v = decodeVoucherV1(voucher);
  } catch {
    return null;
  }
  const ok =
    bytesEqual(sha256(voucher), r.voucherHash) &&
    v.tabId === r.tabId &&
    v.lane === r.lane &&
    v.seq === r.seq &&
    verifySessionSignature(buyerKey, sig, voucher, STRICT);
  return ok ? v.issuedAt : null;
}

/** Checks a CloseAckV1: exactly the ack the contract rebuilds from `close`, signed by the tab's seller key. */
export function verifyCloseAck(close: CloseVoucherV1, ack: Uint8Array, sig: Uint8Array, sellerKeys: readonly Uint8Array[]): void {
  if (!bytesEqual(ack, encodeCloseAckV1(closeAckFor(close)))) {
    throw new ClientError('bad_ack', 'the close ack is not the ack of this close');
  }
  if (!signedByAny(sig, ack, sellerKeys)) throw new ClientError('bad_ack', "the close ack is not signed by the tab's seller key");
}
