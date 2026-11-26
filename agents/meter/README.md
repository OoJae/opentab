# Meter

A seller agent: decoded Concordium Agent Registry data, sold per call on OpenTab tabs behind
`services/tab-gate`. The data path is deterministic. One paid route, `ask`, uses Claude to turn a
question into a validated query, which then runs through the same code as the other routes.

## Shape

One process, two listeners:

| Listener | Serves | Exposure |
|---|---|---|
| `PORT` (public app) | `GET /healthz`, `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` (302), `POST /a2a/v1` (and the card's own A2A path), free `GET /v1/catalog`; everything else goes through the **edge** to tab-gate | public origin (`PUBLIC_BASE_URL`) |
| `API_PORT` (paid API) | the routes below | private network only: tab-gate's `UPSTREAM_URL` |

Why an edge: the registered card puts the handshake, terms, A2A and the API on one origin, and
tab-gate answers unpriced routes with 404. So the public app serves the free routes itself and
forwards only tab-gate's ccd-tab/v1 routes (`/.well-known/ccd-tab/{handshake,terms}`,
`/tab/:id`, `/tab/:id/close`), its MCP endpoint (`POST /mcp`, below) and priced routes to `TAB_GATE_URL`. Bytes, path, query and payment
headers pass unchanged (receipts hash them); tab-gate's `/metrics` stays private. The paid API
has no authentication of its own: never publish `API_PORT`. The edge, the card directory loader
and the card-path A2A alias are shared with Notary from @opentab/agent-kit (`edgeForward`,
`agentCards`, `mountCardA2aPath`). On Railway, tab-gate's `PRICES` is `METER_PRICES` itself
(`infra/railway/topology.ts`).

## Paid API (tab-gate `PRICES`)

`METER_PRICES` = `{"GET /v1/*": "5000", "POST /v1/ask": "3000000"}`: the table the seller
policy's `price_schedule_hash` was registered with (`scripts/testnet/register-agents.ts`). Set
tab-gate's `PRICES` to `meterPricesJson()`.

| Route | Price | Answer |
|---|---|---|
| `GET /v1/agents?status=&owner=&limit=(≤500)&cursor=` | 0.005 CCD | `{ source: 'indexer', items: AgentSummary[], next }`: Active lists, lists by owner |
| `GET /v1/agents/:token` | 0.005 CCD; 0 for the registry fallback | `{ source: 'indexer', agent: AgentDetail }` (history and keys), or `{ source: 'registry', agent: ChainAgent }` when the indexer is down |
| `GET /v1/agents/:token/wallet-history` | 0.005 CCD | `{ source, token, items: { wallet, txHash, at }[] }` |
| `GET /v1/agents/:token/badge` | 0.005 CCD | `{ token, badge: BadgeResult \| null, hosted: BadgeResult \| null }` |
| `GET /v1/cis8/keys?owner=&namespace=&status=&limit=&cursor=` | 0.005 CCD | `{ source: 'indexer', items: Cis8Key[], next }` |
| `GET /v1/cis8/keys/:namespace/:keyId?keyType=ed25519` | 0.005 CCD | `{ source, key }` (exact ExternalKeyId; registry fallback) |
| `GET /v1/check?token=&payTo=` | 0.005 CCD | `CheckResult`: `ok` only if the agent is Active, `payTo` is its current agentWallet (re-read on chain before an `ok` from a cached badge) and not its owner, its badge is valid for that wallet and its owner account is not flagged; `reasons[]` otherwise |
| `POST /v1/ask` `{ question }` (3..1000 chars, at least one letter) | 3 CCD | `{ query, result }` |

**Without a tab**, every paid route takes one x402 `exact` CCD payment per call of
`METER_EXACT_PRICE_MICROCCD` = 25 CCD (tab-gate has one exact price for all routes; the catalog's
`exact`). Spec §4 asks for at least the €0.05 equivalent, which keeps the sponsored transfer's fee
(about €0.013, paid by the facilitator's sponsor; the facilitator enforces no amount itself) a
small share of the payment. At the testnet chain's `microGTUPerEuro` on 25 Nov 2026 (418.37 CCD
per EUR) the floor is 20.92 CCD; 25 CCD stays above it while the rate is under 500 CCD per EUR (it
was 462 on 4 Nov), and tab-gate logs a warning at start when the price is under the floor at the
current rate. 25 CCD is also the most an exact payment may cost by default in `@opentab/client` and
in Scout, so default buyers can pay it. A tab call costs 0.005 CCD: exact is for a one-off call.
Exact prices are not in the seller policy's `price_schedule_hash`, so a change needs no new
`registerSeller`.

