/**
 * `opentab verify tx <hash>`: any OpenTab transaction, decoded from public chain data with the
 * codec, plus the checks of its kind. The kind is given (bundles) or inferred from the entrypoint:
 * registry calls must log their registry event, settleTab / openLine / openTab run the settlement,
 * line and tab verifiers, reportDefault re-proves the default from the buyer's own vouchers,
 * closeLine, raiseLimit, pruneExpired, clearFlag and resolveDefault are re-derived from their
 * parameters and the views around their block (ops.ts), and anchors (CCDVRA, CCDVAA, DRP-1) must
 * come from the anchor account.
 *
 * A bundle entry can also expect an on-chain rejection (`expect.rejectCode`: rejected by this kind's
 * entrypoint with that code, and for a `Flagged` openLine, an owner flagged at the block before),
 * whether a settlement stepped the line's cap (`expect.capStepped`), and a DRP-1 anchor's root
 * (`expect.drpRoot`).
 */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  bytesEqual,
  decodeCis8004Event,
  decodeCis8Event,
  decodeReportDefaultParams,
  ed25519Verify,
  encodeVoucherV1,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
  vouchersHash,
} from '@opentab/codec';
import { agentBadge } from '@opentab/registry';
import { VerificationAuditRecordV1, VerificationRequestV1 } from '@concordium/web-sdk';
import type { BundleTx, TxKind } from '../bundle.js';
import type { Report, ReportBuilder } from '../report.js';
import type { TxRecord } from './chain.js';
import { attempt, bureauCall, bureauEvents, ccd, lineOf, tabOf, type VerifyContext } from './common.js';
import { BUREAU_KINDS, drpAnchorRoot, REGISTRY_ENTRYPOINTS, registryCall, verifyDrpAnchor, verifyTxWith } from './expectRules.js';
import { verifyLine } from './line.js';
import { isOpsKind, verifyOps } from './ops.js';
import { nodePinnedBadge } from './pinnedBadge.js';
import { verifySettlement } from './settlement.js';
import { verifyTab } from './tab.js';

// The rules for a transaction's own expectations live in expectRules.ts (browser-safe, `opentab/browser`).
export { drpAnchorRoot } from './expectRules.js';

/**
 * The kind a transaction's calls or type imply: the first known registry or bureau entrypoint among
 * its calls (nested calls are listed in trace order, the outermost last), else its type.
 */
export function inferKind(tx: TxRecord): TxKind {
  for (const { receiveName } of tx.calls) {
    for (const [kind, name] of Object.entries(REGISTRY_ENTRYPOINTS)) if (name === receiveName) return kind as TxKind;
    const ep = receiveName.startsWith('tab_bureau.') ? receiveName.slice('tab_bureau.'.length) : '';
    if ((BUREAU_KINDS as readonly string[]).includes(ep)) return ep as TxKind;
  }
  if (tx.type === 'registerData' && tx.registeredData !== null) {
    if (drpAnchorRoot(tx.registeredData) !== null) return 'anchorDRP';
    try {
      VerificationRequestV1.decodeAnchor(tx.registeredData);
      return 'anchorVRA';
    } catch {
      try {
        VerificationAuditRecordV1.decodeAnchor(tx.registeredData);
        return 'anchorVAA';
      } catch {
        return 'other';
      }
    }
  }
  if (tx.type === 'transfer' || tx.type === 'transferWithMemo') return 'exactPayment';
  if (tx.type === 'deployModule' || tx.type === 'initContract') return tx.type;
  return 'other';
}

async function verifyDefault(ctx: VerifyContext, tx: TxRecord, rb: ReportBuilder): Promise<void> {
  const call = bureauCall(ctx, tx, 'reportDefault');
  const params = call === undefined ? null : attempt(rb, 'reportDefault parameter decodes', () => decodeReportDefaultParams(call.parameter));
  if (params === null) return;
  const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx));
  const reported = events?.find((e) => e.type === 'DefaultReported' && e.tabId === params.tabId);
  rb.check(
    'DefaultReported.evidence_hash = H(the reported vouchers)',
    reported?.type === 'DefaultReported' && bytesEqual(reported.evidenceHash, vouchersHash(params.vouchers)),
  );
  const tab = await tabOf(ctx, params.tabId, tx.blockHash);
  const line = tab === null ? null : await lineOf(ctx, tab.lineId, tx.blockHash);
  if (!rb.check('the tab and its line exist', tab !== null && line !== null) || tab === null || line === null) return;
  const start = tab.openedAt + BigInt(params.cycle) * tab.cycleMs;
  const end = start + tab.cycleMs;
  let proven = 0n;
  params.vouchers.forEach(({ voucher, sig }, i) => {
    rb.check(
      `voucher ${i + 1} (lane ${voucher.lane}, seq ${voucher.seq}) signed by the line’s session key`,
      voucher.tabId === params.tabId && bytesEqual(voucher.genesis, ctx.genesis) && ed25519Verify(sig, encodeVoucherV1(voucher), line.sessionKey.publicKey),
    );
    rb.check(`voucher ${i + 1} belongs to the reported cycle`, voucher.issuedAt >= start && voucher.issuedAt < end);
    proven += voucher.ackedCumulative;
  });
  rb.fact('tab', params.tabId);
  rb.fact('cycle', params.cycle);
  rb.fact('proven by the buyer’s own vouchers', ccd(proven));
  rb.fact('tab status after', tab.status);
}

