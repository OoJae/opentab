/**
 * Scout: the buyer agent that produces the Counterparty Readiness Report.
 *
 * - run.ts        one report run (population, planner, checks, extraction, synthesis, files, anchor)
 * - session.ts    the run's state and the deterministic actions behind the planner's tools
 * - llm/          prompts, the tool runner planner, extraction, synthesis, wording check
 * - money/        402 offers, seller vetting, the spending policy and ledger, payments, worker pool
 * - checks/       the seven per-agent readiness checks
 * - report/       aggregates, documents, Markdown, files, the RegisterData anchor
 * - service.ts    the A2A service; cli.ts the report CLI; wiring.ts the live dependencies
 */
export { scoutCard, READINESS_SKILL_ID, type ScoutCardInput } from './card.js';
export {
  loadRunEnv,
  loadServiceEnv,
  NOTARY_BULK_LINT_PATH,
  OriginSchema,
  probeMethod,
  runConfigFrom,
  SELLER_APIS,
  sellerApi,
  SellerConfigSchema,
  tabPriceCap,
  type RunConfig,
  type RunEnv,
  type ScopeConfig,
  type SellerApi,
  type SellerConfig,
  type ServiceEnv,
  type SpendPolicy,
} from './config.js';
export type { AnchorSigner, CardFetcher, ChainReader, HostedBadges, IndexerPort, NotaryLint, NotaryPort } from './ports.js';
export { describeOffer, readOffer, type ExactAccept, type SellerOffer, type TabAccept } from './money/offers.js';
export { decidePayment, SpendLedger, type Decision, type HeldTab, type PaymentAction, type PaymentMethod, type RequestedMethod, type VetResult } from './money/policy.js';
export { vetSeller } from './money/vetting.js';
export {
  ClientPayments,
  ExactGuard,
  MAX_PAID_RESPONSE_BYTES,
  PaymentError,
  probeSeller,
  ProbeOnlyPayments,
  TabStateFile,
  type PaidResult,
  type PaymentsPort,
  type SettlementSummary,
  type TabTerms,
} from './money/payments.js';
export { runPool } from './money/pool.js';
export { METER_QUERY_KINDS, meterPath, parseMeterBody, summarizeMeterData, type MeterData, type MeterQueryKind } from './sellers/meter.js';
export { HttpNotary, type HttpNotaryOptions, type LintReportParse, lintRequestBody, NOTARY_QUERY_KINDS, type NotaryQueryKind, parseLintReport } from './sellers/notary.js';
export { CHECK_IDS, type CheckId, type CheckResult, type CheckStatus } from './checks/types.js';
export { countChecks, runChecks, type AgentFacts, type CheckCounts, type CheckOptions } from './checks/agent.js';
export { checkAgentUri } from './checks/uri.js';
export { EXTRACT_SYSTEM, PLANNER_SYSTEM, SYNTHESIS_SYSTEM } from './llm/prompts.js';
export { agreement, extractRisk, RiskRecordSchema, type Agreement, type Extraction, type RiskRecord } from './llm/extract.js';
export { FALLBACK_PROSE, ProseSchema, synthesize, type Prose, type ProseOutcome, type SynthesisInput } from './llm/synthesize.js';
export { runPlanner, type PlannerClient, type PlannerOptions, type PlannerOutcome, type PlannerStatus } from './llm/planner.js';
export { plannerTools, TOOL_NAMES } from './llm/tools.js';
export { wordingProblem } from './llm/wording.js';
export { RunSession, type AgentEvidence, type DecisionRecord, type InScopeAgent, type NotaryBulkLintInput, type PlannerNotes, type PurchaseRecord, type QueryKind, type SessionDeps } from './session.js';
export { aggregateOwners, pct, type OwnerAggregates, type OwnerRow, type PopulationSummary } from './report/aggregate.js';
export { canonicalBytes, OWNER_DETAIL_SCHEMA, PUBLIC_REPORT_SCHEMA, reportHash, type AgentDetailRow, type OwnerDetail, type PublicReport, type SellerSpend } from './report/model.js';
export { escapeMd, renderOwnerMarkdown, renderPublicMarkdown } from './report/render.js';
export { REPORT_ANCHOR_TAG, RegisterDataAnchor, reportAnchorData, type AnchorGrpc, type RegisterDataAnchorOptions } from './report/anchor.js';
export { FileReportStore, type LatestReport, type OwnerFiles, type SavedReport } from './report/store.js';
export { buildBrief, loadPopulation, makeRunId, runReport, selectScope, settleTabs, type RunOptions, type RunResult, type ScoutDeps } from './run.js';
export { createScoutApp, startSchedules, startService, type ScheduleOptions, type Schedules, type ScoutAppOptions } from './service.js';
export { parseArgs, runCli, UsageError, USAGE, type CliArgs, type CliIo } from './cli.js';
export { buildLiveScout, type LiveScout, sellerChecks } from './wiring.js';
