/**
 * The bar a run must meet before its report replaces the published one (`latest.json`) and is
 * anchored. A run below it is still written under its run id, for the operator, but the published
 * report stays the last one that met it: one indexer 429 at vetting, an exhausted API key or a
 * rate-limited node must not replace a good report with one of unknown checks and fixed prose.
 */
import type { PublicReport } from './model.js';

export interface QualityBar {
  /** Least share of in-scope agents whose chain record was read (their badge check is not unknown). */
  readonly minChainReadShare: number;
  /** Paid runs: least share of in-scope agents whose registry history was bought (`recent_changes` is not unknown). */
  readonly minHistoryShare: number;
}

export const DEFAULT_QUALITY_BAR: QualityBar = { minChainReadShare: 0.9, minHistoryShare: 0.5 };

/** Planner outcomes that mean it did not do its work (the model refused, or the API failed or was cut). */
const FAILED_PLANNER = new Set<PublicReport['planner']['status']>(['refused', 'api_error', 'aborted']);

const share = (n: number, of: number): string => `${n} of ${of}`;

/** Why the report is below the bar; empty when it meets it. */
export function qualityProblems(r: PublicReport, bar: QualityBar = DEFAULT_QUALITY_BAR): string[] {
  const problems: string[] = [];
  const agents = r.scope.agents;
  if (agents === 0) problems.push('no agents in scope');
  if (r.proseSource === 'fallback') problems.push('the synthesis fell back to fixed prose');
  if (FAILED_PLANNER.has(r.planner.status)) problems.push(`the planner ended ${r.planner.status}`);
  if (agents > 0) {
    const read = agents - r.checks.badge_valid.unknown;
    if (read < bar.minChainReadShare * agents) problems.push(`the chain record was read for ${share(read, agents)} agents in scope`);
    if (!r.dryRun) {
      if (r.payments.paidCalls === 0) problems.push('no paid call was made');
      const bought = agents - r.checks.recent_changes.unknown;
      if (bought < bar.minHistoryShare * agents) problems.push(`registry history was bought for ${share(bought, agents)} agents in scope`);
    }
  }
  return problems;
}
