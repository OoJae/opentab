/**
 * @opentab/agent-lapse: Lapse-1 / Lapse-2 / Lapse-3, the STAGED defaulter of the demo and its owner's
 * other agents (labelled everywhere).
 * A minimal claude-opus-5-5 loop at effort low buys Meter data about its own badge on a tab, and a
 * deterministic switch stops it paying after N calls; it never settles until the `cure` command.
 */
export { clientTabs, type ClientTabsOptions } from './adapters/client.js';
export { createLapseApp, type LapseAppOptions, type LapseStatus, LapseStatusSchema, lapseStatus } from './app.js';
export { type LapseCardInput, lapseCard, STATUS_SKILL_ID } from './card.js';
export { type DrillCommand, type DrillConfig, drillSettingsProblems, KEYD_TIMEOUT_MS, loadDrillConfig, loadServeConfig, type ServeConfig, TEAM_SELLER_TOKENS } from './config.js';
export { type CureOptions, type CureReport, cureLapse } from './cure.js';
export { curlOf, HANDSHAKE_REQUEST_HEADERS, type HandshakeExchange, recordingTransport, shellQuote } from './exchange.js';
export { DrillError, type DrillRefusal, type DrillStart, isNewDrill, planDrillStart, previousTabToRead, usedBy } from './drill.js';
export { provableFrom, type RunOptions, type RunReport, type RunStart, runLapse, type StopReason } from './loop.js';
export { fallbackPlan, PLAN_SYSTEM, type Plan, type PlanInput, type PlanModel, type PlannedStep, planPurchases, type PurchaseOutcome } from './planner.js';
export type { CureSettlement, LaneStatus, LapseChain, LapseTab, LapseTabs, LineStanding } from './ports.js';
export {
  ccd,
  DRILL_PHASES,
  drillChecks,
  type DrillFacts,
  type DrillPhase,
  type DrillPreflightOptions,
  type DrillReads,
  findLine,
  gatherDrillFacts,
  type LineFacts,
  type PreflightCheck,
  sharesStanding,
} from './preflight.js';
export { ownerFlag, PROBE_MAX_TAB_LIMIT_MICROCCD, type ProbeExchange, type ProbeOptions, type ProbeReport, type ProbeVerdict, probeLapse } from './probe.js';
export { DEFAULT_METER_QUERIES, type MeterQuery, parseMeterQueries, queryUrl } from './queries.js';
export { type LapseAgent, STAGED, STAGED_NOTICE, type Staged, staged, stagedLogger } from './staged.js';
export {
  DrillIdSchema,
  FileStateStore,
  INITIAL_STATE,
  type LapseState,
  LapseStateSchema,
  type LapseStateStore,
  MAX_PAST_DRILLS,
  MemoryStateStore,
  parseLapseState,
  type PastDrill,
  PaymentSwitch,
  renewedState,
} from './state.js';
export {
  COMPRESSED_DRILL,
  DEPLOYED_SETTLE_WINDOW_MS,
  deployedDrillTiming,
  type DrillTiming,
  type DrillTimeline,
  drillTimeline,
  MAX_CYCLE_MS,
  MAX_SETTLE_WINDOW_MS,
  MIN_CYCLE_MS,
  MIN_SETTLE_WINDOW_MS,
  type TabTiming,
  timingMismatches,
  timingProblems,
} from './timing.js';
