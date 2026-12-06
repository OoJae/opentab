/**
 * `@useopentab/cli/agents`: the live reads of `opentab verify agents`, for a server of this
 * repository (the web app's `/agents.json`, apps/web/server/agents.ts) that makes them for pages a
 * browser cannot make: the card at an agent's on-chain agent_uri (another origin, so CORS), the
 * CIS-8 registrations of its signing keys, and the hosted check-badge. They are the CLI's own: the
 * registry reader with its module-ref check and retries (agentReads.ts), the SSRF-safe card fetch
 * with retries (liveCards.ts) and the hosted check-badge (hostedBadge.ts), each bounded by the
 * deadline the caller passes. Inside this repository only, like `opentab/browser`: the published
 * package exports no library entry points.
 */
export { CARD_RETRY, fetchCard } from './liveCards.js';
export { createTestnetGrpcClient } from '@opentab/registry';
export type { AgentRegistryReader, CardResult } from './verify/agents.js';
export { NodeAgentRegistry } from './verify/agentReads.js';
export { type ListedAgent, listedAgents } from './verify/agentList.js';
export { CHECK_BADGE_RETRY, type HostedBadgeVerdict, hostedCheckBadge } from './verify/hostedBadge.js';
export { HostedUnavailableError, hostedUnavailable } from './verify/hostedVerdict.js';
