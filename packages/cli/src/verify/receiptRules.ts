/**
 * The offline rules of a receipt log (`opentab-receipts/v1`, docs/verify-kit.md), from the signed
 * bytes alone. `opentab verify receipts` and the web app's /verify page both apply them, so the page
 * cannot pass a log the CLI fails. Browser-safe: it needs only @opentab/codec.
 *
 * Per call: both messages decode, name the log's network, bureau and tab; (optionally) the voucher
 * is signed by the log's buyer key, in that key's scheme (spec §2.0: ed25519, or EIP-191 secp256k1
 * for an EVM key named by `buyerKeyId`), and the receipt by its ed25519 seller key; the receipt answers that
 * voucher (`voucher_hash` = its commitment id, same lane and seq), charges at most `max_price` and
 * states `charged_cumulative = acked_cumulative + charged`; the request and response hashes match
 * the raw data when the log carries it.
 *
 * Per lane: seqs run 1, 2, 3, … with no gap or repeat; each voucher acks the previous receipt's
 * cumulative (0 first) and chains its hash (`prev_receipt_hash`, zero first).
 */
import {
  bytesEqual,
  commitmentId,
  contractAddressEqual,
  decodeExternalKeyId,
  decodeReceiptV1,
  decodeVoucherV1,
  ed25519KeyId,
  ed25519Verify,
  type ExternalKeyId,
  fromHex,
  parseContractAddress,
  type ReceiptV1,
  receiptHash,
  requestHash,
  toHex,
  verifySessionSignature,
  type VoucherV1,
} from '@opentab/codec';
import type { ReceiptLog } from '../bundle.js';

export interface DecodedCall {
  /** 0-based position in the log. */
  readonly index: number;
  readonly voucher: VoucherV1;
  readonly receipt: ReceiptV1;
}

export interface ReceiptRules {
  /** One entry per problem, `call <n>: <why>` (1-based). Empty when the log follows every rule. */
  readonly failures: readonly string[];
  /** Calls whose voucher and receipt decode. */
  readonly decoded: readonly DecodedCall[];
  /** Decoded calls per lane, in seq order. */
  readonly lanes: ReadonlyMap<number, readonly DecodedCall[]>;
  /** Sum over lanes of the last receipt's `charged_cumulative`. */
  readonly total: bigint;
}

export interface ReceiptRuleOptions {
  /** Verify each voucher and receipt signature with the log's keys. Default true. */
  readonly signatures?: boolean;
}

/**
 * The buyer session key id of a log: `buyerKeyId` when it names one (an EVM key always does), else
 * the `ccdtab:session-v1` ed25519 key `buyerKey`.
 */
export function receiptLogBuyerKeyId(log: Pick<ReceiptLog, 'buyerKey' | 'buyerKeyId'>): ExternalKeyId {
  return log.buyerKeyId === undefined ? ed25519KeyId(fromHex(log.buyerKey, 32)) : decodeExternalKeyId(fromHex(log.buyerKeyId));
}

/** Applies every offline rule to `log` for the network `genesis`. Never throws for log content. */
export function checkReceiptLog(log: ReceiptLog, genesis: Uint8Array, opts: ReceiptRuleOptions = {}): ReceiptRules {
  const signatures = opts.signatures ?? true;
  const tabId = BigInt(log.tabId);
  const bureau = parseContractAddress(log.bureau);
  let buyerKey: ExternalKeyId | null;
  try {
    buyerKey = receiptLogBuyerKeyId(log);
  } catch {
    // A log the schema did not parse: its vouchers verify under no key.
    buyerKey = null;
  }
  const sellerKey = fromHex(log.sellerKey, 32);
  const decoded: DecodedCall[] = [];
  const failures: string[] = [];
  const fail = (i: number, why: string): void => {
    failures.push(`call ${i + 1}: ${why}`);
  };

  log.calls.forEach((call, i) => {
    let voucher: VoucherV1;
    let receipt: ReceiptV1;
    try {
      voucher = decodeVoucherV1(fromHex(call.voucher));
      receipt = decodeReceiptV1(fromHex(call.receipt));
    } catch (err) {
      fail(i, `does not decode (${(err as Error).message})`);
      return;
    }
    for (const [what, m] of [['voucher', voucher], ['receipt', receipt]] as const) {
      if (!bytesEqual(m.genesis, genesis) || !contractAddressEqual(m.bureau, bureau) || m.tabId !== tabId) fail(i, `${what} names another network, bureau or tab`);
    }
    if (signatures) {
      if (buyerKey === null || !verifySessionSignature(buyerKey, fromHex(call.voucherSig, 64), fromHex(call.voucher))) fail(i, 'voucher signature does not verify with the buyer key');
      if (!ed25519Verify(fromHex(call.receiptSig, 64), fromHex(call.receipt), sellerKey)) fail(i, 'receipt signature does not verify with the seller key');
    }
    if (!bytesEqual(receipt.voucherHash, commitmentId(voucher)) || receipt.lane !== voucher.lane || receipt.seq !== voucher.seq) fail(i, 'receipt does not answer this voucher');
    if (receipt.charged > voucher.maxPrice) fail(i, `charged ${receipt.charged} over max_price ${voucher.maxPrice}`);
    if (receipt.chargedCumulative !== voucher.ackedCumulative + receipt.charged) fail(i, 'charged_cumulative ≠ acked_cumulative + charged');
    if (call.request !== undefined && !bytesEqual(requestHash(call.request.method, call.request.pathAndQuery, fromHex(call.request.bodyHex)), voucher.requestHash)) {
      fail(i, 'request_hash does not match the request');
    }
    if (call.responseSha256 !== undefined && toHex(receipt.responseHash) !== call.responseSha256) fail(i, 'response_hash does not match the response');
    decoded.push({ index: i, voucher, receipt });
  });

  const lanes = new Map<number, DecodedCall[]>();
  for (const d of decoded) lanes.set(d.voucher.lane, [...(lanes.get(d.voucher.lane) ?? []), d]);
  let total = 0n;
  for (const [lane, list] of [...lanes].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => (a.voucher.seq < b.voucher.seq ? -1 : a.voucher.seq > b.voucher.seq ? 1 : 0));
    let prev: ReceiptV1 | null = null;
    for (const d of list) {
      const wantSeq = prev === null ? 1n : prev.seq + 1n;
      if (d.voucher.seq !== wantSeq) fail(d.index, `lane ${lane} seq ${d.voucher.seq}, expected ${wantSeq}`);
      const wantAck = prev === null ? 0n : prev.chargedCumulative;
      if (d.voucher.ackedCumulative !== wantAck) fail(d.index, `lane ${lane} acked ${d.voucher.ackedCumulative}, expected ${wantAck}`);
      const wantPrev = prev === null ? new Uint8Array(32) : receiptHash(prev);
      if (!bytesEqual(d.voucher.prevReceiptHash, wantPrev)) fail(d.index, `lane ${lane} prev_receipt_hash does not chain`);
      prev = d.receipt;
    }
    total += prev?.chargedCumulative ?? 0n;
  }
  return { failures, decoded, lanes, total };
}