async function verifyKind(ctx: VerifyContext, tx: TxRecord, kind: TxKind, rb: ReportBuilder): Promise<void> {
  const registryName = REGISTRY_ENTRYPOINTS[kind];
  if (registryName !== undefined) {
    const isCis8 = kind === 'registerExternalKey';
    const contract = isCis8 ? TESTNET_CIS8 : TESTNET_CIS8004;
    const call = registryCall(tx, kind);
    if (!rb.check(`calls ${registryName} on <${contract.index},${contract.subindex}>`, call !== undefined) || call === undefined) return;
    if (isCis8) {
      const ev = call.events.map((e) => attempt(rb, 'CIS-8 event decodes', () => decodeCis8Event(e))).find((e) => e?.type === 'ExternalKeyRegistered');
      rb.check('logged ExternalKeyRegistered for the sender', ev?.type === 'ExternalKeyRegistered' && accountAddressToBase58(ev.owner) === tx.sender);
      if (ev?.type === 'ExternalKeyRegistered') rb.fact('key', `${ev.externalKey.namespace} ${toHex(ev.externalKey.publicKey)}`);
      return;
    }
    const events = call.events.map((e) => {
      try {
        return decodeCis8004Event(e);
      } catch {
        return null;
      }
    });
    if (kind === 'registerAgent') {
      const ev = events.find((e) => e?.type === 'Registered');
      if (rb.check('logged Registered to the sender', ev?.type === 'Registered' && accountAddressToBase58(ev.ownerAccount) === tx.sender) && ev?.type === 'Registered') {
        rb.fact('token', ev.tokenId);
        rb.fact('badge', agentBadge(ev.tokenId));
      }
    } else if (kind === 'setAgentWallet') {
      const ev = events.find((e) => e?.type === 'AgentWalletSet');
      rb.check('logged AgentWalletSet', ev?.type === 'AgentWalletSet' && ev.newWallet !== null);
      if (ev?.type === 'AgentWalletSet' && ev.newWallet !== null) {
        rb.check('agent wallet differs from the owner (sender)', !bytesEqual(ev.newWallet, accountAddressFromBase58(tx.sender)));
        rb.fact('agent wallet', accountAddressToBase58(ev.newWallet));
      }
    } else {
      const ev = events.find((e) => e?.type === 'URIUpdated');
      rb.check('logged URIUpdated', ev?.type === 'URIUpdated');
      if (ev?.type === 'URIUpdated') rb.fact('agent_uri', ev.agentUri);
    }
    return;
  }
  if (isOpsKind(kind)) {
    await verifyOps(ctx, tx, kind, rb);
    return;
  }
  if ((BUREAU_KINDS as readonly string[]).includes(kind)) {
    if (!rb.check(`calls tab_bureau.${kind} on this bureau`, bureauCall(ctx, tx, kind) !== undefined)) return;
    const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx)) ?? [];
    if (kind === 'settleTab') rb.child(await verifySettlement(ctx, tx.hash));
    if (kind === 'openLine') {
      const opened = events.find((e) => e.type === 'LineOpened');
      if (rb.check('logged LineOpened', opened?.type === 'LineOpened') && opened?.type === 'LineOpened') rb.child(await verifyLine(ctx, opened.lineId, tx.hash));
    }
    if (kind === 'openTab') {
      const opened = events.find((e) => e.type === 'TabOpened');
      if (rb.check('logged TabOpened', opened?.type === 'TabOpened') && opened?.type === 'TabOpened') rb.child(await verifyTab(ctx, opened.tabId, tx.hash));
    }
    if (kind === 'registerSeller') rb.check('logged SellerRegistered', events.some((e) => e.type === 'SellerRegistered'));
    if (kind === 'reportDefault') await verifyDefault(ctx, tx, rb);
    return;
  }
  if (kind === 'anchorVRA' || kind === 'anchorVAA') {
    const data = tx.registeredData;
    rb.check('is a RegisterData', tx.type === 'registerData' && data !== null, tx.type);
    rb.check('sent by the verifier’s anchor account', tx.sender === ctx.anchorAccount, tx.sender);
    if (data !== null) {
      const decoded = attempt(rb, `${kind === 'anchorVRA' ? 'CCDVRA' : 'CCDVAA'} payload decodes`, () =>
        kind === 'anchorVRA' ? VerificationRequestV1.decodeAnchor(data) : VerificationAuditRecordV1.decodeAnchor(data),
      );
      if (decoded !== null) rb.fact('anchor hash', toHex(decoded.hash));
    }
    return;
  }
  if (kind === 'anchorDRP') {
    verifyDrpAnchor(ctx, tx, rb);
    return;
  }
  if (kind === 'exactPayment') {
    rb.check('is a CCD transfer', tx.accountTransfer !== null, tx.type);
    if (tx.accountTransfer !== null) rb.fact('paid', `${ccd(tx.accountTransfer.amount)} → ${tx.accountTransfer.to}`);
    return;
  }
  if (kind === 'deployModule' || kind === 'initContract') rb.check(`is a ${kind}`, tx.type === kind, tx.type);
}

/**
 * Verifies one transaction; `entry` (from a bundle) fixes the expected kind and values. A pinned
 * badge (`expect.badgeValid`) is recomputed from the node and the card's host unless the context
 * brings its own check.
 */
export async function verifyTx(ctx: VerifyContext, hash: string, entry?: Pick<BundleTx, 'kind' | 'expect' | 'label'>): Promise<Report> {
  const withBadges = ctx.badges === undefined && entry?.expect?.badgeValid !== undefined ? { ...ctx, badges: nodePinnedBadge(ctx.chain) } : ctx;
  return verifyTxWith(withBadges, hash, entry, verifyKind, inferKind);
}
