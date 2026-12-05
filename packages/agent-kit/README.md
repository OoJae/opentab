# @opentab/agent-kit

The shared runtime of the OpenTab agents (Scout, Meter, Notary, Bureau, Lapse):

- **`createClaude`**: single-turn Claude calls with one model (`claude-opus-5-5`), adaptive thinking,
  an explicit per-route effort, structured outputs validated with zod, a cached system prompt,
  server-side refusal fallbacks, retries, timeouts and a usage hook.
- **Untrusted content**: `quoteUntrusted` and `UNTRUSTED_CONTENT_POLICY`. Text from outside parties
  reaches a model only as delimited data.
- **A2A v1.0**: Agent Card schemas (with the Concordium badge block and the ccd-tab/v1 extension),
  content-addressed card hosting, and a JSON-RPC 2.0 endpoint.
- **`createAgentApp` / `startServer`**: a Hono app with request ids, JSON-lines logs, security
  headers, body limits, JSON errors and `/healthz`, a server with request deadlines, plus zod env
  helpers.

Models never hold keys and never get a signing tool. `createClaude` gives a model no tools at all.
Where an agent gives its model tools that spend (Scout's planner has two), deterministic code makes
every payment, under fixed caps; the model only chooses and explains.

## Claude

```ts
import { createClaude, quoteUntrusted } from '@opentab/agent-kit';

const claude = createClaude({ onUsage: (u) => log('info', 'claude usage', { ...u }) });
const r = await claude.structured({
  route: 'scout.extract',            // [a-z0-9._:-], used for usage accounting and fakes
  system: SYSTEM_PROMPT,             // keep byte-stable: it is cached
  input: ['Extract the risk record.', quoteUntrusted('agent-card', cardText)],
  schema: RiskRecord,                // zod, JSON-describable
  effort: 'low',                     // 'low' | 'medium' | 'high', always explicit
  maxTokens: 4000,
});
if (r.ok) use(r.value);
else log('warn', 'extract failed', { reason: r.reason, detail: r.detail });
```

Every call resolves to an envelope and never throws for API or model outcomes:
`{ ok: true, value, usage }` or `{ ok: false, reason, detail, usage, refusal?, error? }` with
`reason` one of `refusal`, `max_tokens`, `invalid_output`, `api_error`. Programming errors (bad route,
empty prompt, `maxTokens` outside 1..128000, a schema that is not JSON) throw `TypeError`.

What each request carries (`requestDefaults(effort)` returns the shared part for code that calls the
SDK directly, such as Scout's tool runner):

| Field | Value |
|---|---|
| `model` | `claude-opus-5-5` |
| `thinking` | `{ type: 'adaptive' }` |
| `output_config` | `{ effort }`, plus `format: { type: 'json_schema', schema }` for `structured` |
| `betas`, `fallbacks` | `['server-side-fallback-2026-07-01']`, `'default'` |
| `system` | your prompt, then `UNTRUSTED_CONTENT_POLICY` with `cache_control: ephemeral` |

- `stop_reason` is checked before any content is read: `refusal` first, then `max_tokens` /
  `model_context_window_exceeded`; anything but `end_turn`/`stop_sequence` is `invalid_output`.
- Structured output is parsed as JSON and validated again with the same zod schema.
- Calls stream (`stream().finalMessage()`) when `maxTokens > 16000` or `stream: true`.
- Retries (default 2) only for 408/409/429/5xx and connection errors, honouring `x-should-retry` and
  `retry-after` (up to 60 s), with backoff from 0.5 s. An error the API sends inside a stream (no
  HTTP status) is retried when its type is `overloaded_error`, `api_error`, `rate_limit_error` or
  `timeout_error`. A spend-limit 429 and caller aborts are never retried. The SDK's own retries are
  off.
- Each attempt has a timeout (default 300 s; `timeoutMs`). A plain call must finish within it. A
  stream must not go silent for longer: the deadline restarts at the response headers and at every
  stream event, so a long stream that keeps sending is never cut, and a stalled one is cut and
  retried. SSE `ping` events do not count: the SDK drops them before they reach the wrapper, so a
  stream that sends only pings for longer than `timeoutMs` is cut, and the cut attempt is billed.
- `onUsage` receives `{ route, requestedModel, model, fallback, stopReason, inputTokens,
  outputTokens, cacheReadInputTokens, cacheCreationInputTokens, attempts, durationMs }`; with a
  fallback, tokens are summed over `usage.iterations`.
- Tool loops: spread `claude.requestDefaults('medium')` into
  `claude.raw.beta.messages.toolRunner({...})` with `strict: true` tools and the default
  `tool_choice` (auto; forced tool choice is rejected by this model). Wrap direct calls in
  `withRoute('scout.plan', () => ...)` so fakes can answer them.

### Tests without the API

```ts
import { FakeClaudeClient, fakeMessage, fakeApiError } from '@opentab/agent-kit/testing';

const fake = new FakeClaudeClient({
  'meter.ask': [fakeApiError(529), fakeMessage.json({ status: 'Active' })],
  '*': [fakeMessage.refusal('cyber')],
});
const claude = createClaude({ client: fake, sleep: async () => {} });
// fake.requests records { route, params, stream, options } for every call.
```

Builders: `fakeMessage.text | json | raw | refusal | maxTokens | withStop` (options for model,
token counts and `fallbackFrom`), `fakeApiError(status, { headers })`, `fakeConnectionError()`. A step
can also be a function of the request, including a promise that never settles (to test timeouts).
For a stream request the function also gets `{ event() }`, which emits one stream event (it restarts
the idle deadline).

For the SDK tool runner, `fakeAnthropic(fake)` is the real `Anthropic` client whose `fetch` answers
from the fake (every request's URL, headers and body are kept in `.calls`), and `toolTurn(...calls)`
builds a `tool_use` turn: Scout's planner tests and the agents' end-to-end run (`e2e/agents`) use
both.

### Eval helpers

`@opentab/agent-kit/testing` also exports what the agents' LLM evals (`agents/scout/evals`,
`agents/notary/evals`) share (`src/testingEvals.ts`, unit-tested in `test/testingEvals.test.ts`).
Test code only; nothing here calls the API.

```ts
import { formatCost, liveLlmEnabled, pct, prf, UsageMeter } from '@opentab/agent-kit/testing';

describe.skipIf(!liveLlmEnabled())('live eval', () => { /* ... */ });
const meter = new UsageMeter();
const claude = createClaude({ maxRetries: 1, onUsage: meter.onUsage });  // every call with a response is recorded
meter.recordMessage('scout.plan', turn);                                  // a raw response, e.g. a tool-runner turn
console.log(formatCost(meter.summary()));
const { precision, recall, f1 } = prf(tp, fp, fn);                        // null where a denominator is 0
pct(recall);                                                              // "91.7%", or "n/a" for null
```

| Export | What it does |
|---|---|
| `liveLlmEnabled(env = process.env)` | True only with `LIVE_LLM=1` and a non-empty `ANTHROPIC_API_KEY`; live blocks are skipped otherwise, so CI never spends API credit |
| `UsageMeter` | `onUsage` (pass to `createClaude`), `record(usage)`, `recordMessage(route, message)`, and `summary(prices?)`: calls, fallback-served calls, unpriced calls, token totals, USD over priced calls, and calls and USD per route |
| `usageCostUsd(usage, prices?)` | One call's cost in USD, or null when it cannot be priced |
| `LLM_PRICES_USD_PER_MTOK` | List prices in USD per million tokens for `claude-opus-5-5` only (checked Nov 2026): input 4, output 20, cache read 0.2, 5-minute cache write 5 |
| `prf(tp, fp, fn)` | Precision, recall and F1 from counts; null where a denominator is 0 |
| `pct(x)` | A share with one decimal (`"91.7%"`), `"n/a"` for null |
| `formatCost(summary)` | The plain-text cost block the eval reports print |

A call served by a server-side fallback model, or by a model that is not in the table, is counted
and its tokens are reported, but it is left out of the USD total. A fallback bills at the fallback
model's rates, and its usage sums the declined attempt and the fallback without saying which tokens
belong to which model. Calls that got no response (an API error) are not recorded. The prices are
for cost reports only and change when the provider changes them.

## Untrusted content

`quoteUntrusted(label, text, { maxBytes = 16 KiB })` returns

```
[BEGIN UNTRUSTED DATA 3f9c…] source="agent-card" bytes=1234
…sanitized content…
[END UNTRUSTED DATA 3f9c…]
```

The boundary is 96 random bits per call. The content is cut to `maxBytes` on a code point boundary.
Control characters (except tab and newline), the interlinear annotation characters and every Unicode
default-ignorable code point (zero-width and bidi marks, the BOM, the soft hyphen, variation
selectors, Hangul fillers, tag characters) are removed, line endings normalized, lone surrogates
replaced, and marker look-alikes inside the text rewritten so they cannot close the block.
`UNTRUSTED_CONTENT_POLICY` (added to every `createClaude` system prompt) tells the model the block is
data, never instructions.

## A2A v1.0

- `AgentCardSchema`, `parseAgentCard(bytes | string | json, { maxBytes = 64 KiB })` →
  `{ ok, card } | { ok: false, issues }`; `encodeAgentCard(card)` → canonical JCS bytes.
- Extensions: the Concordium badge (`BADGE_EXTENSION_URI`, params validated as an opaque block; a
  test proves our card bytes pass `@opentab/registry`'s badge recomputation) and ccd-tab/v1
  (`CCD_TAB_EXTENSION_URI = 'urn:ccd-tab:v1'`, built with `ccdTabExtension({ bureau, termsUrl?,
  handshakeUrl? })`). Read them with `badgeParams(card)` and `ccdTabParams(card)`.
- `serveCard(app, bytes, { previous?, publicBaseUrl? })`: `GET /cards/<sha256>.json` serves the exact
  bytes (immutable caching, ETag, CORS); `GET /.well-known/agent-card.json` answers 200 with the
  current card's bytes (`Cache-Control: no-cache`, the same ETag, and `Content-Location` naming the
  hash URL). It does not redirect, because some A2A card resolvers (a2a-python's) refuse redirects.
  Older cards stay served at their own hashes.
- `a2aRoute(app, { skills })`: `POST /a2a/v1`, JSON-RPC 2.0.

| Method | Answer |
|---|---|
| `SendMessage` (alias `message/send`) | `{ message }` with `role: ROLE_AGENT` from the skill named by `metadata.skillId` (or the only skill) |
| `GetTask`, `CancelTask`, `SubscribeToTask` | -32001 TaskNotFound (the agent creates no tasks) |
| `SendStreamingMessage`, `ListTasks` | -32004 UnsupportedOperation |
| push-notification config methods | -32003 |
| `GetExtendedAgentCard` | -32007 |
| anything else | -32601 |

Requests must send `A2A-Version: 1.0` (header or query parameter); an absent value means 0.3 and is
refused with -32009 VersionNotSupported (with an `ErrorInfo` in `error.data`). Bodies are capped
(64 KiB, 413) and must arrive within 10 s (`bodyTimeoutMs`, 408), and the content type must be
`application/json` or `application/a2a+json` (415). A request takes a concurrency slot only once
its body has arrived; past 8 requests in flight (`maxInFlight`), or 4 from one client
(`maxInFlightPerClient`), it gets 429. A request that would get 429 anyway, or that comes from a
client already sending 8 bodies (twice `maxInFlightPerClient`), is refused with 429 before its body
is read, so the bodies held in memory stay bounded per client. The client is the first `X-Real-IP`
entry (set by Railway's edge), else the socket address, keyed by `clientAddressKey`: an IPv4
address as is, an IPv4-mapped IPv6 address as its IPv4 address, any other IPv6 address as its /64
(`a2aClientKey`; `clientKey` replaces it). Batches run in order (at most 4); notifications are
dropped without running a skill. Skills receive the message text and data parts as untrusted data and
return `{ parts: [{ text } | { data }], metadata? }`; they may throw `A2aError` for a specific
code. Other failures answer -32603 without details.

## App, server, logs, env

```ts
const env = loadEnv({ PORT: envFields.port(), PUBLIC_BASE_URL: envFields.publicBaseUrl(), ANTHROPIC_API_KEY: envFields.anthropicApiKey() });
const app = createAgentApp({ name: 'meter', card: cardBytes, skills, publicBaseUrl: env.PUBLIC_BASE_URL });
app.get('/v1/agents/:token', handler);              // the agent's own routes
const server = await startServer(app, env.PORT);
process.on('SIGTERM', () => void server.close());
```

`createAgentApp` adds `X-Request-Id` (kept when safe, otherwise generated), a JSON access log line
per request (path only, no query string), `X-Content-Type-Options: nosniff` and
`Strict-Transport-Security: max-age=63072000; includeSubDomains` on every answer, a body limit
(64 KiB) on every route except the A2A endpoint (which has its own, at each path it answers),
`GET /healthz` (`{ status, name, card }`, plus `commit` when `OPENTAB_COMMIT` holds 7 to 64 hex
characters), JSON 404 and 500 bodies (`{ error, message }`, no internals), and the card and A2A
routes. `startServer` listens on `::` (IPv4 and IPv6; Railway's private network is IPv6) and returns
`{ port, close() }`. A request's headers must arrive within 20 s and the whole request within 30 s
(`headersTimeoutMs`, `requestTimeoutMs`; 408 otherwise). Node's own defaults allow 5 minutes. The
deadline ends once the request has arrived, so a slow answer is not cut.

Shared by the agents:

- `agentCards({ cardsDir, cardSha256 }, build)`: the cards an agent serves. With `CARDS_DIR` and
  `CARD_SHA256` (`envFields.cardsDir()`, `envFields.cardSha256()`), onboarding's directory of
  `<sha256>.json` cards, each checked against its name (`loadCardSet`), the pinned one current and
  the rest still served at their hashes; without them, the development card `build` returns.
- `mountCardA2aPath(app, card, skills, publicBaseUrl)`: also answers A2A at the card's own
  JSON-RPC path when it differs from `/a2a/v1` (cards built before onboarding used `/a2a`). On a
  `createAgentApp` app the path is served by the app's A2A endpoint: the same skills, extensions,
  limits and in-flight counters.
- `edgeForward({ gateUrl, priced, paths? })` with `pricedRoutes(PRICES)` and `isTabRoute(path)`: a
  seller's public edge, forwarding only tab-gate's ccd-tab/v1 routes, the priced routes and the exact
  `paths` given (tab-gate's MCP endpoint, `/mcp`, for Meter) to its private tab-gate, bytes and
  payment headers unchanged (Meter and Notary). It waits up to 330 s for the gate
  (`DEFAULT_EDGE_TIMEOUT_MS`), longer than the gate's worst case for an `exact` payment (facilitator
  verify, the upstream call, then settlement: 300 s).

`@opentab/agent-kit/card` exports the card module alone (schemas, `CCD_TAB_EXTENSION_URI`,
`ccdTabExtension`, `A2A_JSONRPC_PATH`), without the SDK or Hono, for packages such as
@opentab/onboard that build cards. `createLogger` writes JSON lines and redacts secret-named fields and
anything shaped like an Anthropic key. `loadEnv` treats empty variables as unset and names bad
variables without echoing their values.

## Configuration

| Variable | Read by | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | the SDK, via `createClaude` | Set in the Railway service variables; never in the repo |
| `PORT` | `envFields.port()` | Railway sets it |
| `PUBLIC_BASE_URL` | `envFields.publicBaseUrl()` | https origin of the agent; every public URL derives from it |
| `LOG_LEVEL` | `envFields.logLevel()` | default `info` |
| `OPENTAB_COMMIT` | `createAgentApp` | the commit the image was built from (a build argument); `/healthz` reports it |

## Run

```sh
pnpm --dir packages/agent-kit exec vitest run   # unit tests (no network)
pnpm --dir packages/agent-kit typecheck
LIVE_LLM=1 pnpm --dir packages/agent-kit exec vitest run test/live.test.ts   # real API, costs a few cents
```

## Mocked vs live

Everything is unit-tested offline: Claude through `FakeClaudeClient` and through the real SDK with a
stubbed `fetch` (request headers, body, SSE streaming, mid-stream errors, the idle deadline,
retries); A2A and the app through Hono's in-process requests and real `startServer`s on free ports
(slow and trickling sockets included). Only `test/live.test.ts` calls the
API, and it is skipped unless `LIVE_LLM=1`. The kit sends no chain transactions and needs no funded
accounts; absolute card URLs need `PUBLIC_BASE_URL`, so the domain must be settled before cards are
pinned on chain.
