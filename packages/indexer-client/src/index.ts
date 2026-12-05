/**
 * @opentab/indexer-client: zod schemas, types, a typed fetch client and an SSE helper for the
 * OpenTab indexer / standing API (services/indexer/API.md), and the client-address rule its
 * per-client limits use. Browser-safe: zod and fetch only.
 */
export * from './schemas.js';
export {
  type AgentQuery,
  type BureauEventQuery,
  type CallOptions,
  type Cis8KeyQuery,
  type FetchLike,
  IndexerApiError,
  IndexerClient,
  type IndexerClientOptions,
  type PageQuery,
} from './client.js';
export { type ClientAddress, clientAddress, type HeaderLookup, normalizeAddress, onRailway, type ProxyMode, proxyModeOf } from './clientAddress.js';
export { parseStreamEvent, type RawSseEvent, SseParser, type SubscribeOptions, type Subscription, subscribeIndexerEvents } from './sse.js';
