/**
 * @opentab/agent-lapse: Lapse-1 / Lapse-2 / Lapse-3, the STAGED defaulter of the demo and its owner's
 * other agents (labelled everywhere).
 * A minimal claude-opus-5-5 loop at effort low buys Meter data about its own badge on a tab, and a
 * deterministic switch stops it paying after N calls; it never settles until the `cure` command.
 */
export { clientTabs, type ClientTabsOptions } from './adapters/client.js';
export { createLapseApp, type LapseAppOptions, lapseStatus } from './app.js';
export { type LapseCardInput, lapseCard, STATUS_SKILL_ID } from './card.js';
export { type DrillConfig, loadDrillConfig, loadServeConfig, type ServeConfig } from './config.js';
export { type CureOptions, type CureReport, cureLapse } from './cure.js';
export { type RunOptions, type RunReport, runLapse, type StopReason } from './loop.js';
export { fallbackPlan, PLAN_SYSTEM, type Plan, type PlanInput, type PlanModel, type PlannedStep, planPurchases, type PurchaseOutcome } from './planner.js';
export type { CureSettlement, LapseTab, LapseTabs } from './ports.js';
export { type ProbeReport, probeLapse } from './probe.js';
export { DEFAULT_METER_QUERIES, type MeterQuery, parseMeterQueries, queryUrl } from './queries.js';
export { type LapseAgent, STAGED, STAGED_NOTICE, type Staged, staged, stagedLogger } from './staged.js';
export { FileStateStore, INITIAL_STATE, type LapseState, LapseStateSchema, type LapseStateStore, MemoryStateStore, PaymentSwitch } from './state.js';
export {
  COMPRESSED_DRILL,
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
