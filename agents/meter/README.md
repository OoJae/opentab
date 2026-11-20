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
`/tab/:id`, `/tab/:id/close`) and priced routes to `TAB_GATE_URL`. Bytes, path, query and payment
headers pass unchanged (receipts hash them); tab-gate's `/metrics` stays private. The paid API
has no authentication of its own: never publish `API_PORT`. The edge, the card directory loader
and the card-path A2A alias are shared with Notary from @opentab/agent-kit (`edgeForward`,
`agentCards`, `mountCardA2aPath`). On Railway, tab-gate's `PRICES` is `METER_PRICES` itself
(`infra/railway/topology.ts`).

## Paid API (tab-gate `PRICES`)

`METER_PRICES` = `{"GET /v1/*": "1000000", "POST /v1/ask": "3000000"}`: the table the seller
policy's `price_schedule_hash` was registered with (`scripts/testnet/register-agents.ts`). Set
tab-gate's `PRICES` to `meterPricesJson()`.

| Route | Price | Answer |
|---|---|---|
| `GET /v1/agents?status=&owner=&limit=(≤500)&cursor=` | 1 CCD | `{ source: 'indexer', items: AgentSummary[], next }`: Active lists, lists by owner |
| `GET /v1/agents/:token` | 1 CCD | `{ source: 'indexer', agent: AgentDetail }` (history and keys), or `{ source: 'registry', agent: ChainAgent }` when the indexer is down |
| `GET /v1/agents/:token/wallet-history` | 1 CCD | `{ source, token, items: { wallet, txHash, at }[] }` |
| `GET /v1/agents/:token/badge` | 1 CCD | `{ token, badge: BadgeResult \| null, hosted: BadgeResult \| null }` |
| `GET /v1/cis8/keys?owner=&namespace=&status=&limit=&cursor=` | 1 CCD | `{ source: 'indexer', items: Cis8Key[], next }` |
| `GET /v1/cis8/keys/:namespace/:keyId?keyType=ed25519` | 1 CCD | `{ source, key }` (exact ExternalKeyId; registry fallback) |
| `GET /v1/check?token=&payTo=` | 1 CCD | `CheckResult`: `ok` only if the agent is Active, `payTo` is its current agentWallet (re-read on chain before an `ok` from a cached badge) and not its owner, its badge is valid for that wallet and its owner account is not flagged; `reasons[]` otherwise |
| `POST /v1/ask` `{ question }` (3..1000 chars) | 3 CCD | `{ query, result }` |

Types are the indexer contract's (`@opentab/indexer-client`). Every input is parsed strictly
(unknown query parameters are a 400). tab-gate charges an answer only when its status is below
400, so 400, 404, 422 and 503 answers cost nothing:

- `400 bad_request`, `404 not_found`, `413 payload_too_large`, `415`;
- `503 data_unavailable`: the indexer (and, for single lookups, the chain fallback) could not answer;
- `ask`: `422 ask_refused` (`stop_reason: "refusal"`), `422 ask_unanswerable` (invalid or truncated
  model output), `422 unsupported_question`, `503 llm_unavailable`, `503 ask_unavailable` (no key).

### ask

One Messages API call per request through `@opentab/agent-kit`'s `createClaude`:
`claude-opus-5-5`, adaptive thinking, `output_config.effort: "low"`, structured outputs
(`output_config.format` from the zod schema `AskOutput`), server-side fallbacks (`fallbacks:
"default"`), a cached system prompt, and `stop_reason` checked before content. The output is one
`Query`, a closed discriminated union of Meter's reads (`agents`, `agent`, `walletHistory`,
`badge`, `cis8Keys`, `cis8Key`, `check`, `unsupported`). It is validated again with the same zod
schema and run by `runQuery`. The question reaches the model only inside a quoted untrusted-data
block; the model has no tools.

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

## Configuration

See [.env.example](.env.example). `PORT` (8080), `API_PORT` (8081), `PUBLIC_BASE_URL`,
`TAB_GATE_URL`, `INDEXER_URL`, `BUREAU` (`<index,subindex>`), `CARDS_DIR` + `CARD_SHA256` (the
onboarded cards: every `<sha256>.json` in the directory is checked against its name and served;
without them an unbadged development card is built from config), `ANTHROPIC_API_KEY` (optional;
enables `ask`), `REGISTRY_READS` (on), `HOSTED_BADGE_REFRESH` (on), `BADGE_TTL_MS` (300000),
`GRPC_HOST`, `GRPC_PORT`, `LOG_LEVEL`. Logs are JSON lines without secrets.

tab-gate for Meter: `UPSTREAM_URL=http://<meter private host>:<API_PORT>`,
`PUBLIC_URL=<PUBLIC_BASE_URL>`, `PRICES=<meterPricesJson()>`, `UPSTREAM_TIMEOUT_MS=60000` (an
`ask` makes one model call of at most 25 s per attempt, with one retry), and for buyers without a
tab `EXACT_PRICE_MICROCCD` of at least the €0.05 equivalent.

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
SQLite receipts) and the paid API, with only the bureau faked: a 1 CCD data call, a 3 CCD `ask`, a
refused `ask` and a 404 receipted at 0, and 12 concurrent calls over the lanes.

## Needs the domain or funded testnet accounts

- `PUBLIC_BASE_URL` (the domain): the card's URLs and the terms/handshake URLs are pinned in the
  registered card.
- The registered seller (registerSeller with `METER_PRICES`' hash), tab-gate with keyd's seller key,
  and a live line and tab to be paid live.
- A deployed indexer at `INDEXER_URL`; `REGISTRY_READS` reads testnet gRPC; the hosted check-badge.
- `ANTHROPIC_API_KEY` in the host's secret store for `ask`.