Types are the indexer contract's (`@opentab/indexer-client`). Every input is parsed strictly
(unknown query parameters are a 400). tab-gate charges an answer only when its status is below
400, so 400, 404, 422 and 503 answers cost nothing:

- `400 bad_request`, `404 not_found`, `413 payload_too_large`, `415`;
- `503 data_unavailable`: the indexer (and, for single lookups, the chain fallback) could not answer;
- `ask`: `422 ask_refused` (`stop_reason: "refusal"`), `422 ask_unanswerable` (invalid or truncated
  model output), `422 unsupported_question`, `503 llm_unavailable`, `503 ask_unavailable` (no key);
  and from the public edge, `429 rate_limited` and `400 malformed_payment` (a payment header that
  names no buyer; below), which never reach tab-gate.

One `200` is not charged either: an agent record from the **registry fallback**. When the indexer
cannot answer a single agent lookup (down, or still busy after six attempts: 429 and 503 are retried
with waits of 0.25 s doubling to 8 s), `GET /v1/agents/:token` answers the current CIS-8004 record
read on chain, `{ source: 'registry', agent: ChainAgent }`. It has no history and no keys, which is
what the route sells, and a buyer that needs them (Scout reports it as `registry_fallback`) cannot
use it. So the paid API marks that answer, and an `ask` whose result is one, with
`ccd-tab-charge: 0` (tab-gate's upstream-stated charge, `services/tab-gate/README.md`): a tab call
is receipted at 0, an exact payment is not settled, and tab-gate removes the header. On 25 Nov
2026, before this and before the busy-indexer backoff, 50 of 950 paid calls were such answers and
were charged. Other answers that use the fallback are charged as usual, because they answer what
was asked: `GET /v1/cis8/keys/:namespace/:keyId` (the owner and status of one exact key) and
`GET /v1/check` (decided from the current record).

### ask

One Messages API call per request through `@opentab/agent-kit`'s `createClaude`:
`claude-opus-5-5`, adaptive thinking, `output_config.effort: "low"`, structured outputs
(`output_config.format` from the zod schema `AskOutput`), server-side fallbacks (`fallbacks:
"default"`), a cached system prompt, and `stop_reason` checked before content. The output is one
`Query`, a closed discriminated union of Meter's reads (`agents`, `agent`, `walletHistory`,
`badge`, `cis8Keys`, `cis8Key`, `check`, `unsupported`). It is validated again with the same zod
schema and run by `runQuery`. The question reaches the model only inside a quoted untrusted-data
block; the model has no tools.

Uncharged answers (400 and above) still cost a model call, so `ask` refuses what it can before one:

- **Pre-checks** (400 `bad_request`, no model call): the question needs at least 3 visible
  characters (invisible format and control characters do not count) and at least one letter.
- **Recent questions** (`AskService`, 1000 questions for 10 minutes): the question as displayed
  (invisible characters removed, NFKC, spacing collapsed; case kept, since account addresses are
  case-sensitive) is looked up first. A hit reuses the model's query (run again against current
  data) or its refusal, invalid output or `unsupported` verdict. API errors are not kept.
  Concurrent identical questions share one model call.
