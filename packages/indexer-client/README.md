# @opentab/indexer-client

Browser-safe client for the OpenTab indexer / standing API (`services/indexer/API.md`): zod
schemas for every response, their TypeScript types, a typed fetch client, an SSE helper and the
client-address rule the indexer and the Bureau key their per-client limits on. It depends on zod only and uses the global `fetch`, `AbortSignal`, `URL`, `TextDecoder` and streams, so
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
await indexer.requestReview({ key, reason: '…', contact: '…' });               // { reviewId } or { reviewId, existing: true }
await indexer.reviewStatus(reviewId);                                          // { status, txHash }
// A service calling for one of its own clients passes the client's address on (X-Forwarded-For):
await indexer.standing(key, { forwardedFor: '203.0.113.7' });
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
  `status` (0 without a response), `code` (the server's snake_case code, or `invalid_response`,
  `http_error`, `timeout`, `network_error`) and `retryAfterMs` (the server's `Retry-After` in
  milliseconds on a 429 or 503, else null), so a caller can wait as long as the server asks.
- `standing`, `explain`, `requestReview` and `reviewStatus` take `{ forwardedFor }`: an IP address
  (anything else throws `TypeError`), sent as `X-Forwarded-For`. The indexer believes it only on a
  call that reached it without passing Railway's public edge (see below).
- Path segments are encoded; `.` and `..` are refused.
- `subscribeIndexerEvents` reconnects with exponential backoff (honouring the server's `retry:`),
  resumes with `Last-Event-ID`, validates each message, and bounds each line and event to
  `maxEventBytes` (default 64 KiB). `SseParser` and `parseStreamEvent` are exported for custom
  transports.

`clientAddress(header, socket, mode)` returns the key a request's per-client limits use, the
client's address (to pass on) and whether the call came over Railway's private network:

- `railway`: Railway's public edge sets `X-Real-IP` to the client's address and replaces any copy
  the client sent, while its `X-Forwarded-For` handling varies (sometimes appended, sometimes
  stripped). The key is `X-Real-IP`, else the leftmost `X-Forwarded-For` entry. A request with
  neither came over the private network from another service; it is keyed `private:<caller's
  whole address>` (services there may share a /64) and the indexer gives it a limit of its own. Public clients cannot reach that class, because the
  edge always sets `X-Real-IP`.
- `last-hop`: behind a proxy that writes `X-Forwarded-For` itself (Caddy's
  `header_up X-Forwarded-For {remote_host}`): the last entry, else the socket address.
- `off`: the socket address only.

Public IPv6 clients are keyed on their /64; IPv4-mapped IPv6 counts as IPv4. `proxyModeOf(TRUST_PROXY,
env, unset)` reads `railway`, `last-hop`, `false`/`0` (off) and `true`/`1` (railway when Railway's
own `RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PRIVATE_DOMAIN` is set, else last-hop).

Schemas: `agentSummarySchema`, `agentDetailSchema`, `agentEventSchema`, `badgeResultSchema`,
`cis8KeySchema`, `ownerRowSchema`, `walletHistorySchema`, `bureauEventSchema`,
`sellerRecordSchema`/`lineRecordSchema`/`tabRecordSchema` (with the view schemas),
`bureauModuleSchema` and `bureauModuleEntrySchema`,
`standingSchema`, `explainSchema`, `reviewRequestSchema`, `reviewAcceptedSchema`, `reviewStatusSchema`, `txDetailSchema`,
`metricsSchema`, `metricsSummarySchema`, `ledgerSchema` (three `ledgerLineSchema` lines, each with
at most `LEDGER_LINE_MAX_HASHES` hashes and their `txCount`), `anchorsSchema`, `healthSchema`, the SSE
event schemas, `pageSchema(item)`, and the scalars (`decimalSchema`, `ratioSchema`, `hexSchema`,
`hash32Schema`, `accountSchema`, `contractSchema`, `isoTimeSchema`, `standingKeySchema`).

## Configuration

Nothing but the base URL, which comes from the caller's configuration (for example `INDEXER_URL`);
tests and examples use `https://indexer.opentab.example`.

## Tests

`pnpm --dir packages/indexer-client exec vitest run`: schemas, the client against fake fetches
(URLs, errors, `Retry-After`, forwarded addresses, size and time limits), the client-address rule
(each proxy mode, IPv6 /64 keys, spoofing attempts), the SSE parser (every line ending, chunk splits, limits) and
the subscription (reconnect, Last-Event-ID, resync, abort). No network.
