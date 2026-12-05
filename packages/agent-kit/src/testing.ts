/**
 * Test helpers for packages built on @opentab/agent-kit: a scripted fake Claude client, response
 * builders, and the real Anthropic SDK client wired to that fake (for the SDK tool runner). Import
 * from `@opentab/agent-kit/testing`; never from production code.
 */
export {
  ANY_ROUTE,
  FakeClaudeClient,
  fakeApiError,
  fakeConnectionError,
  fakeMessage,
  type FakeMessageOptions,
  type FakeRequest,
  type FakeStep,
  type FakeStreamControl,
} from './claude/fake.js';
export { type FakeApiCall, fakeAnthropic, toolTurn } from './claude/fakeSdk.js';
export {
  type CostSummary,
  formatCost,
  liveLlmEnabled,
  LLM_PRICES_USD_PER_MTOK,
  type MeteredUsage,
  pct,
  type Prf,
  prf,
  type TokenPrices,
  usageCostUsd,
  UsageMeter,
} from './testingEvals.js';
