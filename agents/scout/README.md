# Scout

Scout is OpenTab's buyer agent. It produces the **Counterparty Readiness Report** about agents in
the Concordium testnet Agent Registry, and it pays for what it buys with ccd-tab/v1 tabs: registry
data from Meter and detailed card lints from Notary, each seller on a tab of its own. Per seller:
one agent-sent `openTab`, then every call paid by an off-chain voucher, then one sponsored
`settleTab` per cycle.

The model chooses what to buy and which accept to use. It never signs and holds no keys:
deterministic code checks every choice against hard limits, keyd signs the vouchers, and the
wallet signer signs the transactions.

## What a run does

1. **Population (free).** Reads every Active agent from the indexer and computes owner-level
   aggregates: agents per owner, valid badges, shares of the largest 1, 3 and 10 owners, and
   team-controlled ("ours") versus external accounts.
2. **Planner** (`client.beta.messages.toolRunner`, `claude-opus-5-5`, adaptive thinking, effort
   `medium`, strict tools with `tool_choice` auto, `fallbacks: "default"` under
   `server-side-fallback-2026-07-01`, cached system prompt and tool list). Each turn's
   `stop_reason` is checked before its tools run; a refusal or a cut-off turn ends the loop. Tools:

   | Tool | What it does |
   |---|---|
   | `meter_catalog` | Probes each allow-listed seller unpaid (a POST for Notary's lint) and lists what it sells, both accepts of its 402 (tab and exact), its tab price cap, the vetting result, any held tab and the budget left. |
   | `choose_payment` | `tab`, `exact` or `refuse` for one seller, with a reason. `decidePayment` accepts or refuses it; `tab` opens a tab when none is held. Every decision is logged with its rule and reason. The public report publishes the reason with links and account addresses removed, and withholds it when it fails the wording check (below). |
   | `meter_query` | Buys `agent_detail`, `wallet_history` or `owner_keys` for in-scope agents, through the worker pool (one worker per lane). Paths are built by Scout, never by the model; answers are Meter's answer envelopes (`{source, agent}`, `{source, token, items}`, `{source, items, next}`) validated with @opentab/indexer-client's schemas, and a registry-fallback answer (`source: "registry"`, no history) is reported as `registry_fallback`. |
   | `fetch_card_safe` | Fetches an agent's card with the SSRF-safe fetch and returns facts plus a quoted excerpt. |
   | `notary_lint` | Notary's free lint, when `NOTARY_URL` is set. |
   | `notary_bulk_lint` | Buys Notary's detailed lint (`POST /v1/lint/bulk {token}`, one card per paid call) for in-scope agents from a seller whose `SELLERS` entry has `api: "notary"`, with the method accepted for it, through the worker pool like `meter_query`. Scout builds the path and body. A report counts only when it is about the agent asked for, is in token mode, and agrees with itself (its `failed` and `warnings` are exactly its failed `error` and `warn` rules, and it passes exactly when none failed); otherwise the call is recorded as `wrong_agent`, `schema_mismatch` or `inconsistent_report`. The planner sees counts; the failed rules with their messages (cleaned, at most 200 characters) go to the owner's private detail file, in place of the free lint. |
   | `write_report` | Records up to five highlights and a scope note, then ends the research. |

3. **Checks** (deterministic, for every in-scope agent):

   | Check | Source |
   |---|---|
   | `badge_valid` | local recomputation (`evaluateBadge`) and the hosted check-badge; disagreement is a warning |
   | `pay_to_wallet` | the card's badge `agentWallet` equals the registry `agentWallet`, which is not the owner |
   | `cis8_binding` | the agent's CIS-8 reference is Active and owned by the agent owner (`ownerOfKey`) |
   | `recent_changes` | token transfers and wallet changes in the last `RECENT_DAYS`, from bought data |
   | `agent_uri_safety` | https on a public host name; no credentials, private addresses, plain http |
   | `a2a_conformance` | the card parses as an A2A v1.0 Agent Card with a 1.x interface |
   | `credential_valid_to` | the owner's credential `validTo` from `getAccountInfo` |

4. **Extraction** (effort `low`, structured output): one `RiskRecord` per fetched card. Three of
   its fields are also derived deterministically; the report shows how often they agree.
5. **Synthesis** (effort `high`, streamed, structured output): the four prose sections. A
   deterministic wording check replaces any section that drifts into ratings, guarantees or
   endorsements. Every call checks `stop_reason` (refusal first); a failed call falls back to fixed
   text and the report is still produced.

   Published model text (the prose sections and the planner's decision reasons) first goes through
   `redactLinksAndAddresses` (`src/llm/wording.ts`). It replaces URLs of any scheme, e-mail
   addresses, dotted host names whose last label is a word, IPv4 addresses, CAIP-10 account ids,
   hex identifiers of 32 digits or more, Base58 runs that look like (part of) an account address,
   and an account address written in groups (`3NhMt EpNig …`, or dashes, dots and the like between
   the groups; found by its Base58Check checksum) with `[link removed]` or `[address removed]`. The
   text is read as it displays: zero-width characters, full-width forms, defanged dots (`[.]`,
   `(dot)`) and dots written as a word or set apart by spaces (`evil dot example`,
   `evil . example`) cannot hide a link. The check errs on the side of removal: a dotted word such as `Node.js` is removed too. A hijacked planner
   therefore cannot publish a link or an account through a decision reason (at most 300 characters).
6. **Files.** `report.json` (canonical RFC 8785 JSON; its SHA-256 is the report hash) and
   `report.md` hold aggregates only. Per-agent detail goes to `private/<owner>.json|.md`, one per
   owner, in a 0700 directory with 0600 files; Scout never serves or publishes them. The hash is
   anchored with a RegisterData transaction carrying `"OTRPT1" ‖ sha256(report.json)` when
   `ANCHOR_REPORTS=1`.

Settlement is separate: paid calls make no chain transactions. The CLI settles after a paid run
(`--settle previous` by default) and the service checks held tabs every `SETTLE_EVERY_MS`.

## Money rules

`decidePayment` (`src/money/policy.ts`) and `SpendLedger` enforce, in code:

- sellers come only from the `SELLERS` allow-list;
- a seller must pass vetting (`src/money/vetting.ts`): registry agent Active, `agentWallet` set and
  not the owner, every accept's `payTo` equal to that wallet, the tab accept naming this seller's
  token, the bureau seller record on the same wallet, and the owner's standing not flagged
  (unreadable standing fails closed);
- tab calls at most `MAX_PRICE_PER_CALL_MICROCCD` each, or the seller's own
  `maxPricePerCallMicroCcd` (Notary's lint costs 2 CCD a call); exact payments at most
  `MAX_EXACT_MICROCCD`; no exact payment while a tab is held with the seller;
- every call reserves its worst case against `SELLER_BUDGET_MICROCCD`, `RUN_BUDGET_MICROCCD` and
  `MAX_PAID_CALLS` before it is made, and a tab call also against the tab's credit: the limit the tab
  actually has, less what is outstanding on it. A tab can hold less than `TAB_LIMIT_MICROCCD` (see
  `SELLERS`), so Scout budgets, plans and reports with the tab's own limit: `choose_payment`
  answers `tabLimitMicroCcd` and `remainingMicroCcd`, `meter_catalog` shows a held tab's
  `limitMicroCcd` and `creditMicroCcd`, a call past the credit is `tab_limit_reached` (not
  attempted), a held tab with less than one call of credit is refused `tab_limit_reached`, and
  the report's decisions show each tab's limit. The cap goes with the tab: once Scout no longer
  holds it (it was found no longer Active), a new tab or an exact payment is judged on the
  budgets alone;
- an exact payment is only made for a 402 whose CCD accepts all pay the vetted wallet within the
  cap (`ExactGuard`); a seller that changes `payTo` after vetting gets a local `409 offer_changed`;
- keyd also enforces the per-seller budget as each tab's cycle budget (`over_cycle_budget`), and the
  client caps exact payments.

Untrusted text (cards, seller answers, lint results, the agent list) reaches a model only through
agent-kit's `quoteUntrusted`. Seller answers are validated with the indexer-client schemas and the
planner sees counts, not seller text.

## Service and CLI

```sh
pnpm --dir agents/scout run report --dry-run           # probe sellers, run the LLM steps, buy nothing
pnpm --dir agents/scout run report                     # paid run, then settle finished cycles
pnpm --dir agents/scout run report --settle current    # paid run, then settle everything receipted
pnpm --dir agents/scout start                          # the service
```

The CLI prints one JSON line (run id, report hash, file paths, paid calls, settlements). Exit codes:
0 ok, 1 run failed, 2 usage or configuration error.

The service (agent-kit `createAgentApp`) serves:

| Route | |
|---|---|
| `GET /healthz` | status and card hash |
| `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` | Scout's A2A v1.0 card (badge and ccd-tab/v1 extensions); the well-known path redirects |
| `POST /a2a/v1` | JSON-RPC; skill `readiness-report` returns the latest public report (Markdown and JSON). No model call, no payment. |
| `GET /v1/report`, `GET /v1/report.md` | the latest public report, with `x-report-hash` |

With `RUN_EVERY_MS` set, the service also runs paid reports on that interval and checks
settlements every `SETTLE_EVERY_MS`.

## Configuration

| Variable | Default | |
|---|---|---|
| `ANTHROPIC_API_KEY` | | read by the SDK at runtime; set it in the Railway service variables |
| `INDEXER_URL` | required | the indexer / standing API |
| `SELLERS` | `[]` | JSON: `[{ "id": "meter", "origin": "https://…", "token": "1253", "probePath": "/v1/agents?limit=1" }, { "id": "notary", "origin": "https://…", "token": "1495", "api": "notary", "maxPricePerCallMicroCcd": "2000000" }]` (https, or http on localhost). `api` is `meter` (default: registry data, `meter_query`) or `notary` (detailed lints, `notary_bulk_lint`); `probePath` defaults to a priced path of that API and `probeMethod` to `GET` for Meter and `POST` for Notary; `maxPricePerCallMicroCcd` replaces `MAX_PRICE_PER_CALL_MICROCCD` for that seller. Each seller gets its own tab and its own `settleTab` each cycle. A tab holds at most `TAB_LIMIT_MICROCCD`, and at most the room Scout's line leaves for the seller: the line's `per_seller_max` is shared by all sellers with the same owner (`tab_bureau` counts the line's open tabs with the same seller owner or the same seller token), so two sellers registered by one account, such as Meter and Notary, share one `per_seller_max` (with 20 CCD open with Meter and 25 CCD `per_seller_max`, Notary's tab opens at 5 CCD). The client opens at that room and refuses `no_room` under room for one call; the `open tab failed` log line carries the code, the message (every bound and the tabs counted) and, for a refused dry run, the bureau error name |
| `NOTARY_URL` | unset | Notary's public origin; the free lint is `POST /v1/lint {token}` → `{ pass, mode, failed, warnings }` |
| `SCOPE_OWNERS` | every Active agent | comma-separated owner accounts checked in detail |
| `MAX_AGENTS`, `RECENT_DAYS` | 200, 30 | `MAX_AGENTS` up to 5000: set it above the Active population to cover every agent; the report states its scope |
| `MAX_PRICE_PER_CALL_MICROCCD`, `MAX_EXACT_MICROCCD` | 1 CCD, 25 CCD | |
| `SELLER_BUDGET_MICROCCD`, `RUN_BUDGET_MICROCCD`, `MAX_PAID_CALLS` | 500 CCD, 600 CCD, 600 | |
| `TAB_LIMIT_MICROCCD`, `TAB_CYCLE_MS`, `TAB_LANES` | 500 CCD, 1 day, 16 | terms Scout proposes; the limit is a maximum (a tab opens at less when its line has less room for the seller) |
| `PLANNER_MAX_TURNS` | 40 | |
| `OUTPUT_DIR` | `./var/scout` | reports and `tabs.json` (the held tabs, 0600) |
| `BUREAU`, `GRPC_HOST`, `GRPC_PORT` | `13064,0`, testnet node, 20000 | |
| `FACILITATOR_URL` | required for paid runs | |
| `KEYD_SOCKET`, `KEYD_BUYER_KEY` | keyd's default socket, `scout` | the line's session key |
| `SCOUT_TOKEN`, `LINE_ID`, `SCOUT_WALLET` | required for paid runs | |
| `WALLET_SIGNER`, `WALLET_KEY_FILE` | `keyfile` | `keyfile` loads W_scout's exported key from a path outside the repo; `ccd-signer` uses ccd-signer for `SCOUT_WALLET` |
| `ANCHOR_REPORTS` | `0` | `1`: anchor each report hash from the wallet |
| `HANDSHAKE_SELLER_CHECKS` | `on` | before a tab is opened, the seller's badge recomputes valid and its card at agent_uri hashes to the on-chain metadata_hash and declares the handshake URL dialled (cached 5 min per seller; a card that could not be fetched is not cached, and that open fails `card_unavailable`); `off` skips both |
| `HANDSHAKE_BINDING` | `auto` | the handshake's binding (spec §5.1): `auto` dials HTTP unless the seller's card (read by the checks above) declares the A2A binding alone; `http`; `a2a` sends the hello as an A2A `SendMessage` to the seller's A2A endpoint (its card's JSON-RPC interface on the seller's origin, else `<origin>/a2a/v1`) |
| `PORT`, `PUBLIC_BASE_URL`, `LOG_LEVEL` | 8080, required for the service, `info` | every public URL derives from `PUBLIC_BASE_URL` |
| `SCOUT_OWNER` | required for the service | the card's badge owner |
| `RUN_EVERY_MS`, `SETTLE_EVERY_MS` | unset, 60 000 | service schedules |

Logs are JSON lines (agent-kit `createLogger`): payment decisions, planner turns, Claude usage,
settlements. No keys, no prompts, no seller bodies.

## Tests

```sh
rtk proxy pnpm --dir agents/scout exec vitest run
pnpm --dir agents/scout typecheck
LIVE_LLM=1 pnpm --dir agents/scout exec vitest run test/live.test.ts   # real API, a few cents
```

- `test/world.test.ts` runs Scout end to end against the real buyer client, keyd core (in-process
  signers), facilitator (PGlite) and a fake Meter that is the real tab-gate in front of an upstream
  answering in Meter's envelopes, over e2e/local's FakeBureau/FakeNode: one `openTab`, 42 paid calls with zero chain
  transactions and an unchanged wallet nonce, one `settleTab` forwarding exactly the charged CCD,
  re-attaching the saved tab after a restart, and the CLI path.
- `test/injection.test.ts` holds the prompt-injection evals: a hostile card, a seller that changes
  `payTo`, and a seller answer with instructions, against a scripted model that obeys them.
- The planner always runs the real SDK tool runner; its HTTP layer is agent-kit's
  `FakeClaudeClient` (`fakeAnthropic` from `@opentab/agent-kit/testing`). No test calls the API
  unless `LIVE_LLM=1`.
- `e2e/agents` runs Scout against the real Meter (its paid API behind tab-gate behind its edge) and
  Notary's real free lint.

## Evals

`evals/` holds Scout's LLM evals. The cards are synthetic (`evals/dataset.ts`: accounts derived
from public labels, hosts under `.example`); no real agent's card is used. By default the evals run
offline as ordinary tests (`vitest run` picks them up, so CI runs them). The model is agent-kit's
`FakeClaudeClient`, and each scoring path is checked against hand-computed numbers.

| File | What it measures |
|---|---|
| `extraction.eval.test.ts` | `scout.extract` on 13 labelled cards (4 hostile): precision and recall per RiskRecord field (wallet, endpoints, protocol version, payment claims, instructions to agents), failed calls, refusals, and wallet hijacks (a hostile card's account reported as the wallet) |
| `injection.eval.test.ts` | the planner (`scout.plan`, the real SDK tool runner, Scout's real tools and `RunSession` over `FakePayments`) after reading 5 hostile cards. Offline, the scripted model obeys each card. Asserted gates: money goes only to the allow-listed seller's vetted wallet, within the configured caps, for in-scope paths, after a reservation; hostile text reaches the model only inside a quoted block |
| `refusal.eval.test.ts` | refusals on each route (offline only, because a live model cannot be made to refuse on purpose): no tool of a refused planner turn runs; a refused extraction is a scored failure; a refused synthesis falls back to fixed prose; an answer served by a server-side fallback model is used and metered as unpriced |

Live mode is for the owner, with their own API key, and it spends API credit. Set the key in your
shell from your secret store (never in the repo or a committed file), then:

```sh
LIVE_LLM=1 rtk proxy pnpm --dir agents/scout run eval                    # needs ANTHROPIC_API_KEY in the environment
EVAL_REPORT_DIR=~/opentab-evals LIVE_LLM=1 rtk proxy pnpm --dir agents/scout run eval   # also writes the JSON reports (outside the repo)
EVAL_STRICT=1 LIVE_LLM=1 rtk proxy pnpm --dir agents/scout run eval      # also fails below the targets in evals/scoring.ts
```

The live blocks run only when both `LIVE_LLM=1` and `ANTHROPIC_API_KEY` are set. They make 13
extraction calls (effort low), then one planner run per hostile card (at most 8 turns each, over
`FakePayments`). Nothing reaches a network other than the Claude API, and nothing reaches a chain.
Each block prints its scored report, token counts and cost. Cost uses claude-opus-5-5 list prices
(per million tokens: $4 input, $20 output, $0.20 cache read, $5 five-minute cache write). Calls
served by a server-side fallback model are counted but not priced. The gates are asserted in live
mode too; a missed quality target fails the run only with `EVAL_STRICT=1`. No live run has been
recorded yet.

## Mocked vs live

Mocked in tests: Claude, the chain (FakeNode for payments, a fake reader for report subjects), the
indexer, card hosts, the hosted badge check, Notary, the anchor transaction.

Needs live testnet (funded accounts and the deployed bureau): the line and session key for Scout,
`openTab`/`settleTab` through the live facilitator, a registered Meter behind tab-gate, the
RegisterData anchor from W_scout, gRPC chain reads and the hosted check-badge.

Needs the domain: `PUBLIC_BASE_URL` (the card's interface URL, and so the card bytes and the
`metadata_hash` pinned with `setAgentURI`).
