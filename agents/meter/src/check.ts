/**
 * The per-payment check guard teams buy before paying an agent: is the agent Active, is `payTo`
 * its registry agentWallet (and not its owner account), is its badge valid, and is its owner
 * account's standing in the bureau free of a flag. `ok` is true only when every check passes.
 *
 * Standing is read for the owner account (the T0 standing key). T1/T2 lines use a subject key that
 * is deliberately not linkable from an agent token, so they are out of reach of this check.
 */
import type { BadgeResult } from '@opentab/indexer-client';
import type { BadgeCache } from './badges.js';
import type { MeterData } from './data/port.js';

export type CheckReason =
  | 'agent_not_found'
  | 'agent_revoked'
  | 'no_agent_wallet'
  | 'pay_to_mismatch'
  | 'wallet_is_owner'
  | 'badge_invalid'
  | 'badge_unknown'
  | 'owner_flagged';

export interface CheckResult {
  readonly token: string;
  readonly payTo: string;
  readonly ok: boolean;
  /** Why `ok` is false, in check order; empty when ok. */
  readonly reasons: readonly CheckReason[];
  readonly agent: {
    readonly source: 'indexer' | 'registry';
    readonly owner: string;
    readonly agentWallet: string | null;
    readonly status: 'Active' | 'Revoked';
  } | null;
  readonly badge: BadgeResult | null;
  readonly standing: {
    readonly key: string;
    readonly k: number;
    readonly flagUntil: string | null;
    readonly flagged: boolean;
    readonly counters: Readonly<Record<string, string>>;
  } | null;
  readonly checkedAt: string;
}

export interface CheckDeps {
  readonly data: MeterData;
  readonly badges: BadgeCache;
  readonly now?: () => number;
}

/** Runs the check. Throws `DataError` when a source cannot answer (the route answers 503, uncharged). */
export async function checkPayment(deps: CheckDeps, token: bigint, payTo: string): Promise<CheckResult> {
  const now = (deps.now ?? Date.now)();
  const checkedAt = new Date(now).toISOString();
  const base = { token: token.toString(), payTo, checkedAt };
  const rec = await deps.data.agent(token);
  if (rec === null) return { ...base, ok: false, reasons: ['agent_not_found'], agent: null, badge: null, standing: null };

  const { owner, agentWallet, status } = rec.agent;
  const reasons: CheckReason[] = [];
  if (status !== 'Active') reasons.push('agent_revoked');
  if (agentWallet === null) reasons.push('no_agent_wallet');
  else if (agentWallet !== payTo) reasons.push('pay_to_mismatch');
  if (payTo === owner) reasons.push('wallet_is_owner');

  const cached = await deps.badges.get(token);
  const badge = cached?.badge ?? null;
  if (badge === null) reasons.push('badge_unknown');
  else if (!badge.valid) reasons.push('badge_invalid');

  const standing = await deps.data.standing(owner);
  let standingOut: CheckResult['standing'] = null;
  if (standing !== null) {
    const flagged = standing.flagUntil !== null && Date.parse(standing.flagUntil) > now;
    if (flagged) reasons.push('owner_flagged');
    standingOut = { key: owner, k: standing.k, flagUntil: standing.flagUntil, flagged, counters: standing.counters };
  }
  return {
    ...base,
    ok: reasons.length === 0,
    reasons,
    agent: { source: rec.source, owner, agentWallet, status },
    badge,
    standing: standingOut,
  };
}
