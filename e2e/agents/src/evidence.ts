/**
 * The run's evidence, in the verify kit's formats (docs/verify-kit.md): one `opentab-receipts/v1`
 * log per tab, rebuilt from what the buyers saw on the wire (each paid request's voucher from its
 * PAYMENT-SIGNATURE and the seller's receipt from its PAYMENT-RESPONSE), and an
 * `opentab-evidence/v1` bundle naming the run's transactions. `opentab verify receipts` and
 * `opentab verify demo` check exactly these files.
 */
import { encodeExternalKeyId, type ExternalKeyId, formatContractAddress, type ContractAddress, sha256, toHex } from '@opentab/codec';
import type { SentTransaction, WireRecord } from '@opentab/e2e-local';
import { EVIDENCE_FORMAT, type EvidenceBundle, RECEIPT_LOG_FORMAT, type ReceiptLog, type TxKind } from '@useopentab/cli/bundle';

interface PaymentSignature {
  readonly payload?: { readonly tabId?: unknown; readonly voucher?: unknown; readonly sig?: unknown };
}

interface PaymentResponse {
  readonly receipt?: unknown;
  readonly sig?: unknown;
}

function decode<T>(header: string): T {
  return JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as T;
}

const HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * One receipt log for tab `tabId`: every paid, receipted call on the wire, in wire order.
 * `buyerKey` is the line's session public key, or its whole key id: an EVM key (spec §1.2) must be
 * given as its key id, which the log then names as `buyerKeyId` beside the 33-byte public key.
 */
export function receiptLog(o: {
  readonly wire: readonly WireRecord[];
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly tabId: bigint;
  readonly buyerKey: Uint8Array | ExternalKeyId;
  readonly sellerKey: Uint8Array;
}): ReceiptLog {
  const buyer = o.buyerKey instanceof Uint8Array ? { buyerKey: toHex(o.buyerKey) } : { buyerKey: toHex(o.buyerKey.publicKey), buyerKeyId: toHex(encodeExternalKeyId(o.buyerKey)) };
  const calls: ReceiptLog['calls'] = [];
  for (const r of o.wire) {
    if (r.paymentSignature === null || r.paymentResponse === null) continue;
    const sig = decode<PaymentSignature>(r.paymentSignature);
    if (String(sig.payload?.tabId) !== o.tabId.toString()) continue;
    const res = decode<PaymentResponse>(r.paymentResponse);
    const { voucher, sig: voucherSig } = sig.payload ?? {};
    const { receipt, sig: receiptSig } = res;
    if (typeof voucher !== 'string' || typeof voucherSig !== 'string' || typeof receipt !== 'string' || typeof receiptSig !== 'string') continue;
    if (![voucher, voucherSig, receipt, receiptSig].every((h) => HEX.test(h))) continue;
    const url = new URL(r.url);
    calls.push({
      voucher,
      voucherSig,
      receipt,
      receiptSig,
      request: { method: r.method, pathAndQuery: `${url.pathname}${url.search}`, bodyHex: '' },
      responseSha256: toHex(sha256(r.body)),
    });
  }
  return {
    format: RECEIPT_LOG_FORMAT,
    genesis: toHex(o.genesis),
    bureau: formatContractAddress(o.bureau),
    tabId: o.tabId.toString(),
    ...buyer,
    sellerKey: toHex(o.sellerKey),
    calls,
  };
}

const KIND_OF: Readonly<Record<string, TxKind>> = {
  'tab_bureau.openTab': 'openTab',
  'tab_bureau.settleTab': 'settleTab',
  'tab_bureau.reportDefault': 'reportDefault',
  'tab_bureau.closeTab': 'closeTab',
};

/** The evidence bundle of a run: every successful transaction the fake node recorded, and the logs. */
export function evidenceBundle(o: {
  readonly runId: string;
  readonly label: string;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly generatedAt: string;
  readonly sent: readonly SentTransaction[];
  readonly tabs: readonly { readonly tabId: bigint; readonly openTx: string; readonly settlements: readonly string[] }[];
  readonly receipts: readonly ReceiptLog[];
}): EvidenceBundle {
  return {
    format: EVIDENCE_FORMAT,
    network: 'testnet',
    genesis: toHex(o.genesis),
    bureau: formatContractAddress(o.bureau),
    generatedAt: o.generatedAt,
    run: { id: o.runId, label: o.label, ci: false },
    transactions: o.sent
      .filter((t) => t.ok)
      .map((t) => ({ hash: t.hash, kind: (t.receiveName === null ? undefined : KIND_OF[t.receiveName]) ?? 'other', label: t.receiveName ?? 'transfer' })),
    lines: [],
    tabs: o.tabs.map((t) => ({ tabId: t.tabId.toString(), openTx: t.openTx, settlements: [...t.settlements] })),
    receipts: [...o.receipts],
  };
}
