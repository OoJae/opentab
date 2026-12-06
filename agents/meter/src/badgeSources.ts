/**
 * The live badge checks behind {@link BadgeCache}: local recomputation with @opentab/registry
 * (chain read, SSRF-safe card fetch, the hosted-equivalent checks) and the hosted check-badge.
 */
import type { BadgeResult } from '@opentab/indexer-client';
import { agentBadge, type AgentView, type HostedRegistry, recomputeBadge, type RegistryReader, type SafeFetchOptions } from '@opentab/registry';
import type { BadgeCheck, ChainAgentView } from './badges.js';
import { DataError } from './data/port.js';

const MAX_REASONS = 64;
const MAX_REASON_CHARS = 500;

function reasons(list: readonly unknown[]): string[] {
  return list.slice(0, MAX_REASONS).map((r) => (typeof r === 'string' ? r : JSON.stringify(r) ?? 'unknown').slice(0, MAX_REASON_CHARS));
}

function result(valid: boolean, source: BadgeResult['source'], now: number, issues: readonly unknown[]): BadgeResult {
  return { valid, source, checkedAt: new Date(now).toISOString(), reasons: reasons(issues) };
}

/** Local recomputation; `DataError` when the chain cannot be read. */
export function localBadgeCheck(reader: Pick<RegistryReader, 'agentOf'>, opts: { readonly fetch?: SafeFetchOptions; readonly now?: () => number } = {}): BadgeCheck {
  const now = opts.now ?? Date.now;
  return async (token) => {
    let verdict;
    try {
      verdict = await recomputeBadge(reader, token, opts.fetch === undefined ? {} : { fetch: opts.fetch });
    } catch {
      throw new DataError('unavailable', 'registry: badge recomputation failed');
    }
    if (verdict.onChain === null) return null;
    const { ownerAccount: owner, agentWallet, status } = verdict.onChain;
    return { badge: result(verdict.badgeValid, 'local', now(), verdict.issues), agentWallet, view: { owner, agentWallet, status } };
  };
}

/**
 * The agent's current record on chain (CIS-8004 `agentOf`): its owner, `agent_wallet` and status
 * from one read; null when the agent does not exist; `DataError` when the chain cannot be read. The
 * payment check reads it before answering ok from a cached badge and decides on it.
 */
export function chainAgentView(reader: Pick<RegistryReader, 'agentOf'>): (token: bigint) => Promise<ChainAgentView | null> {
  return async (token) => {
    let view: AgentView | null;
    try {
      view = await reader.agentOf(token);
    } catch {
      throw new DataError('unavailable', 'registry: agentOf failed');
    }
    return view === null ? null : { owner: view.ownerAccount, agentWallet: view.agentWallet, status: view.status };
  };
}

/** The hosted check-badge (`network=testnet`); its errors, including Retry-After, reach the cache. */
export function hostedBadgeCheck(hosted: Pick<HostedRegistry, 'checkBadge'>, now: () => number = Date.now): BadgeCheck {
  return async (token) => {
    const verdict = await hosted.checkBadge(agentBadge(token), { cache: false });
    return { badge: result(verdict.badgeValid, 'hosted', now(), verdict.issues) };
  };
}