- **Per-buyer limit** (`src/askLimit.ts`, at the public edge): each tab (`tab:<id>`, from the
  voucher in `PAYMENT-SIGNATURE`) and each exact payer (`payer:<account>`, the sponsored
  transaction's sender; all aliases of an account count as one payer, named by its alias whose last
  three bytes are zero) may make `ASK_BURST` (10) model calls at once, then
  `ASK_LIMIT_PER_MINUTE` (6) per minute. Beyond that the edge answers
  `429 rate_limited` with `Retry-After` and `retryAfterSeconds`, before tab-gate: the voucher or
  exact payment is not used, nothing is charged, and the buyer's client rewinds its lane. Only
  answers that called the model count: the paid API marks them with `x-meter-model-call`, which the
  edge counts and removes. The edge reads the payment header unverified, but nothing reaches the
  model unless tab-gate verified that header (it refuses a `tabId` that disagrees with the signed
  voucher, and the facilitator checks the exact sender's signature). So a forged header cannot use
  up another buyer's budget. The edge fails closed: an `ask` whose `PAYMENT-SIGNATURE` names no tab
  or exact payer it can read is refused `400 malformed_payment` ("nothing was charged") and never
  reaches tab-gate, as over MCP below; one without the header goes on to tab-gate's 402 offer, which
  calls no model. `payerOf` reads a header as tab-gate's exact and tab decoders do, so every payment
  tab-gate could serve names its buyer (`test/askLimit.test.ts` checks it against both decoders:
  an exact payment's base64 may be unpadded, a tab payment's may not). A payment in a scheme other
  than `batch-settlement` or `exact` names no buyer unless its payload carries a `tabId`, so the
  edge answers it `400` without the `PAYMENT-REQUIRED` offer that tab-gate's
  `402 unsupported_scheme` would carry; Meter offers only those two schemes, and an unpaid call gets
  the offer. Cached answers and pre-check refusals are not counted. Calls already in flight when a
  budget runs out are still served and counted, at most one per lane of a tab, and the next call
  waits longer. A buyer with many tabs or payer accounts gets a budget for each: the
  limit bounds one buyer's rate, not the total. The workspace spend limit in the Claude Console
  (`infra/railway/README.md`) remains the overall bound.

### MCP

The paid routes are also MCP tools, at `POST https://<meter origin>/mcp` (Streamable HTTP,
stateless). The edge forwards `/mcp` to tab-gate, which serves it with `MCP_TOOLS` =
`meterMcpToolsJson()` (`src/mcp.ts`) and runs each call through the same voucher and exact payment
checks, receipts and store as the HTTP route it maps to (`services/tab-gate/README.md`, spec §4.1).
`tools/list` is free; the free catalog stays `GET /v1/catalog`.

| Tool | Route | Price |
|---|---|---|
| `meter_list_agents` | `GET /v1/agents` (`status`, `owner`, `limit`, `cursor`) | 0.005 CCD |
| `meter_agent` | `GET /v1/agents/{token}` | 0.005 CCD; 0 for the registry fallback |
| `meter_wallet_history` | `GET /v1/agents/{token}/wallet-history` | 0.005 CCD |
| `meter_badge` | `GET /v1/agents/{token}/badge` | 0.005 CCD |
| `meter_list_keys` | `GET /v1/cis8/keys` (`owner`, `namespace`, `status`, `limit`, `cursor`) | 0.005 CCD |
| `meter_key` | `GET /v1/cis8/keys/{namespace}/{keyId}` (`keyType`) | 0.005 CCD |
| `meter_check` | `GET /v1/check` (`token`, `payTo`) | 0.005 CCD |
| `meter_ask` | `POST /v1/ask` (`question`) | 3 CCD |

Without a tab, a call takes one exact payment of 25 CCD in `_meta["x402/payment"]`, as over HTTP. A
buyer adds Meter to an MCP host with `@opentab/mcp`'s proxy (`packages/mcp/README.md`).

The per-buyer `ask` limit applies to `meter_ask` over MCP too: the edge reads the buyer from the
JSON-RPC body (`params._meta["x402/payment"]`, `src/mcpEdge.ts`) and answers `429 rate_limited`
before tab-gate. It counts every paid `meter_ask` answer, cached ones included, because the
model-call mark stays inside tab-gate's MCP answer; a refused payment is never counted. The edge
fails closed: it answers `400` without forwarding a body that is not UTF-8 JSON, a JSON-RPC batch,
or a `meter_ask` whose payment names no tab or payer it can read. tab-gate pays only a
PaymentPayload object and passes it on as the very header the edge read, so every paid `meter_ask`
names its buyer to the edge.

### Badge cache

The decision is the local recomputation (`@opentab/registry` `recomputeBadge`: chain read,
SSRF-safe card fetch, card hash and badge checks), cached for `BADGE_TTL_MS`, with concurrent
lookups sharing one computation. The hosted check-badge is refreshed in the background at most
every 15 minutes per agent and not at all while the service's `Retry-After` runs. With
`REGISTRY_READS=off` the indexer's cached badge is served.

Each cached result keeps the agentWallet it was computed for. Before `/v1/check` (and `ask`'s
`check`) answers `ok` from a cached result, it re-reads `agent_wallet` on chain (CIS-8004
`agentOf`): when the wallet has changed, the cached badge is dropped and recomputed, and `payTo` is
compared with the wallet read on chain, so an agentWallet change inside `BADGE_TTL_MS` (or an
indexer that has not followed it yet) never answers `ok` with the old badge. A result computed for
the answer carries its own chain read, so no second read is made. When the chain cannot be read,
the check answers `503 data_unavailable` (uncharged), never `ok`. With `REGISTRY_READS=off` the
comparison uses the indexer's record.

## A2A

Skills `agent-history` and `ask` (the registered card's ids). Over A2A they are free and
deterministic: they answer with where and how to buy, never with paid data, and never call the
model.

With `TAB_GATE_URL` set, the same endpoint also answers the handshake's A2A binding (spec §5.1): a
`SendMessage` that activates `urn:ccd-tab:v1` (`A2A-Extensions` header) and carries a hello is
relayed to tab-gate's handshake route, where the responder runs, and its answer comes back as an
agent message. tab-gate answers it once its `HANDSHAKE_A2A_URL` names this endpoint. Because
agent-kit serves only the extensions a card declares, with `TAB_GATE_URL` set the served card must
list `urn:ccd-tab:v1` in `capabilities.extensions`, or Meter refuses to start ("extension
urn:ccd-tab:v1 is not declared in the agent card"); keep it in every re-pinned card.

## Configuration

See [.env.example](.env.example). `PORT` (8080), `API_PORT` (8081), `PUBLIC_BASE_URL`,
`TAB_GATE_URL`, `INDEXER_URL`, `BUREAU` (`<index,subindex>`), `CARDS_DIR` + `CARD_SHA256` (the
onboarded cards: every `<sha256>.json` in the directory is checked against its name and served;
without them an unbadged development card is built from config), `ANTHROPIC_API_KEY` (optional;
enables `ask`), `REGISTRY_READS` (on), `HOSTED_BADGE_REFRESH` (on), `BADGE_TTL_MS` (300000),
`ASK_LIMIT_PER_MINUTE` (6) and `ASK_BURST` (10) (the per-buyer `ask` limit), `GRPC_HOST`,
`GRPC_PORT`, `LOG_LEVEL`. Logs are JSON lines without secrets.

tab-gate for Meter: `UPSTREAM_URL=http://<meter private host>:<API_PORT>`,
`PUBLIC_URL=<PUBLIC_BASE_URL>`, `PRICES=<meterPricesJson()>`, `MCP_TOOLS=<meterMcpToolsJson()>`, `UPSTREAM_TIMEOUT_MS=60000` (an
`ask` makes one model call of at most 25 s per attempt, with one retry), and for buyers without a
tab `EXACT_PRICE_MICROCCD=<METER_EXACT_PRICE_MICROCCD>` (25 CCD, below).

## Run

```sh
pnpm --dir agents/meter start                                   # tsx src/main.ts
docker build -f agents/meter/Dockerfile -t opentab-meter .      # from the repo root
rtk proxy pnpm --dir agents/meter exec vitest run
pnpm --dir agents/meter typecheck
LIVE_LLM=1 rtk proxy pnpm --dir agents/meter exec vitest run test/live.test.ts   # spends API credit
```

## Mocked vs live

Tests use an in-memory data source, a scripted `FakeClaudeClient` and data: URI cards; nothing
calls the API, the chain or the hosted registry. `test/roundtrip.test.ts` runs a buyer `Tab`
(`@opentab/client`, keyd LocalSigners) through the public edge, the real tab-gate (seller engine,
SQLite receipts) and the paid API, with only the bureau faked: a 0.005 CCD data call, a 3 CCD `ask`, a
refused `ask` and a 404 receipted at 0, an `ask` over the per-tab limit answered 429 at the edge
(the lane goes on with the next paid call), and 12 concurrent calls over the lanes.
`test/mcpRoundtrip.test.ts` runs the same path over MCP: an MCP host → `@opentab/mcp`'s buyer proxy
→ the edge's `POST /mcp` → tab-gate's MCP endpoint → the paid API, one tab shared with HTTP calls.

## Needs the domain or funded testnet accounts

- `PUBLIC_BASE_URL` (the domain): the card's URLs and the terms/handshake URLs are pinned in the
  registered card.
- The registered seller (registerSeller with `METER_PRICES`' hash), tab-gate with keyd's seller key,
  and a live line and tab to be paid live.
- A deployed indexer at `INDEXER_URL`; `REGISTRY_READS` reads testnet gRPC; the hosted check-badge.
- `ANTHROPIC_API_KEY` in the host's secret store for `ask`.
