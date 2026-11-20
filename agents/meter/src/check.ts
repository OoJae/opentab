/**
 * The per-payment check guard teams buy before paying an agent: is the agent Active, is `payTo`
 * its registry agentWallet (and not its owner account), is its badge valid, and is its owner
 * account's standing in the bureau free of a flag. `ok` is true only when every check passes.
 *
 * Standing is read for the owner account (the T0 standing key). T1/T2 lines use a subject key that
 * is deliberately not linkable from an agent token, so they are out of reach of this check.
 *
 * The badge comes from a cache (up to `BADGE_TTL_MS`), and a badge describes the agentWallet it was
 * computed for. Before answering ok, the check confirms that wallet is still the agent's: when the
 * cache answered, it re-reads `agent_wallet` on chain (`walletOnChain`, CIS-8004 `agentOf`); a
 * different wallet drops the cached badge and recomputes it, and `payTo` is compared with the wallet
 * read on chain, so a wallet change inside the TTL (or an indexer that has not followed it yet)
 * never answers ok. When the chain cannot be read the check throws (503), never a false ok.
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
    /** The agentWallet the answer was decided on: the record's, or the chain's when it was re-read. */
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
  /**
   * The agent's current agentWallet read on chain (null when it has none or does not exist); throws
   * `DataError` when the chain cannot be read. Default: the data source's record.
   */
  readonly walletOnChain?: (token: bigint) => Promise<string | null>;
  readonly now?: () => number;
}

/** Runs the check. Throws `DataError` when a source cannot answer (the route answers 503, uncharged). */
export async function checkPayment(deps: CheckDeps, token: bigint, payTo: string): Promise<CheckResult> {
  const now = (deps.now ?? Date.now)();
  const checkedAt = new Date(now).toISOString();
  const base = { token: token.toString(), payTo, checkedAt };
  const rec = await deps.data.agent(token);
  if (rec === null) return { ...base, ok: false, reasons: ['agent_not_found'], agent: null, badge: null, standing: null };

  const { owner, status } = rec.agent;
  let agentWallet = rec.agent.agentWallet;
  let found = await deps.badges.lookup(token);
  if (found !== null && found.result.badge?.valid === true && status === 'Active' && agentWallet === payTo && payTo !== owner) {
    // About to answer ok: confirm the badge was computed for the agent's current wallet. A result
    // computed just now carries the wallet its own read saw; a cached one needs a fresh read.
    let current: string | null;
    if (!found.fromCache && found.wallet !== undefined) current = found.wallet;
    else current = deps.walletOnChain === undefined ? agentWallet : await deps.walletOnChain(token);
    if (current !== found.wallet) {
      found = await deps.badges.lookup(token, { refresh: true });
      if (found !== null && found.wallet !== undefined) current = found.wallet;
    }
    agentWallet = current;
  }

  const reasons: CheckReason[] = [];
  if (status !== 'Active') reasons.push('agent_revoked');
  if (agentWallet === null) reasons.push('no_agent_wallet');
  else if (agentWallet !== payTo) reasons.push('pay_to_mismatch');
  if (payTo === owner) reasons.push('wallet_is_owner');

  const badge = found?.result.badge ?? null;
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
