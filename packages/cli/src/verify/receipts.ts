/**
 * `opentab verify receipts <file>`: every voucher and receipt of a tab, checked offline from the
 * signed bytes, then (optionally) against the tab on chain.
 *
 * Per call: both messages decode, name the log's network, bureau and tab; the voucher is signed by
 * the buyer key (in its scheme, spec §2.0) and the receipt by the seller key; the receipt answers that voucher (`voucher_hash`
 * = its commitment id, same lane and seq), charges at most `max_price` and states
 * `charged_cumulative = acked_cumulative + charged`; the request and response hashes match the raw
 * data when the log carries it.
 *
 * Per lane: seqs run 1, 2, 3, … with no gap or repeat; each voucher acks the previous receipt's
 * cumulative (0 first) and chains its hash (`prev_receipt_hash`, zero first).
 *
 * On chain (unless offline): the buyer key is the line's pinned session key, the seller key is the
 * tab's seller key, and every lane's settled record is covered by the receipts.
 */
import { bytesEqual, contractAddressEqual, type ExternalKeyId, externalKeyIdEqual, fromHex, parseContractAddress } from '@opentab/codec';
import type { ReceiptLog } from '../bundle.js';
import { type Report, ReportBuilder } from '../report.js';
import { ccd, lineOf, tabOf, type VerifyContext } from './common.js';
import { checkReceiptLog, receiptLogBuyerKeyId } from './receiptRules.js';

/** At most this many failing calls are listed one by one; the rest are counted. */
const MAX_LISTED = 20;

export async function verifyReceipts(log: ReceiptLog, ctx: VerifyContext | null, genesis: Uint8Array): Promise<Report> {
  const tabId = BigInt(log.tabId);
  const rb = new ReportBuilder(`receipts of tab ${tabId} (${log.calls.length} calls)`);
  const bureau = parseContractAddress(log.bureau);
  rb.check('log names this network', bytesEqual(fromHex(log.genesis, 32), genesis));
  if (ctx !== null) rb.check('log names this bureau', contractAddressEqual(bureau, ctx.bureau));
  let buyerKey: ExternalKeyId | null = null;
  try {
    buyerKey = receiptLogBuyerKeyId(log);
  } catch {
    // A log the schema did not parse: the voucher checks fail, and so does the key check below.
  }
  const sellerKey = fromHex(log.sellerKey, 32);
  const { failures, decoded, lanes, total } = checkReceiptLog(log, genesis);
  rb.check('every voucher and receipt verifies', failures.length === 0, failures.length === 0 ? `${decoded.length} calls on ${lanes.size} lanes` : `${failures.length} problems`);
  for (const f of failures.slice(0, MAX_LISTED)) rb.check('call', false, f);
  if (failures.length > MAX_LISTED) rb.check('more problems', false, `${failures.length - MAX_LISTED} more not listed`);
  rb.fact('lanes', lanes.size);
  rb.fact('receipted total', ccd(total));
  // Offline, the signatures only show that the log's own keys signed it, whoever chose them.
  rb.fact('keys', ctx === null ? 'taken from the log, not matched to the line and tab on chain (offline)' : 'checked against the line and tab on chain (see the key checks)');

  if (ctx !== null) {
    const tab = await tabOf(ctx, tabId);
    if (rb.check('the tab exists on chain', tab !== null) && tab !== null) {
      const line = await lineOf(ctx, tab.lineId);
      // A log that names the whole key id must name the pinned one; an ed25519 log names its public key.
      const pinned =
        line !== null && buyerKey !== null && (log.buyerKeyId === undefined ? bytesEqual(line.sessionKey.publicKey, buyerKey.publicKey) : externalKeyIdEqual(line.sessionKey, buyerKey));
      rb.check('buyer key is the line’s pinned session key', pinned);
      rb.check('seller key is the tab’s seller key', bytesEqual(tab.sellerKey, sellerKey));
      const uncovered = tab.lanes.flatMap((rec, lane) => {
        const last = lanes.get(lane)?.at(-1)?.receipt;
        return rec.seq === 0n || (last !== undefined && last.seq >= rec.seq && last.chargedCumulative >= rec.chargedCumulative) ? [] : [lane];
      });
      rb.check('every settled lane is covered by the receipts', uncovered.length === 0, uncovered.length === 0 ? `settled ${ccd(tab.settledTotal)}` : `lanes ${uncovered.join(', ')}`);
    }
  }
  return rb.build();
}
