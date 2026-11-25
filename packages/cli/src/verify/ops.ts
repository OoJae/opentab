/**
 * The verify kit's checks of the bureau's housekeeping and review calls, each re-derived from the
 * call's parameter and the views at the block before and at the transaction's block (spec §3.8):
 *
 * - `closeLine`: sent by the line's owner, `LineClosed` for the line, the line Closed after, and the
 *   owner's standing key released by `line_limit - open_total` (of the line after its due tabs
 *   closed);
 * - `raiseLimit`: the LimitV1 names this network, bureau and tab, had not expired, is signed by the
 *   key the seller record pinned (a record still owned by the tab's seller owner), the tab's limit
 *   rose from below `new_limit` to exactly `new_limit`, the line's `open_total` by the same amount,
 *   and the bureau logged nothing (raiseLimit emits no event);
 * - `pruneExpired`: every key's record after the block is what the rule makes of it before (deleted,
 *   default fields zeroed, or unchanged), and the bureau logged nothing;
 * - `clearFlag`, `resolveDefault`: sent by the bureau's admin, `FlagCleared` with the parameter's
 *   evidence hash (after `DefaultCured` for the tab, for resolveDefault), the key no longer flagged
 *   (clearFlag) or the tab Defaulted before and Active after (resolveDefault).
 *
 * The views at a block include every transaction of that block, so another transaction of the same
 * block that touched the same records would show up here; the bureau's history has none so far.
 *
 * Browser-safe: @opentab/codec and the verify kit's chain port only.
 */
import {
  accountAddressToBase58,
  bytesEqual,
  contractAddressEqual,
  decodeClearFlagParams,
  decodeIdParams,
  decodePruneExpiredParams,
  decodeRaiseLimitParams,
  decodeResolveDefaultParams,
  decodeSellerOfResult,
  ed25519Verify,
  encodeLimitV1,
  encodeSellerOfParams,
  isFlagged,
  type SellerView,
  type Standing,
  type StandingKey,
  toHex,
} from '@opentab/codec';
import type { ReportBuilder } from '../report.js';
import type { TxRecord } from './chain.js';
import { attempt, bureauCall, bureauConfig, bureauEvents, ccd, lineOf, standingOf, tabOf, type VerifyContext } from './common.js';

/** The bureau kinds this module checks. */
export const OPS_KINDS = ['closeLine', 'raiseLimit', 'pruneExpired', 'clearFlag', 'resolveDefault'] as const;
export type OpsKind = (typeof OPS_KINDS)[number];

export function isOpsKind(kind: string): kind is OpsKind {
  return (OPS_KINDS as readonly string[]).includes(kind);
}

async function sellerOf(ctx: VerifyContext, token: bigint, blockHash: string): Promise<SellerView | null> {
  return decodeSellerOfResult(await ctx.chain.bureauView('sellerOf', encodeSellerOfParams(token), blockHash));
}

const keyText = (k: StandingKey): string => (k.kind === 'account' ? accountAddressToBase58(k.account) : toHex(k.subjectKey));
const iso = (ms: bigint): string => new Date(Number(ms)).toISOString();

const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };

/**
 * pruneExpired's rule for one key at the block's time (spec §3.8), written out here so the kit does
 * not trust the code it checks: a key with nothing open whose flag was set and ran out loses its
 * default record (a key with ladder steps or on-time cycles keeps them and loses only `flag_until`
 * and `defaults_total`); every other key is left as it was.
 */
export function prunedStanding(s: Standing, nowMs: bigint): { readonly effect: 'delete' | 'clear_default' | 'skip'; readonly after: Standing } {
  const expired = s.openLimits === 0n && s.openDefaults === 0 && s.flagUntil !== 0n && nowMs >= s.flagUntil;
  if (!expired) return { effect: 'skip', after: s };
  if (s.k > 0 || s.onTimeCycles > 0) return { effect: 'clear_default', after: { ...s, flagUntil: 0n, defaultsTotal: 0 } };
  return { effect: 'delete', after: ZERO };
}

