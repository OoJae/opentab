/**
 * @opentab/agent-meter: Meter, a seller of decoded Concordium Agent Registry data on OpenTab tabs.
 *
 * - prices      `METER_PRICES` (tab-gate's `PRICES`), the catalog
 * - api         the paid API tab-gate forwards to (private listener)
 * - public      the public app: card, A2A, catalog, and the edge to tab-gate
 * - service     read operations shared by the routes and `ask`
 * - ask/        `POST /v1/ask`: Claude turns a question into a validated query
 * - askLimit    the per-buyer limit on `ask` model calls, applied at the edge
 * - mcp         the paid routes as MCP tools (tab-gate's `MCP_TOOLS`); mcpEdge: the ask limit over MCP
 * - data/       the indexer source, the registry fallback for single lookups
 * - badges      the badge cache (local recomputation, background hosted refresh)
 * - check       the per-payment check for guard teams
 */
export { CHARGE_HEADER, createMeterApi, type MeterApiDeps } from './api.js';
export { ASK_ROUTE, ASK_SYSTEM, type AskOptions, type AskOutcome, type AskResolution, AskService, questionKey } from './ask/ask.js';
export { accountKey, BuyerRateLimit, type BuyerRateLimitOptions, MODEL_CALL_HEADER, payerOf, type RateCheck, sameAccount } from './askLimit.js';
export { AskOutput, Query, type RunnableQuery, runQuery } from './ask/query.js';
export { BadgeCache, type BadgeCacheOptions, type BadgeCheck, type BadgeLookup, type CachedBadge, type ChainAgentView } from './badges.js';
export { chainAgentView, hostedBadgeCheck, localBadgeCheck } from './badgeSources.js';
export { meterCard, type MeterCardInput, METER_SKILLS, meterSkills } from './card.js';
export { checkPayment, type CheckDeps, type CheckReason, type CheckResult } from './check.js';
export { loadMeterEnv, type MeterEnv, meterEnvShape } from './config.js';
export { type BusyRetry, INDEXER_BUSY_RETRY, IndexerData, type IndexerDataOptions, type IndexerReads } from './data/indexer.js';
export {
  type AgentFilter,
  type AgentRecord,
  type ChainAgent,
  type ChainKey,
  DataError,
  type KeyFilter,
  type KeyRecord,
  type KeyRef,
  type MeterData,
  type SingleLookups,
  withFallback,
} from './data/port.js';
export { chainAgent, RegistryData, type RegistryReads } from './data/registry.js';
export { type AgentListQuery, type KeyListQuery } from './params.js';
export { type Catalog, type CatalogEndpoint, CCD, METER_ENDPOINTS, METER_EXACT_PRICE_MICROCCD, METER_PRICES, meterCatalog, meterPricesJson } from './prices.js';
export { ASK_TOOL, METER_MCP_TOOLS, meterMcpToolsJson } from './mcp.js';
export { ASK_ANSWER_ERRORS, isCountedAnswer, isPaidAnswer, type McpAsk, mcpAsk } from './mcpEdge.js';
export { createMeterPublic, DEFAULT_ASK_LIMIT, type MeterPublicOptions } from './public.js';
export { type Answer, MeterService, type MeterServiceDeps } from './service.js';
