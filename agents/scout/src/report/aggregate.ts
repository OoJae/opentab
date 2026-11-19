/**
 * Owner-level aggregates over every Active agent, computed deterministically from the indexer's
 * agent list. Shares are percentages with two decimals, computed in integers (no floats in the
 * hashed report). Team-controlled ("ours") accounts are counted apart from external ones.
 */
import type { AgentSummary } from '@opentab/indexer-client';

export interface PopulationSummary {
  readonly activeAgents: number;
  readonly owners: number;
  /** Agents whose indexer badge result is valid / has been checked at all. */
  readonly badgeValid: number;
  readonly badgeChecked: number;
  readonly withWallet: number;
  /** Agents whose agentWallet is their owner account. */
  readonly walletIsOwner: number;
  readonly ours: { readonly agents: number; readonly owners: number };
  readonly external: { readonly agents: number; readonly owners: number };
  /** Share of Active agents held by the largest 1, 3 and 10 owners, in percent ("57.00"). */
  readonly top1SharePct: string;
  readonly top3SharePct: string;
  readonly top10SharePct: string;
}

export interface OwnerRow {
  readonly owner: string;
  readonly agents: number;
  readonly badgeValid: number;
  readonly sharePct: string;
  readonly ours: boolean;
}

export interface OwnerAggregates {
  readonly population: PopulationSummary;
  /** The largest owners (by Active agents, then address), at most `topN`. */
  readonly owners: readonly OwnerRow[];
  /** Everyone below the top rows. */
  readonly otherOwners: { readonly owners: number; readonly agents: number };
}

/** `part / whole` as a percentage with two decimals, rounded half up; "0.00" when whole is 0. */
export function pct(part: number, whole: number): string {
  if (whole <= 0) return '0.00';
  const hundredths = Math.floor((part * 10_000 * 2 + whole) / (2 * whole));
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`;
}

/** Aggregates `agents` (only those with status Active count) by owner. */
export function aggregateOwners(agents: readonly AgentSummary[], topN = 25): OwnerAggregates {
  const active = agents.filter((a) => a.status === 'Active');
  const byOwner = new Map<string, { agents: number; badgeValid: number; ours: boolean }>();
  for (const a of active) {
    const row = byOwner.get(a.owner) ?? { agents: 0, badgeValid: 0, ours: false };
    row.agents += 1;
    if (a.badge?.valid === true) row.badgeValid += 1;
    row.ours ||= a.ours;
    byOwner.set(a.owner, row);
  }
  const total = active.length;
  const sorted = [...byOwner.entries()].sort((x, y) => y[1].agents - x[1].agents || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const topShare = (n: number): string => pct(sorted.slice(0, n).reduce((s, [, r]) => s + r.agents, 0), total);
  const ours = sorted.filter(([, r]) => r.ours);
  const oursAgents = ours.reduce((s, [, r]) => s + r.agents, 0);
  const rows = sorted.slice(0, topN).map(([owner, r]) => ({ owner, agents: r.agents, badgeValid: r.badgeValid, sharePct: pct(r.agents, total), ours: r.ours }));
  const rest = sorted.slice(topN);
  return {
    population: {
      activeAgents: total,
      owners: byOwner.size,
      badgeValid: active.filter((a) => a.badge?.valid === true).length,
      badgeChecked: active.filter((a) => a.badge !== null).length,
      withWallet: active.filter((a) => a.agentWallet !== null).length,
      walletIsOwner: active.filter((a) => a.agentWallet !== null && a.agentWallet === a.owner).length,
      ours: { agents: oursAgents, owners: ours.length },
      external: { agents: total - oursAgents, owners: byOwner.size - ours.length },
      top1SharePct: topShare(1),
      top3SharePct: topShare(3),
      top10SharePct: topShare(10),
    },
    owners: rows,
    otherOwners: { owners: rest.length, agents: rest.reduce((s, [, r]) => s + r.agents, 0) },
  };
}
