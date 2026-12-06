# Meter

A seller agent: decoded Concordium Agent Registry data, sold per call on OpenTab tabs behind
`services/tab-gate`. The data path is deterministic. One paid route, `ask`, uses Claude to turn a
question into a validated query, which then runs through the same code as the other routes.

## Shape

One process, two listeners:

| Listener | Serves | Exposure |
|---|---|---|
| `PORT` (public app) | `GET /healthz`, `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` (the current card, 200), `POST /a2a/v1` (and the card's own A2A path), free `GET /v1/catalog`; everything else goes through the **edge** to tab-gate | public origin (`PUBLIC_BASE_URL`) |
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
| `GET /v1/check?token=&payTo=` | 0.005 CCD | `CheckResult`: `ok` only if the agent is Active, `payTo` is its current agentWallet and not its owner (nor an alias of the owner), its badge is valid for that wallet and its owner account is not flagged, all decided on the agent's record on chain before an `ok`; `reasons[]` otherwise |
| `POST /v1/ask` `{ question }` (3..1000 chars, at least one letter) | 3 CCD | `{ query, result }` |

**Without a tab**, every paid route takes one x402 `exact` CCD payment per call of
`METER_EXACT_PRICE_MICROCCD` = 30 CCD (tab-gate has one exact price for all routes; the catalog's
`exact`). Spec §4 asks for at least the €0.05 equivalent, which keeps the sponsored transfer's fee
(about €0.013, paid by the facilitator's sponsor; the facilitator enforces no amount itself) a
small share of the payment. At the testnet chain's `microGTUPerEuro` on 6 Dec 2026 (525.74 CCD
per EUR) the floor is 26.29 CCD; 30 CCD stays above it while the rate is under 600 CCD per EUR (it
was 418.37 on 25 Nov and 462 on 4 Nov; the 25 CCD of 25 Nov held only up to 500), and tab-gate logs
a warning at start when the price is under the floor at the current rate. 30 CCD is also the most
an exact payment may cost by default in `@opentab/client` and in Scout, so default buyers can pay
it. A tab call costs 0.005 CCD: exact is for a one-off call. Exact prices are not in the seller
policy's `price_schedule_hash`, so a change needs no new `registerSeller`.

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
cannot answer a single agent lookup (down, or still busy: below), `GET /v1/agents/:token` answers the current CIS-8004 record
read on chain, `{ source: 'registry', agent: ChainAgent }`. It has no history and no keys, which is
what the route sells, and a buyer that needs them (Scout reports it as `registry_fallback`) cannot
use it. So the paid API marks that answer, and an `ask` whose result is one, with
`ccd-tab-charge: 0` (tab-gate's upstream-stated charge, `services/tab-gate/README.md`): a tab call
is receipted at 0, an exact payment is not settled, and tab-gate removes the header. On 25 Nov
2026, before this and before the busy-indexer backoff, 50 of 950 paid calls were such answers and
were charged. Other answers that use the fallback are charged as usual, because they answer what
was asked: `GET /v1/cis8/keys/:namespace/:keyId` (the owner and status of one exact key) and
`GET /v1/check` (decided from the current record).

**Indexer reads** (`src/data/indexer.ts`). The indexer limits each client to a fixed window per
minute, and every buyer's paid call reaches it from Meter as one client. So Meter spends few
requests on a burst: concurrent identical reads share one request, and an answer ("no such record"
included) is kept for 2 s, less than the indexer's own lag behind the chain; failures are not
kept. A busy answer (429, 503) is retried up to six times, waiting 0.25 s doubling to 8 s, or the
answer's `Retry-After` when that is longer, at most 20 s in all. A `Retry-After` that ends past
that budget ends the read at once (a single lookup then falls back to the chain) instead of asking
again inside the indexer's window. On 28 Nov 2026, before the shared reads and the cache, 80 of 400
burst calls for one agent got the registry fallback (`e2e/runs/2026-11-28-hosted-211449Z.md`).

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
  Concurrent identical questions share one model call. A question leaves memory once it is 10
  minutes old, asked again or not: expired entries are swept on every lookup and by a timer set
  for the oldest entry's expiry.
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

Without a tab, a call takes one exact payment of 30 CCD in `_meta["x402/payment"]`, as over HTTP. A
buyer adds Meter to an MCP host with `@opentab/mcp`'s proxy (`packages/mcp/README.md`).

Every tool is paid, so none is annotated `readOnlyHint` or `idempotentHint` true (all are
`destructiveHint: false`, `openWorldHint: true`): a host may skip its approval for a read-only
tool, or retry an idempotent one freely, and each call or retry spends from the buyer's tab.

The per-buyer `ask` limit applies to `meter_ask` over MCP too: the edge reads the buyer from the
JSON-RPC body (`params._meta["x402/payment"]`, `src/mcpEdge.ts`) and answers `429 rate_limited`
before tab-gate. The model-call mark stays inside tab-gate's MCP answer, so the edge counts what
the answer shows: every paid `meter_ask` answer, cached ones included, and every refusal by the
paid ask API itself once it read the question (`unsupported_question`, `ask_refused`,
`ask_unanswerable`, `llm_unavailable`, `not_found`, `data_unavailable`, with a status other than
402). tab-gate settles no exact payment for such a refusal and frees its nonce, so without the
count one signed exact payment could be sent again and again, each time a model call. A refusal by
the payment pipeline (a 402, bad arguments, a malformed or forged payment, a nonce or payment in
flight, the facilitator down) is never counted, so a payment naming another buyer cannot use up
that buyer's budget. The edge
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

Each cached result keeps the agentWallet and owner it was computed for. Before `/v1/check` (and
`ask`'s `check`) answers `ok`, it decides on the agent's record on chain (CIS-8004 `agentOf`): its
status, owner and agentWallet from one read, not the indexer's. A result computed for the answer
carries its own read; a cached one is read again. When the wallet or the owner account has changed
(the card's badge block names both), the cached badge is dropped and recomputed, and a
recomputation that still describes the previous record counts as no badge (`badge_unknown`);
`payTo` is compared with that wallet, `agent_revoked` and `wallet_is_owner` follow that status and
owner, and the standing read is that owner's. So a revocation, a transfer or an agentWallet change
inside `BADGE_TTL_MS`, or an indexer that has not followed it yet, never answers `ok` on a badge
computed for the previous record. Accounts are compared as accounts: a `payTo` that is an alias of the owner (the same first 29
bytes) is `wallet_is_owner`; `payTo` must be the agentWallet address itself. When the chain cannot
be read, the check answers `503 data_unavailable` (uncharged), never `ok`. With
`REGISTRY_READS=off` the indexer's record decides.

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
tab `EXACT_PRICE_MICROCCD=<METER_EXACT_PRICE_MICROCCD>` (30 CCD, above).

## Run

```sh
pnpm --dir agents/meter start                                   # tsx src/main.ts
docker build -f agents/meter/Dockerfile -t opentab-meter .      # from the repo root
pnpm --dir agents/meter exec vitest run
pnpm --dir agents/meter typecheck
LIVE_LLM=1 pnpm --dir agents/meter exec vitest run test/live.test.ts   # spends API credit
```

## Mocked vs live

Tests use an in-memory data source, a scripted `FakeClaudeClient` and data: URI cards; nothing
calls the API, the chain or the hosted registry. `test/roundtrip.test.ts` runs a buyer `Tab`
(`@opentab/client`, keyd LocalSigners) through the public edge, the real tab-gate (seller engine,
SQLite receipts) and the paid API, with only the bureau faked: a 0.005 CCD data call, a 3 CCD `ask`, a
refused `ask` and a 404 receipted at 0, an `ask` over the per-tab limit answered 429 at the edge
(the lane goes on with the next paid call), and 12 concurrent calls over the lanes.
`test/mcpRoundtrip.test.ts` runs the same path over MCP: an MCP host → `@opentab/mcp`'s buyer proxy
→ the edge's `POST /mcp` → tab-gate's MCP endpoint → the paid API, one tab shared with HTTP calls;
and one exact payment sent again with each `meter_ask` through tab-gate's exact path (a fake
facilitator), whose unsettled refusals use up the payer's ask budget.

## Proven on testnet (as of 29 Nov 2026)

- Paid data calls on a tab, settled by the buyer: Scout's tab 33 with Meter, 7,536 calls in eight
  `settleTab`s, and a burst of 400 calls on 16 lanes in 64.52 s (tab 46, one settlement of 1.6 CCD,
  [91a26f10…](https://ccdexplorer.io/testnet/transaction/91a26f101fd125162d653246ff88c213e6f02a0fa7a9008966b29369f0c0af70)).
  Record: [`e2e/runs/2026-11-28-hosted-211449Z.md`](../../e2e/runs/2026-11-28-hosted-211449Z.md).
- Meter's tab-gate proved a STAGED default from the buyer's own vouchers (`reportDefault` of tab 47,
  [fc24fa47…](https://ccdexplorer.io/testnet/transaction/fc24fa47f7da2df9b8f2531f1afc71a1137f640928e117bb728ac31f2e936777)),
  and the buyer cured it (`settleTab`,
  [7486c59f…](https://ccdexplorer.io/testnet/transaction/7486c59fdedd0dc0ca93a1cbe7dc3e2d149721fc0a0e26c7a925506e919a3e62)),
  in the same record.
- Live and read-only (`docs/decisions.md`, 26 Nov 2026): `POST /mcp` lists the 8 tools and refuses
  a batch; a `POST /v1/ask` with an unreadable payment gets `400 malformed_payment`, an unpaid one the
  402 offer.

Still open: no paid `ask` and no paid MCP tool call is in a recorded run yet.
