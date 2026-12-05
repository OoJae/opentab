/**
 * @opentab/indexer: follows finalized testnet blocks, decodes CIS-8004, CIS-8 and tab_bureau events
 * into Postgres, and serves the standing API (API.md). `src/main.ts` is the process entry; these
 * exports let tests and tooling build the same pieces.
 */
export { type IndexerNodeClient, type RunningIndexer, startIndexer, type StartOptions } from './server.js';
export { createApp, type AppDeps } from './http/app.js';
export { EventHub, type EventHubOptions, formatSse } from './http/sse.js';
export { LiveTxBusyError, type LiveTxChain, liveTxChain, LiveTxLimitError, liveTxLookup, type LiveTxLookup, type LiveTxOptions } from './http/liveTx.js';
export { reviewWebhook, reviewWebhookBody } from './http/reviewWebhook.js';
export { loadConfig, type Config } from './config.js';
export { parseProvenance, type Provenance } from './provenance.js';
export { assertSearchPath, migrate, pgSql, pgliteSql, SCHEMA as INDEX_SCHEMA, SEARCH_PATH_OPTION, type Queryable, type Sql } from './db/sql.js';
export { GrpcChain, normalizeSummary } from './chain/grpc.js';
export { Backoff, RetryingChain } from './chain/retry.js';
export {
  ChainCompatError,
  type ChainPort,
  type ContractRef,
  InvokeRejectedError,
  type RawTx,
  rawTxFromJson,
  rawTxToJson,
  type WatchedContracts,
} from './chain/types.js';
export { BureauReader, Cis8Reader } from './bureau/reader.js';
export { formatStandingKey, parseStandingKey } from './bureau/views.js';
export { decodeTx, EventDecodeError } from './ingest/decode.js';
export { Follower, type FollowerOptions, type FollowerStatus } from './ingest/follower.js';
export { Cis8004Bootstrap } from './ingest/bootstrap.js';
export { BlockLocator, Cis8Backfill } from './ingest/cis8Backfill.js';
export { HostedIndexerClient, type HostedIndexerPort } from './hosted/indexerApi.js';
export { explain, explainFacts, formatCcd, type StandingFacts } from './standing/explain.js';
export { ANCHOR_TAG, anchorPayload, standingRoot, type StandingRecord } from './standing/root.js';
export { AnchorScheduler, type AnchorSigner, type PreparedAnchor } from './standing/anchor.js';
export { PaidCallScraper, parsePrometheus } from './metrics/prometheus.js';
export { ledger, metricsSummary, type MetricsConfig } from './metrics/summary.js';
export { BadgeWorker, type BadgePort } from './badges/worker.js';
