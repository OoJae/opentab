/**
 * The report documents. The public report holds aggregates only (owners, check counts, how Scout
 * paid); per-agent detail goes to one private document per owner, which is never published. Amounts
 * are decimal strings (microCCD) and counts are integers, so the public report has a canonical JSON
 * form (RFC 8785) whose SHA-256 is the report hash.
 */
import { jcs, sha256, toHex } from '@opentab/codec';
import type { CheckCounts } from '../checks/agent.js';
import type { CheckResult } from '../checks/types.js';
import type { Agreement, RiskRecord } from '../llm/extract.js';
import type { PlannerStatus } from '../llm/planner.js';
import type { Prose, ProseOutcome } from '../llm/synthesize.js';
import type { DecisionRecord } from '../session.js';
import type { OwnerAggregates } from './aggregate.js';

export const PUBLIC_REPORT_SCHEMA = 'opentab.scout.readiness-report/v1';
export const OWNER_DETAIL_SCHEMA = 'opentab.scout.owner-detail/v1';

export interface SellerSpend {
  readonly seller: string;
  readonly calls: number;
  readonly failedCalls: number;
  /** Failed calls by `<query kind>:<cause>` (a seller answer Scout could not use, an HTTP status, a transport error). */
  readonly failedBy: Readonly<Record<string, number>>;
  /** Worst case reserved before the calls, microCCD. */
  readonly reservedMicroCcd: string;
  /** What the sellers charged, microCCD. */
  readonly chargedMicroCcd: string;
  readonly byMethod: { readonly tab: number; readonly exact: number };
}

export interface PublicReport {
  readonly schema: typeof PUBLIC_REPORT_SCHEMA;
  readonly runId: string;
  readonly generatedAt: string;
  readonly network: string;
  readonly dryRun: boolean;
  readonly population: OwnerAggregates['population'];
  readonly owners: OwnerAggregates['owners'];
  readonly otherOwners: OwnerAggregates['otherOwners'];
  readonly scope: { readonly owners: number; readonly agents: number };
  readonly checks: CheckCounts;
  readonly payments: {
    readonly decisions: readonly DecisionRecord[];
    readonly sellers: readonly SellerSpend[];
    readonly paidCalls: number;
    readonly openTabTxs: readonly string[];
  };
  readonly extraction: {
    readonly records: number;
    readonly failed: number;
    /** Fetched cards not extracted because the run's Claude call budget (`CLAUDE_MAX_CALLS`) was spent. */
    readonly skipped: number;
    /** Of `records`, those reused from an earlier run because the card had not changed (no model call). */
    readonly reused: number;
    readonly fieldsCompared: number;
    readonly fieldsAgreeing: number;
    readonly cardsAddressingAgents: number;
  };
  readonly planner: { readonly status: PlannerStatus; readonly turns: number };
  readonly prose: Prose;
  readonly proseSource: ProseOutcome['source'];
}

/** One agent in an owner's private document. */
export interface AgentDetailRow {
  readonly token: string;
  readonly agentUri: string | null;
  readonly checks: readonly CheckResult[];
  readonly risk: RiskRecord | null;
  readonly agreement: Agreement | null;
  readonly notary: { readonly pass: boolean; readonly issues: readonly string[] } | null;
  readonly purchases: number;
}

export interface OwnerDetail {
  readonly schema: typeof OWNER_DETAIL_SCHEMA;
  readonly runId: string;
  readonly generatedAt: string;
  readonly owner: string;
  readonly agents: readonly AgentDetailRow[];
}

/** The canonical bytes of a report document (RFC 8785). */
export function canonicalBytes(doc: PublicReport | OwnerDetail): Uint8Array {
  return jcs(doc);
}

/** The report hash: SHA-256 of the public report's canonical bytes, lowercase hex. */
export function reportHash(report: PublicReport): string {
  return toHex(sha256(canonicalBytes(report)));
}
