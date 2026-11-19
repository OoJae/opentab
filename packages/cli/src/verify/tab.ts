/**
 * `opentab verify tab <id>`: a tab is re-derived from its openTab transaction, then each of its
 * settlements is verified (`verify settlement`).
 *
 * - the transaction is a finalized, successful `tab_bureau.openTab` that logged `TabOpened` for
 *   this tab, its line and its seller;
 * - the TabAgreementV1 names this network and bureau, its hash is the tab's `agreement_hash`, and
 *   it is signed by the line's pinned session key and by the seller's key the tab snapshotted;
 * - the stored tab (tabOf) has the agreed seller wallet, limit, cycle, grace and lanes.
 */
import {
  accountAddressToBase58,
  agreementHash,
  bytesEqual,
  contractAddressEqual,
  decodeOpenTabParams,
  ed25519Verify,
  encodeTabAgreementV1,
  toHex,
} from '@opentab/codec';
import { type Report, ReportBuilder } from '../report.js';
import { attempt, bureauCall, bureauEvents, ccd, finalizedTx, lineOf, tabOf, type VerifyContext } from './common.js';
import { verifySettlement } from './settlement.js';

export async function verifyTab(ctx: VerifyContext, tabId: bigint, openTx: string, settlements: readonly string[] = []): Promise<Report> {
  const rb = new ReportBuilder(`tab ${tabId}`);
  const tx = await finalizedTx(ctx, openTx, rb, 'openTab');
  if (tx !== null) {
    const call = bureauCall(ctx, tx, 'openTab');
    const params = call === undefined ? null : attempt(rb, 'openTab parameter decodes', () => decodeOpenTabParams(call.parameter));
    rb.check('calls tab_bureau.openTab on this bureau', call !== undefined);
    if (params !== null) {
      const a = params.agreement;
      const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx));
      const opened = events?.find((e) => e.type === 'TabOpened');
      rb.check(
        'logged TabOpened for this tab, line and seller',
        opened?.type === 'TabOpened' && opened.tabId === tabId && opened.lineId === a.lineId && opened.sellerToken === a.sellerToken,
      );
      rb.check('agreement names this network and bureau', bytesEqual(a.genesis, ctx.genesis) && contractAddressEqual(a.bureau, ctx.bureau));
      const [tab, line] = await Promise.all([tabOf(ctx, tabId, tx.blockHash), lineOf(ctx, a.lineId, tx.blockHash)]);
      const signed = encodeTabAgreementV1(a);
      if (rb.check('the tab and its line exist', tab !== null && line !== null) && tab !== null && line !== null) {
        rb.check('agreement hash = the tab’s agreement_hash', bytesEqual(agreementHash(a), tab.agreementHash));
        rb.check('buyer signed with the line’s pinned session key', ed25519Verify(params.buyerSig, signed, line.sessionKey.publicKey));
        rb.check('seller signed with the key the tab snapshotted', ed25519Verify(params.sellerSig, signed, tab.sellerKey));
        rb.check(
          'stored tab matches the agreement',
          tab.lineId === a.lineId &&
            tab.sellerToken === a.sellerToken &&
            bytesEqual(tab.sellerWallet, a.sellerWallet) &&
            tab.limit === a.limit &&
            tab.cycleMs === a.cycleMs &&
            tab.graceMs === a.graceMs &&
            tab.maxLanes === a.maxLanes,
        );
        rb.fact('line', a.lineId);
        rb.fact('seller token', a.sellerToken);
        rb.fact('seller wallet (snapshot)', accountAddressToBase58(a.sellerWallet));
        rb.fact('limit', ccd(a.limit));
        rb.fact('cycle', `${a.cycleMs} ms, grace ${a.graceMs} ms, ${a.maxLanes} lanes`);
        rb.fact('agreement hash', toHex(tab.agreementHash));
      }
    }
  }
  const now = await tabOf(ctx, tabId);
  if (now !== null) {
    rb.fact('status now', now.status);
    rb.fact('settled total now', ccd(now.settledTotal));
  }
  for (const s of settlements) {
    const report = await verifySettlement(ctx, s);
    rb.check(`settlement ${s.slice(0, 12)}… is for this tab`, report.facts.tab === tabId.toString());
    rb.child(report);
  }
  return rb.build();
}
