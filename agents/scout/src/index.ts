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
export { EVIDENCE_READ_RETRY, retryingChainReader, retryingClientChain, SETTLEMENT_READ_RETRY } from './chainRetry.js';
export {
  DEFAULT_CLAUDE_MAX_CALLS,
  DEFAULT_SETTLE_DEADLINE_MS,
  defaultOutputDir,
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
export type { AnchorOutcome, AnchorSigner, CardFetcher, ChainReader, HostedBadges, IndexerPort, NotaryLint, NotaryPort, SentAnchor } from './ports.js';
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
  type AttachRetry,
  type BuyerClient,
  type ClientPaymentsOptions,
  type PaidResult,
  type PaymentsPort,
  type RestoreSummary,
  type SettleDeadline,
  type SettlementSummary,
  type TabTerms,
} from './money/payments.js';
export { MAX_EVIDENCE_PAUSE_MS, MAX_WALLET_WAIT_MS, type SettleCheckRecord, SettlementGate, type SettlementGateOptions, WalletBusyError } from './money/settlement.js';
export { runPool } from './money/pool.js';
export { METER_QUERY_KINDS, meterPath, parseMeterBody, summarizeMeterData, type MeterData, type MeterQueryKind } from './sellers/meter.js';
export { HttpNotary, type HttpNotaryOptions, type LintReportParse, lintRequestBody, NOTARY_QUERY_KINDS, type NotaryQueryKind, parseLintReport } from './sellers/notary.js';
export { CHECK_IDS, type CheckId, type CheckResult, type CheckStatus } from './checks/types.js';
export { countChecks, type Registration, registrationOf, registrationWalletSet, runChecks, type AgentFacts, type CheckCounts, type CheckOptions } from './checks/agent.js';
export { checkAgentUri } from './checks/uri.js';
export { EXTRACT_SYSTEM, PLANNER_SYSTEM, SYNTHESIS_SYSTEM } from './llm/prompts.js';
export { agreement, extractRisk, RiskRecordSchema, type Agreement, type Extraction, type RiskRecord } from './llm/extract.js';
export { EXTRACTION_MAX_AGE_MS, type ExtractionCache, extractionKey, FileExtractionCache } from './llm/extractCache.js';
export { FALLBACK_PROSE, ProseSchema, synthesize, type Prose, type ProseOutcome, type SynthesisInput } from './llm/synthesize.js';
export { runPlanner, type PlannerClient, type PlannerOptions, type PlannerOutcome, type PlannerStatus } from './llm/planner.js';
export { ClaudeCallBudget } from './llm/budget.js';
export { plannerTools, TOOL_NAMES } from './llm/tools.js';
export { wordingProblem } from './llm/wording.js';
export { RunSession, type AgentEvidence, type DecisionRecord, type InScopeAgent, type NotaryBulkLintInput, type PlannerNotes, type PurchaseRecord, type QueryKind, type SessionDeps } from './session.js';
export { aggregateOwners, pct, type OwnerAggregates, type OwnerRow, type PopulationSummary } from './report/aggregate.js';
export { canonicalBytes, OWNER_DETAIL_SCHEMA, PUBLIC_REPORT_SCHEMA, reportHash, type AgentDetailRow, type OwnerDetail, type PublicReport, type SellerSpend } from './report/model.js';
export { escapeMd, injectionNote, renderOwnerMarkdown, renderPublicMarkdown } from './report/render.js';
export { DEFAULT_QUALITY_BAR, qualityProblems, type QualityBar } from './report/quality.js';
export { REPORT_ANCHOR_TAG, RegisterDataAnchor, reportAnchorData, type AnchorGrpc, type RegisterDataAnchorOptions } from './report/anchor.js';
export { FileReportStore, type LatestReport, type OwnerFiles, type ReportAnchor, type SavedReport, type SentReportAnchor } from './report/store.js';
export {
  agentListing,
  buildBrief,
  loadPopulation,
  makeRunId,
  MAX_ANCHOR_RETRIES,
  MAX_BRIEF_LIST_BYTES,
  retryAnchor,
  runReport,
  selectScope,
  settleTabs,
  type RunOptions,
  type RunResult,
  type ScoutDeps,
} from './run.js';
export {
  claimStartRun,
  createScoutApp,
  type HealthInput,
  type RunnerState,
  type RunningService,
  type ScheduleOptions,
  type Schedules,
  type ScoutAppOptions,
  type ScoutHealth,
  scoutHealth,
  type ServiceHooks,
  START_RUN_MARKER,
  startSchedules,
  startService,
  withScoutHealth,
} from './service.js';
export { parseArgs, runCli, UsageError, USAGE, type CliArgs, type CliIo } from './cli.js';
export { buildLiveScout, KEYD_TIMEOUT_MS, keydClientOptions, type LiveScout, missingPaidVariables, ScoutConfigError, sellerChecks, type TabsStatus } from './wiring.js';
