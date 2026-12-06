/**
 * The verify page's checks of a live run, in this browser:
 *
 * - each receipt with @opentab/codec, as the page checks a recorded run's receipts
 *   (lib/bundle.ts `verifySignature`): the bytes decode as ReceiptV1 naming testnet and the bureau
 *   docs/deployments/testnet.json records, and the seller's ed25519 signature verifies over them
 *   under the seller key the indexer decodes from the tab (`tabOf`, pinned at openTab). Then the
 *   fields Scout reported must be the receipt's own: its tab, lane, seq, charge, lane total and
 *   voucher hash, and the receipt hash must be the sha256 of the bytes;
 * - the "0 chain transactions" claim from the next nonce of the line's buyer wallet (the account
 *   that sends the tab's openTab and settleTab), read from the node before and after the run.
 */
import { bytesEqual, fromHex, MESSAGE_CODECS, type ReceiptV1, sha256, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import type { LiveCall } from '../api/liveRun.js';
import type { TabRecord } from '../api/indexer.js';
import { verifySignature } from './bundle.js';
import { DEPLOYED_BUREAU } from './moduleRefs.js';

export type ReceiptStatus = 'valid' | 'invalid' | 'malformed' | 'wrong_domain' | 'mismatch';

export interface ReceiptCheck {
  readonly status: ReceiptStatus;
  /** Plain-language result. */
  readonly reason: string;
}

type ReceiptedCall = Extract<LiveCall, { readonly ok: true }>;

/** Checks one live call's receipt against tab `tabId` and its seller key (hex, from the indexer). */
export function checkLiveReceipt(call: ReceiptedCall, expected: { readonly tabId: string; readonly sellerKey: string }): ReceiptCheck {
  const sig = verifySignature(
    { label: `call ${call.n}: receipt`, kind: 'ReceiptV1', message: call.receipt, signature: call.sellerSig, publicKey: expected.sellerKey, keyId: null },
    { genesis: TESTNET_GENESIS_HEX, bureau: { index: DEPLOYED_BUREAU.index.toString(), subindex: DEPLOYED_BUREAU.subindex.toString() } },
  );
  if (sig.status !== 'valid') {
    const reason = sig.status === 'invalid' ? 'The seller’s signature does not verify under the tab’s seller key.' : sig.reason;
    return { status: sig.status, reason };
  }
  const bytes = fromHex(call.receipt);
  const r = MESSAGE_CODECS.ReceiptV1.decode(bytes) as ReceiptV1;
  const problems: string[] = [];
  if (r.tabId.toString() !== expected.tabId) problems.push(`it is for tab ${r.tabId}, not ${expected.tabId}`);
  if (r.tabId.toString() !== call.tabId || r.lane !== call.lane || r.seq.toString() !== call.seq) problems.push('its tab, lane or seq is not the one Scout reported');
  if (r.charged.toString() !== call.chargedMicroCcd || r.chargedCumulative.toString() !== call.chargedCumulativeMicroCcd) problems.push('its charge is not the one Scout reported');
  if (!bytesEqual(r.voucherHash, fromHex(call.voucherHash, 32))) problems.push('it answers another voucher than the one Scout reported');
  if (toHex(sha256(bytes)) !== call.receiptHash) problems.push('the receipt hash is not the sha256 of its bytes');
  if (problems.length > 0) return { status: 'mismatch', reason: `The signature verifies, but ${problems.join('; ')}.` };
  return { status: 'valid', reason: 'The seller’s signature verifies over these exact bytes, under the tab’s seller key.' };
}

/** The tab's most recent settleTab (its last `TabSettled` event), or null before its first. */
export function latestSettlement(tab: TabRecord): { readonly txHash: string; readonly at: string } | null {
  let best: TabRecord['events'][number] | null = null;
  for (const e of tab.events) {
    if (e.kind !== 'TabSettled') continue;
    if (best === null || BigInt(e.blockHeight) >= BigInt(best.blockHeight)) best = e;
  }
  return best === null ? null : { txHash: best.txHash, at: best.at };
}

/**
 * What the wallet's nonce shows: `unchanged` (the run's calls sent no transaction from it),
 * `moved` (something sent one meanwhile: a settlement, an anchor) or `unknown` (a read failed).
 */
export function nonceVerdict(before: bigint | null, after: bigint | null): 'unchanged' | 'moved' | 'unknown' {
  if (before === null || after === null) return 'unknown';
  return before === after ? 'unchanged' : 'moved';
}
