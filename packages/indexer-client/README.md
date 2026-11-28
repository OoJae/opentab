# @opentab/indexer-client

Browser-safe client for the OpenTab indexer / standing API (`services/indexer/API.md`): zod
schemas for every response, their TypeScript types, a typed fetch client and an SSE helper. It
depends on zod only and uses the global `fetch`, `AbortSignal`, `URL`, `TextDecoder` and streams, so
it runs unchanged in browsers and in Node.

## API

```ts
import { IndexerClient, IndexerApiError, subscribeIndexerEvents } from '@opentab/indexer-client';

const indexer = new IndexerClient({ baseUrl: process.env.INDEXER_URL!, timeoutMs: 10_000 });
const page = await indexer.agents({ status: 'Active', limit: 100 });          // Page<AgentSummary>
const more = await indexer.agents({ cursor: page.next ?? undefined });
const agent = await indexer.agent(1004n);                                      // AgentDetail
await indexer.walletHistory(1004n); await indexer.owners();
await indexer.cis8Keys({ namespace: 'ccdtab:session-v1' }); await indexer.cis8Key(ns, keyHex);
await indexer.seller(7n); await indexer.line(1n); await indexer.tab(1n);
await indexer.bureauModule();                                                  // live vs expected module, history
await indexer.bureauEvents({ since: '51039000', kind: 'DefaultReported' });
await indexer.standing(key); await indexer.explain(key);
await indexer.requestReview({ key, reason: '…', contact: '…' });               // { reviewId }
await indexer.tx(hash); await indexer.metricsSummary(); await indexer.ledger(); await indexer.anchors();
await indexer.health();                                                        // also on 503

const sub = subscribeIndexerEvents({
  baseUrl: process.env.INDEXER_URL!,
  onEvent: (e) => { if (e.type === 'resync') refetchEverything(); else handle(e); },
  onError: (err) => log(err.message),       // dropped connections, invalid messages
});
sub.close();
```

- Every response is parsed with its schema; a mismatch, a non-JSON body, a body over
  `maxResponseBytes` (default 4 MiB), a timeout or a network error throws `IndexerApiError` with
  `status` (0 without a response) and `code` (the server's snake_case code, or `invalid_response`,
  `http_error`, `timeout`, `network_error`).
- Path segments are encoded; `.` and `..` are refused.
- `subscribeIndexerEvents` reconnects with exponential backoff (honouring the server's `retry:`),
  resumes with `Last-Event-ID`, validates each message, and bounds each line and event to
  `maxEventBytes` (default 64 KiB). `SseParser` and `parseStreamEvent` are exported for custom
  transports.

Schemas: `agentSummarySchema`, `agentDetailSchema`, `agentEventSchema`, `badgeResultSchema`,
`cis8KeySchema`, `ownerRowSchema`, `walletHistorySchema`, `bureauEventSchema`,
`sellerRecordSchema`/`lineRecordSchema`/`tabRecordSchema` (with the view schemas),
`bureauModuleSchema` and `bureauModuleEntrySchema`,
`standingSchema`, `explainSchema`, `reviewRequestSchema`, `reviewAcceptedSchema`, `txDetailSchema`,
`metricsSchema`, `metricsSummarySchema`, `ledgerSchema` (three `ledgerLineSchema` lines, each with
at most `LEDGER_LINE_MAX_HASHES` hashes and their `txCount`), `anchorsSchema`, `healthSchema`, the SSE
event schemas, `pageSchema(item)`, and the scalars (`decimalSchema`, `ratioSchema`, `hexSchema`,
`hash32Schema`, `accountSchema`, `contractSchema`, `isoTimeSchema`, `standingKeySchema`).

## Configuration

Nothing but the base URL, which comes from the caller's configuration (for example `INDEXER_URL`);
tests and examples use `https://indexer.opentab.example`.

## Tests

`pnpm --dir packages/indexer-client exec vitest run`: schemas, the client against fake fetches
(URLs, errors, size and time limits), the SSE parser (every line ending, chunk splits, limits) and
the subscription (reconnect, Last-Event-ID, resync, abort). No network.
