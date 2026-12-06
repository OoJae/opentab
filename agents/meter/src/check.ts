/**
 * The per-payment check guard teams buy before paying an agent: is the agent Active, is `payTo`
 * its registry agentWallet (and not its owner account), is its badge valid, and is its owner
 * account's standing in the bureau free of a flag. `ok` is true only when every check passes.
 *
 * Standing is read for the owner account (the T0 standing key). T1/T2 lines use a subject key that
 * is deliberately not linkable from an agent token, so they are out of reach of this check.
 *
 * The badge comes from a cache (up to `BADGE_TTL_MS`), and a badge describes the agentWallet it was
 * computed for. Before answering ok, the check decides on the agent's current record on chain
 * (CIS-8004 `agentOf`, `agentOnChain`), not on the indexer's: its status, owner and agentWallet
 * from one read. A badge computed for this answer carries its own read; when the cache answered,
 * the record is read again. A badge computed for another wallet or another owner account (the card's
 * badge block names both) is dropped and recomputed, and a recomputation that still describes
 * another record (a source that lags the chain) counts as no badge; `payTo` is compared with the
 * wallet read, `agent_revoked` and `wallet_is_owner` are decided on that status and owner, and the
 * standing is that owner's. So a revocation, a transfer or a wallet change inside the TTL, or an
 * indexer that has not followed it yet, never answers ok on a badge computed for the previous
 * record. When the chain cannot be read the check throws (503), never a false ok.
 *
 * Accounts are compared as accounts: an alias of the owner (the same first 29 bytes) is the owner
 * for `wallet_is_owner`. `payTo` must be the agentWallet itself (the facilitator pays that address).
 */
import type { BadgeResult } from '@opentab/indexer-client';
import { sameAccount } from './askLimit.js';
import type { BadgeCache, BadgeLookup, ChainAgentView } from './badges.js';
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
    /** The owner, agentWallet and status the answer was decided on: the record's, or the chain's when it was read. */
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
  /**
   * The agent's current record read on chain (CIS-8004 `agentOf`: owner, agentWallet, status), null
   * when it does not exist; throws `DataError` when the chain cannot be read. Default: the data
   * source's record decides.
   */
  readonly agentOnChain?: (token: bigint) => Promise<ChainAgentView | null>;
  readonly now?: () => number;
}

/** Runs the check. Throws `DataError` when a source cannot answer (the route answers 503, uncharged). */
export async function checkPayment(deps: CheckDeps, token: bigint, payTo: string): Promise<CheckResult> {
  const now = (deps.now ?? Date.now)();
  const checkedAt = new Date(now).toISOString();
  const base = { token: token.toString(), payTo, checkedAt };
  const gone: CheckResult = { ...base, ok: false, reasons: ['agent_not_found'], agent: null, badge: null, standing: null };
  const rec = await deps.data.agent(token);
  if (rec === null) return gone;

  let { owner, status, agentWallet } = rec.agent;
  const decideOn = (v: ChainAgentView): void => {
    owner = v.owner;
    status = v.status;
    agentWallet = v.agentWallet;
  };
  /**
   * Whether a badge result was computed for the record decided on: the same agentWallet and the
   * same owner account (the card must name both). A result whose source did not read the chain was
   * computed for the data source's record.
   */
  const computedForCurrent = (f: BadgeLookup): boolean => f.wallet === agentWallet && sameAccount(f.computedFor?.owner ?? rec.agent.owner, owner);
  let found = await deps.badges.lookup(token);
  let badge = found?.result.badge ?? null;
  if (found !== null && badge?.valid === true && status === 'Active' && agentWallet === payTo && !sameAccount(payTo, owner)) {
    // About to answer ok: decide on the agent's record on chain. A result computed just now carries
    // the record its own read saw; a cached one needs a fresh read.
    const view = !found.fromCache && found.view !== undefined ? found.view : deps.agentOnChain === undefined ? undefined : await deps.agentOnChain(token);
    if (view === null) return gone;
    if (view !== undefined) decideOn(view);
    else if (!found.fromCache && found.wallet !== undefined) agentWallet = found.wallet;
    if (!computedForCurrent(found)) {
      // The badge was computed for another wallet or owner: recompute it, and decide on that computation's read.
      found = await deps.badges.lookup(token, { refresh: true });
      if (found === null) return gone;
      if (found.view !== undefined) decideOn(found.view);
      else if (view === undefined && found.wallet !== undefined) agentWallet = found.wallet;
      // A recomputation that still describes another record (its source lags the chain) decides nothing.
      badge = computedForCurrent(found) ? found.result.badge : null;
    }
  }

  const reasons: CheckReason[] = [];
  if (status !== 'Active') reasons.push('agent_revoked');
  if (agentWallet === null) reasons.push('no_agent_wallet');
  else if (agentWallet !== payTo) reasons.push('pay_to_mismatch');
  if (sameAccount(payTo, owner)) reasons.push('wallet_is_owner');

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