const sameStanding = (a: Standing, b: Standing): boolean =>
  a.k === b.k && a.openLimits === b.openLimits && a.openDefaults === b.openDefaults && a.flagUntil === b.flagUntil && a.defaultsTotal === b.defaultsTotal && a.onTimeCycles === b.onTimeCycles;

/** The checks of one of {@link OPS_KINDS}, after the transaction is found finalized and succeeded. */
export async function verifyOps(ctx: VerifyContext, tx: TxRecord, kind: OpsKind, rb: ReportBuilder): Promise<void> {
  const call = bureauCall(ctx, tx, kind);
  if (!rb.check(`calls tab_bureau.${kind} on this bureau`, call !== undefined) || call === undefined) return;
  const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx));
  if (events === null) return;
  switch (kind) {
    case 'closeLine': {
      const lineId = attempt(rb, 'closeLine parameter decodes', () => decodeIdParams(call.parameter));
      if (lineId === null) return;
      const [before, after] = await Promise.all([lineOf(ctx, lineId, tx.parentBlock), lineOf(ctx, lineId, tx.blockHash)]);
      if (!rb.check('the line exists', before !== null && after !== null) || before === null || after === null) return;
      rb.check('sent by the line’s owner', accountAddressToBase58(before.owner) === tx.sender, tx.sender);
      rb.check('logged LineClosed for the line', events.some((e) => e.type === 'LineClosed' && e.lineId === lineId));
      rb.check('the line is Closed after the block', after.status === 'Closed', after.status);
      const released = after.lineLimit - after.openTotal;
      const [sBefore, sAfter] = await Promise.all([standingOf(ctx, before.standingKey, tx.parentBlock), standingOf(ctx, before.standingKey, tx.blockHash)]);
      rb.check(
        'the owner’s standing released the line’s unused limit',
        sBefore.openLimits - sAfter.openLimits === released,
        `open limits ${ccd(sBefore.openLimits)} -> ${ccd(sAfter.openLimits)}, expected -${ccd(released)}`,
      );
      const closed = events.flatMap((e) => (e.type === 'TabClosed' ? [e.tabId] : []));
      rb.fact('line', lineId);
      rb.fact('released from the standing key', ccd(released));
      rb.fact('tabs closed', closed.join(', ') || 'none');
      rb.fact('tabs left open with a close request', after.openTabs.join(', ') || 'none');
      return;
    }
    case 'raiseLimit': {
      const p = attempt(rb, 'raiseLimit parameter decodes', () => decodeRaiseLimitParams(call.parameter));
      if (p === null) return;
      const m = p.limit;
      rb.check('LimitV1 names this network, bureau and tab', bytesEqual(m.genesis, ctx.genesis) && contractAddressEqual(m.bureau, ctx.bureau) && m.tabId === p.tabId);
      rb.check('LimitV1 had not expired at the block', tx.blockTime < m.expiry, `expiry ${iso(m.expiry)}, block ${iso(tx.blockTime)}`);
      const [before, after] = await Promise.all([tabOf(ctx, p.tabId, tx.parentBlock), tabOf(ctx, p.tabId, tx.blockHash)]);
      if (!rb.check('the tab exists', before !== null && after !== null) || before === null || after === null) return;
      const seller = await sellerOf(ctx, before.sellerToken, tx.parentBlock);
      const pinned = seller !== null && bytesEqual(seller.owner, before.sellerOwner);
      rb.check('the seller record is still the tab’s seller owner’s', pinned);
      if (seller !== null) rb.check('signed by the seller’s pinned session key', ed25519Verify(p.sellerSig, encodeLimitV1(m), seller.sessionKey.publicKey));
      rb.check('the limit rose to exactly new_limit', before.limit < m.newLimit && after.limit === m.newLimit, `${ccd(before.limit)} -> ${ccd(after.limit)}, new_limit ${ccd(m.newLimit)}`);
      const [lBefore, lAfter] = await Promise.all([lineOf(ctx, before.lineId, tx.parentBlock), lineOf(ctx, before.lineId, tx.blockHash)]);
      if (lBefore !== null && lAfter !== null) {
        const raise = m.newLimit - before.limit;
        rb.check('the line’s open total rose by the raise', lAfter.openTotal - lBefore.openTotal === raise, `${ccd(lBefore.openTotal)} -> ${ccd(lAfter.openTotal)}`);
      }
      rb.check('logged no bureau event', events.length === 0, events.length === 0 ? undefined : events.map((e) => e.type).join(', '));
      rb.fact('tab', p.tabId);
      rb.fact('line', before.lineId);
      rb.fact('seller token', before.sellerToken);
      rb.fact('limit', `${ccd(before.limit)} -> ${ccd(m.newLimit)}`);
      rb.fact('nonce', m.nonce);
      rb.fact('grant expiry', iso(m.expiry));
      return;
    }
    case 'pruneExpired': {
      const keys = attempt(rb, 'pruneExpired parameter decodes', () => decodePruneExpiredParams(call.parameter));
      if (keys === null) return;
      const counts = { delete: 0, clear_default: 0, skip: 0 };
      for (const key of keys) {
        const [before, after] = await Promise.all([standingOf(ctx, key, tx.parentBlock), standingOf(ctx, key, tx.blockHash)]);
        const want = prunedStanding(before, tx.blockTime);
        counts[want.effect]++;
        const name = keyText(key);
        rb.check(`${name}: ${want.effect === 'skip' ? 'left as it was' : want.effect === 'delete' ? 'record deleted' : 'default fields zeroed'}`, sameStanding(after, want.after));
      }
      rb.check('logged no bureau event', events.length === 0, events.length === 0 ? undefined : events.map((e) => e.type).join(', '));
      rb.fact('keys', keys.length);
      rb.fact('deleted', counts.delete);
      rb.fact('default fields zeroed', counts.clear_default);
      rb.fact('skipped', counts.skip);
      return;
    }
    case 'clearFlag':
    case 'resolveDefault': {
      const config = await bureauConfig(ctx, tx.parentBlock);
      const admin = accountAddressToBase58(config.admin);
      rb.check('sent by the bureau’s admin', tx.sender === admin, tx.sender);
      if (kind === 'clearFlag') {
        const p = attempt(rb, 'clearFlag parameter decodes', () => decodeClearFlagParams(call.parameter));
        if (p === null) return;
        rb.check('logged FlagCleared with the evidence hash', events.some((e) => e.type === 'FlagCleared' && bytesEqual(e.evidenceHash, p.evidenceHash)));
        const [before, after] = await Promise.all([standingOf(ctx, p.key, tx.parentBlock), standingOf(ctx, p.key, tx.blockHash)]);
        rb.check('the key is not flagged after the block', !isFlagged(after, tx.blockTime), `flagged until ${iso(after.flagUntil)}`);
        rb.fact('standing key', keyText(p.key));
        rb.fact('flagged before', isFlagged(before, tx.blockTime));
        rb.fact('open defaults (unchanged by clearFlag)', after.openDefaults);
        rb.fact('evidence hash', toHex(p.evidenceHash));
        return;
      }
      const p = attempt(rb, 'resolveDefault parameter decodes', () => decodeResolveDefaultParams(call.parameter));
      if (p === null) return;
      const cured = events.findIndex((e) => e.type === 'DefaultCured' && e.tabId === p.tabId);
      const cleared = events.findIndex((e) => e.type === 'FlagCleared' && bytesEqual(e.evidenceHash, p.evidenceHash));
      rb.check('logged DefaultCured for the tab, then FlagCleared with the evidence hash', cured >= 0 && cleared > cured);
      const [before, after] = await Promise.all([tabOf(ctx, p.tabId, tx.parentBlock), tabOf(ctx, p.tabId, tx.blockHash)]);
      if (!rb.check('the tab exists', before !== null && after !== null) || before === null || after === null) return;
      rb.check('the tab was Defaulted before the block', before.status === 'Defaulted', before.status);
      rb.check('the tab is Active after the block, cured at the block', after.status === 'Active' && after.curedAt === tx.blockTime, after.status);
      rb.fact('tab', p.tabId);
      rb.fact('reported total (kept)', ccd(after.reportedTotal));
      rb.fact('evidence hash', toHex(p.evidenceHash));
      return;
    }
  }
}
