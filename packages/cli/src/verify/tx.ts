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
  accountAddressToBase58,
  bytesEqual,
  contractAddressEqual,
  decodeCis8004Event,
  decodeCis8Event,
  decodeReportDefaultParams,
  decodeSellerOfResult,
  ed25519Verify,
  encodeReportV1,
  encodeSellerOfParams,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
  VoucherV1Codec,
  vouchersHash,
} from '@opentab/codec';
import { agentBadge, isAccountAlias } from '@opentab/registry';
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

/** A time in ms as ISO 8601, or the bare number past what a Date holds (a huge cycle number). */
const iso = (ms: bigint): string => (ms >= -8_640_000_000_000_000n && ms <= 8_640_000_000_000_000n ? new Date(Number(ms)).toISOString() : `${ms} ms`);

/**
 * A reportDefault, re-derived with the contract's rules (contract.rs `report_default`, rules.rs
 * `proven_total`) from the tab as it was before the block:
 *
 * - the tab was not Closed, and the block came no earlier than the cycle's report window opens
 *   (the end of the cycle, plus the tab's grace and settle window);
 * - the seller's owner or wallet sent it, or the seller signed the report (ReportV1 over the
 *   vouchers' hash, issued at the end of the cycle) with the key the contract checks: its current
 *   pinned key while the seller record still belongs to the tab's seller owner, else the tab's
 *   snapshot key;
 * - each voucher names this network, bureau and tab, is signed by the line's session key (in that
 *   key's scheme, spec §2.0: ed25519, or EIP-191 secp256k1 for an EVM key), and was
 *   issued between the tab's opening and the end of the reported cycle, both included (a voucher
 *   counts for every cycle from the opening on, so a later cycle's report may carry an earlier
 *   cycle's lane heads);
 * - the vouchers are on increasing lanes below the tab's lane count;
 * - proven = Σ over the tab's lanes of max(recorded charged_cumulative, the voucher's
 *   acked_cumulative), capped at settled total + limit, and it exceeds both the settled total and
 *   what earlier reports proved;
 * - after the block the tab is Defaulted and its reported total is that amount.
 */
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
  const [before, after] = await Promise.all([tabOf(ctx, params.tabId, tx.parentBlock), tabOf(ctx, params.tabId, tx.blockHash)]);
  const line = before === null ? null : await lineOf(ctx, before.lineId, tx.parentBlock);
  if (!rb.check('the tab and its line exist before and after', before !== null && after !== null && line !== null) || before === null || after === null || line === null) return;
  rb.check('the tab was not Closed before the block', before.status !== 'Closed', before.status);
  const end = before.openedAt + (BigInt(params.cycle) + 1n) * before.cycleMs;
  const opensAt = end + before.graceMs + before.settleWindowMs;
  rb.check(`the report window of cycle ${params.cycle} had opened by the block`, tx.blockTime >= opensAt, `block ${iso(tx.blockTime)}; opened ${iso(opensAt)}`);
  const perLane = before.lanes.map((l) => l.chargedCumulative);
  let previousLane = -1;
  let lanesInOrder = true;
  params.vouchers.forEach(({ voucher, sig }, i) => {
    const which = `voucher ${i + 1} (lane ${voucher.lane}, seq ${voucher.seq})`;
    rb.check(`${which} names this network, bureau and tab`, voucher.tabId === params.tabId && bytesEqual(voucher.genesis, ctx.genesis) && contractAddressEqual(voucher.bureau, ctx.bureau));
    // In the scheme of the line's pinned key (spec §2.0): ed25519, or EIP-191 secp256k1 for an eip155 key.
    rb.check(`${which} signed by the line’s session key`, VoucherV1Codec.verifySession(voucher, sig, line.sessionKey));
    rb.check(
      `${which} issued between the tab’s opening and the end of cycle ${params.cycle}`,
      voucher.issuedAt >= before.openedAt && voucher.issuedAt <= end,
      `issued ${iso(voucher.issuedAt)}; window ${iso(before.openedAt)} to ${iso(end)}`,
    );
    if (voucher.lane <= previousLane || voucher.lane >= before.maxLanes || voucher.lane >= perLane.length) lanesInOrder = false;
    else perLane[voucher.lane] = voucher.ackedCumulative > perLane[voucher.lane]! ? voucher.ackedCumulative : perLane[voucher.lane]!;
    previousLane = voucher.lane;
  });
  rb.check('vouchers are on increasing lanes below the tab’s lane count', lanesInOrder, params.vouchers.map((v) => v.voucher.lane).join(', ') || 'no voucher');
  const total = perLane.reduce((a, b) => a + b, 0n);
  const cap = before.settledTotal + before.limit;
  const proven = total < cap ? total : cap;
  rb.check(
    'proves more than the settled total and than earlier reports, before the block',
    proven > before.settledTotal && proven > before.reportedTotal,
    `proven ${ccd(proven)}${total > cap ? ' (capped at settled total + limit)' : ''}; settled ${ccd(before.settledTotal)}, reported before ${ccd(before.reportedTotal)}`,
  );
  rb.check('the tab is Defaulted after the block, its reported total = proven', after.status === 'Defaulted' && after.reportedTotal === proven, `${after.status}, reported total ${ccd(after.reportedTotal)}`);
  const sender = tx.sender === accountAddressToBase58(before.sellerOwner) ? 'the seller owner' : tx.sender === accountAddressToBase58(before.sellerWallet) ? 'the seller wallet' : null;
  if (sender === null) {
    // Anyone else needs the seller's signed report, checked as the contract does.
    const seller = decodeSellerOfResult(await ctx.chain.bureauView('sellerOf', encodeSellerOfParams(before.sellerToken), tx.parentBlock));
    const sellerKey = seller !== null && bytesEqual(seller.owner, before.sellerOwner) ? seller.sessionKey.publicKey : before.sellerKey;
    const signed = encodeReportV1({ genesis: ctx.genesis, bureau: ctx.bureau, tabId: params.tabId, cycle: params.cycle, vouchersHash: vouchersHash(params.vouchers), issuedAt: end });
    rb.check(
      'sent by the seller side, or carries the seller’s signed report',
      params.reportSig !== null && ed25519Verify(params.reportSig, signed, sellerKey),
      params.reportSig === null ? `sent by ${tx.sender}, with no report signature` : `sent by ${tx.sender}`,
    );
  }
  rb.fact('tab', params.tabId);
  rb.fact('cycle', params.cycle);
  rb.fact('reported by', sender ?? `another account, ${tx.sender} (on the seller’s signed report)`);
  rb.fact('proven by the buyer’s own vouchers', ccd(proven));
  rb.fact('tab status before', before.status);
  rb.fact('tab status after', after.status);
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
        // Aliases share an account's first 29 bytes: an alias of the owner is the owner's account,
        // as `verify agents` counts it.
        const wallet = accountAddressToBase58(ev.newWallet);
        const same = wallet === tx.sender ? 'it is the owner' : isAccountAlias(wallet, tx.sender) ? 'it is an alias of the owner' : null;
        rb.check('agent wallet differs from the owner (sender)', same === null, same ?? `wallet ${wallet}, owner ${tx.sender}`);
        rb.fact('agent wallet', wallet);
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
  if (kind === 'other') rb.fact('kind checks', 'none: an "other" transaction is only checked to be finalized and successful, so what its label says is a claim');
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
