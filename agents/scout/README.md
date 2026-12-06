# Scout

Scout is OpenTab's buyer agent. It produces the **Counterparty Readiness Report** about agents in
the Concordium testnet Agent Registry, and it pays for what it buys with ccd-tab/v1 tabs: registry
data from Meter and detailed card lints from Notary, each seller on a tab of its own. Per seller:
one agent-sent `openTab`, then every call paid by an off-chain voucher, then one sponsored
`settleTab` per cycle.

The model chooses what to buy and which accept to use. It never signs and holds no keys. Two of
its tools pay (`meter_query` and `notary_bulk_lint`), and `choose_payment` can open a tab, but
deterministic code checks every choice against hard limits first, keyd signs the vouchers, and
the wallet signer signs the transactions.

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
   | `meter_query` | Buys `agent_detail`, `wallet_history` or `owner_keys` (once per owner) for in-scope agents, through the worker pool (one worker per lane). Paths are built by Scout, never by the model; answers are Meter's answer envelopes (`{source, agent}`, `{source, token, items}`, `{source, items, next}`) validated with @opentab/indexer-client's schemas, and a registry-fallback answer (`source: "registry"`, no history) is reported as `registry_fallback`. |
   | `fetch_card_safe` | Fetches an agent's card with the SSRF-safe fetch and returns facts plus a quoted excerpt. |
   | `notary_lint` | Notary's free lint, when `NOTARY_URL` is set. A 429 or 503 (the free lint shares one limiter) is asked again after its `Retry-After` (at most 10 s) or 1 s doubling, up to 4 attempts. |
   | `notary_bulk_lint` | Buys Notary's detailed lint (`POST /v1/lint/bulk {token}`, one card per paid call) for in-scope agents from a seller whose `SELLERS` entry has `api: "notary"`, with the method accepted for it, through the worker pool like `meter_query`. Scout builds the path and body. A report counts only when it is about the agent asked for, is in token mode, and agrees with itself (its `failed` and `warnings` are exactly its failed `error` and `warn` rules, and it passes exactly when none failed); otherwise the call is recorded as `wrong_agent`, `schema_mismatch` or `inconsistent_report`. The planner sees counts; the failed rules with their messages (cleaned, at most 200 characters) go to the owner's private detail file, in place of the free lint. |
   | `write_report` | Records up to five highlights and a scope note, then ends the research. |

3. **Checks** (deterministic, for every in-scope agent):

   | Check | Source |
   |---|---|
   | `badge_valid` | local recomputation (`evaluateBadge`) and the hosted check-badge; disagreement is a warning |
   | `pay_to_wallet` | the card's badge `agentWallet` equals the registry `agentWallet`, which is not the owner |
   | `cis8_binding` | the agent's CIS-8 reference is Active and owned by the agent owner (`ownerOfKey`) |
   | `recent_changes` | token transfers and wallet changes in the last `RECENT_DAYS`, from bought data; the wallet set by the registration transaction is not a change |
   | `agent_uri_safety` | https on a public host name; no credentials, private addresses, plain http |
   | `a2a_conformance` | the card parses as an A2A v1.0 Agent Card with a 1.x interface |
   | `credential_valid_to` | the owner's credential `validTo` from `getAccountInfo` |

4. **Extraction** (effort `low`, structured output): one `RiskRecord` per fetched card. Three of
   its fields are also derived deterministically; the report shows how often they agree. A run
   makes at most `CLAUDE_MAX_CALLS` Claude calls in all (planner turns, extractions and the
   synthesis): the planner gets at most what is left after one call kept for the synthesis, and
   extraction stops cleanly when the budget is spent; the report counts the cards it skipped.
   Extraction is change-only: a card whose bytes have not changed since an earlier run (same
   token, same extraction prompt, at most 30 days old) reuses that run's record from
   `<OUTPUT_DIR>/extractions/` without a Claude call, and the report counts the records it reused.
5. **Synthesis** (effort `high`, streamed, structured output): the four prose sections. A
   deterministic wording check replaces any section that drifts into ratings, guarantees,
   endorsements, compliance, being first, locked funds or claims that something was not found
   (the facts count what was found, never what was not). Every call checks `stop_reason` (refusal
   first); a failed call falls back to fixed text and the report is still produced. How many cards
   address AI agents is written into the report by code, after the findings, not by the model.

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
   owner, in a 0700 directory with 0600 files; Scout never serves or publishes them.
7. **Quality bar** (`src/report/quality.ts`). A report becomes the published one (`latest.json`)
   and is anchored only when the planner did its work (not refused, cut by an API error or
   aborted), the prose is not all fallback text, the chain record of at least 90% of the agents in
   scope was read, and, in a paid run, at least one call was paid and registry history was bought
   for at least half of the agents. A run below the bar is still written under its run id; the
   published report stays the last one that met it. The hash is anchored with a RegisterData
   transaction carrying `"OTRPT1" ‖ sha256(report.json)` when `ANCHOR_REPORTS=1`; a failed anchor
   is tried again after the service's settlement checks (at most 5 times). An anchor transaction
   is recorded in `anchor-sent.json` as soon as the node takes it, so a later attempt first asks
   the node about it: finalized, it becomes the anchor; still pending, nothing is sent; failed or
   expired, a new one is sent. One report never gets two anchors from a lost answer.

Settlement is separate: paid calls make no chain transactions. The CLI settles after a paid run
(`--settle previous` by default) and the service checks held tabs every `SETTLE_EVERY_MS`.

### Held tabs

`tabs.json` keeps each held tab across restarts. At start, each saved tab is read from the chain
and re-attached (its lanes resynced from the seller), with retries. A record leaves the file only
on a definite answer: the tab does not exist, belongs to another line, or is Closed. A tab that
could not be read or resynced (a node or seller error) stays in the file and is tried again before
each run and alongside each settlement check; meanwhile Scout opens no other tab with that seller.
A Defaulted tab is kept: it takes no new calls, and the settlement check settles it through the
current cycle, which cures it once the settled total covers what was reported. A record whose
seller is no longer configured the same way (another origin or token in `SELLERS`) stays in the
file, unattached, unless the chain shows its tab Closed; `/healthz` lists it and raises
`tab_unmatched`, because nothing settles it until the configuration matches again. Every change
to `tabs.json` is written one at a time, so a settlement check and a run never overwrite each
other's change.

Each settlement check settles every seller at once, each within `SETTLE_DEADLINE_MS`, so a seller
that stalls its close cannot hold up the others. Saved tabs not attached yet are tried again in
the same check: only their seller's settlement waits for that, within its deadline. A settlement
past its deadline goes on, and until it ends the seller's next checks answer `settle_in_flight`
(counted as a failed settlement on `/healthz`). While a check runs and a tab has a finished cycle
to settle, the run's evidence reads give way to it (each at most 2 minutes), and the report anchor
takes the wallet's nonce only between checks, and never while a run's openTab or exact payment is
being sent (both wait for the anchor's send in turn). The buyer client's chain reads (tab and line
views, nonces, dry runs) are retried on node errors, like the evidence reads.

A tab is due when a finished cycle holds receipts that no settlement has covered: Scout records
the time of its oldest unsettled call, and also counts any lane whose last receipt answers a
voucher of a finished cycle and is above what the chain recorded. Calls of the current cycle are
never due, however long ago the last settlement was: the contract accepts no report of a cycle
before it ends. After a restart, receipts outstanding from before it cannot be dated; such a tab
shows `due: null` on `/healthz` and raises no alarm until a settlement covers them or a lane shows
a finished cycle.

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
  holds it (it was found Closed on chain), a new tab or an exact payment is decided on the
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

The CLI prints one JSON line (run id, report hash, file paths, paid calls, whether the report was
published, settlements). Exit codes: 0 ok, 1 run failed, 2 usage or configuration error.

The service (agent-kit `createAgentApp`) serves:

| Route | |
|---|---|
| `GET /healthz` | status and card hash, the paid side's state (`runner`), and per held tab its next settlement deadline (`settlement.tabs`: `due`, `dueCycle`, `onTimeUntil`, `reportableFrom`), the last check, any saved tab not attached (`pending`) and any saved tab whose seller is no longer configured the same way (`unmatched`); `status` is `degraded`, with `alarms`, when settlement needs attention (`runner_failed`, `tab_not_attached`, `tab_unmatched`, `tab_defaulted`, `settlement_late`, `settlement_overdue`, `settlement_failed`, `settlement_stalled`). It answers 200 either way. |
| `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` | Scout's A2A v1.0 card (badge and ccd-tab/v1 extensions); the well-known path answers 200 with the current card's bytes, with `Content-Location` naming its hash URL |
| `POST /a2a/v1` | JSON-RPC; skill `readiness-report` returns the latest public report (Markdown and JSON). No model call, no payment. |
| `GET /v1/report`, `GET /v1/report.md` | the latest public report, with `x-report-hash` |
| `GET /v1/reports`, `GET /v1/reports/<runId>.json`, `GET /v1/reports/<runId>.md` | the published reports by run id: the latest, and every earlier one whose hash was anchored (with `x-report-hash` and `x-report-anchor-tx`), so each anchor points at bytes anyone can fetch |
| `POST /v1/live-run`, `GET /v1/live-run/<id>/events`, `GET /v1/live-run/latest` | with `LIVE_RUN=on` (else 503 `live_run_off`): a live run for the web app's verify page (src/liveRun.ts), `LIVE_RUN_CALLS` paid calls to `LIVE_RUN_SELLER` on the tab Scout holds, through the same payments port and keyd. `POST` answers 202 with the run id, or a refusal with `Retry-After`: 429 `too_soon` / `daily_cap`, 409 `busy` (a live run, a scheduled report or an anchor retry holds the run lock), `settling` (a settlement check or settlement runs, or a held tab is due), `low_headroom`, `no_tab`, `tab_defaulted`, 503 `not_ready`. `events` is a server-sent event stream (`start`, one `call` per call with the receipt's bytes and the seller's signature, then `summary`; `Last-Event-ID` replays). `latest` names the tab and the latest run. CORS allows `LIVE_RUN_CORS_ORIGINS` only |

The HTTP server starts first. When `LINE_ID` is set, or runs are configured, the paid side
(keyd, the wallet signer, the saved tabs) is built after it, in the background, and tried again
while it fails (30 s, doubling to 10 min); a paid side whose variables are missing (`SCOUT_TOKEN`,
`LINE_ID`, `FACILITATOR_URL`, `WALLET_KEY_FILE` or, with ccd-signer, `SCOUT_WALLET`) is a
configuration error, reported on `/healthz` and not retried. From then on the service checks held tabs once at once
and every `SETTLE_EVERY_MS`, whether or not report runs are scheduled, and runs paid reports every
`RUN_EVERY_MS` when that is set. `RUN_ON_START=run` runs one report at start, at most once per
deployment: it records `RAILWAY_DEPLOYMENT_ID` in `<OUTPUT_DIR>/run-on-start.json` before the run,
so a restart of the same deployment (which keeps its old variables) does not start another paid
run.

## AAuth (opt-in)

With `AAUTH_PROVIDER` set, Scout presents an AAuth agent token (AAuth Protocol draft -11) on every
request its client sends to a seller (the probes, the handshake, paid calls, status and close): the
provider's JWT for Scout's session key, each request signed by that key in keyd (RFC 9421,
`signAAuthRequest`). A tab-gate with `AAUTH_ISSUERS` verifies it, checks it against the tab's buyer
and names the agent to its upstream (`services/tab-gate/README.md`, "AAuth agent tokens"); a seller
without it ignores the headers. Nothing else changes: vouchers, receipts and the handshake are the
same with it or without it.

- **Enrolment.** At the first request Scout enrols its key at the provider (a signed `POST
  /.well-known/aauth/enroll` with the hint `{ namespace: ccdtab:session-v1, badge: AAUTH_BADGE or
  SCOUT_TOKEN }`) and keeps the token until 5 minutes before it expires (an hour). The provider
  issues one only when the key is Active in CIS-8 and the badge's external reference links that
  key: `scripts/testnet/aauth-link.ts` sets it (one transaction from the badge owner, dry run by
  default). Scout's badge links its ERC-8004 EVM key today; linking the session key instead needs
  `--replace` and ends that link.
- **Fail open.** Without a token (the provider down or refusing, keyd not allowing AAuth for a
  host) the request goes out unsigned, as before, and Scout logs the reason once a minute
  (`AAuth: request sent without an agent token`). After a failed enrolment it asks the provider
  again at most every 30 s.
- **keyd.** Scout's keyd must allow it: `KEYD_AAUTH_AUTHORITIES` lists the provider's host and the
  sellers' (`packages/keyd/README.md`, "AAuth request signatures"). keyd then makes two signatures
  per paid call (the voucher and the request).

## Configuration

| Variable | Default | |
|---|---|---|
| `ANTHROPIC_API_KEY` | | read by the SDK at runtime; set it in the Railway service variables |
| `INDEXER_URL` | required | the indexer / standing API |
| `SELLERS` | `[]` | JSON: `[{ "id": "meter", "origin": "https://…", "token": "1253", "probePath": "/v1/agents?limit=1" }, { "id": "notary", "origin": "https://…", "token": "1495", "api": "notary", "maxPricePerCallMicroCcd": "2000000" }]` (https, or http on localhost). `api` is `meter` (default: registry data, `meter_query`) or `notary` (detailed lints, `notary_bulk_lint`); `probePath` defaults to a priced path of that API and `probeMethod` to `GET` for Meter and `POST` for Notary; `maxPricePerCallMicroCcd` replaces `MAX_PRICE_PER_CALL_MICROCCD` for that seller. Each seller gets its own tab and its own `settleTab` each cycle. A tab holds at most `TAB_LIMIT_MICROCCD`, and at most the room Scout's line leaves for the seller: the line's `per_seller_max` is shared by all sellers with the same owner (`tab_bureau` counts the line's open tabs with the same seller owner or the same seller token), so two sellers registered by one account, such as Meter and Notary, share one `per_seller_max` (with 20 CCD open with Meter and 25 CCD `per_seller_max`, Notary's tab opens at 5 CCD). The client opens at that room and refuses `no_room` under room for one call; the `open tab failed` log line carries the code, the message (every bound and the tabs counted) and, for a refused dry run, the bureau error name |
| `NOTARY_URL` | unset | Notary's public origin; the free lint is `POST /v1/lint {token}` → `{ pass, mode, failed, warnings }` |
| `SCOPE_OWNERS` | every Active agent | comma-separated owner accounts checked in detail |
| `MAX_AGENTS`, `RECENT_DAYS` | 200, 30 | `MAX_AGENTS` up to 5000: set it above the Active population to cover every agent; the report states its scope |
| `MAX_PRICE_PER_CALL_MICROCCD`, `MAX_EXACT_MICROCCD` | 1 CCD, 30 CCD | |
| `SELLER_BUDGET_MICROCCD`, `RUN_BUDGET_MICROCCD`, `MAX_PAID_CALLS` | 500 CCD, 600 CCD, 600 | |
| `TAB_LIMIT_MICROCCD`, `TAB_CYCLE_MS`, `TAB_LANES` | 500 CCD, 1 day, 16 | terms Scout proposes; the limit is a maximum (a tab opens at less when its line has less room for the seller) |
| `PLANNER_MAX_TURNS` | 40 | |
| `CLAUDE_MAX_CALLS` | 2000 | most Claude calls per run (planner turns, extractions, synthesis), at least 2 |
| `SETTLE_DEADLINE_MS` | 180 000 | how long one seller's settlement may take before the check moves on |
| `OUTPUT_DIR` | `~/.opentab/scout` | reports, `tabs.json` (the held tabs, 0600) and `extractions/` (records of unchanged cards, 0600), outside the repository; `agents/scout/.gitignore` ignores `var/` if you set it there |
| `BUREAU`, `GRPC_HOST`, `GRPC_PORT` | `13064,0`, testnet node, 20000 | |
| `FACILITATOR_URL` | required for paid runs | |
| `KEYD_SOCKET`, `KEYD_BUYER_KEY` | keyd's default socket, `scout` | the line's session key; the client waits up to 60 s for keyd (its worst case is about 45 s) |
| `SCOUT_TOKEN`, `LINE_ID`, `SCOUT_WALLET` | required for paid runs | |
| `WALLET_SIGNER`, `WALLET_KEY_FILE` | `keyfile` | `keyfile` loads W_scout's exported key from a path outside the repo; `ccd-signer` uses ccd-signer for `SCOUT_WALLET` |
| `ANCHOR_REPORTS` | `0` | `1`: anchor each report hash from the wallet |
| `HANDSHAKE_SELLER_CHECKS` | `on` | before a tab is opened, the seller's badge recomputes valid and its card at agent_uri hashes to the on-chain metadata_hash and declares the handshake URL dialled (cached 5 min per seller; a card that could not be fetched is not cached, and that open fails `card_unavailable`); `off` skips both |
| `AAUTH_PROVIDER`, `AAUTH_BADGE` | unset, `SCOUT_TOKEN` | AAuth (above): the agent provider's issuer URL (`https://aauth-testnet.agentcards.site`; unset: off) and the badge named in its hint; needs `KEYD_AAUTH_AUTHORITIES` in Scout's keyd |
| `HANDSHAKE_BINDING` | `auto` | the handshake's binding (spec §5.1): `auto` dials HTTP unless the seller's card (read by the checks above) declares the A2A binding alone; `http`; `a2a` sends the hello as an A2A `SendMessage` to the seller's A2A endpoint (its card's JSON-RPC interface on the seller's origin, else `<origin>/a2a/v1`) |
| `PORT`, `PUBLIC_BASE_URL`, `LOG_LEVEL` | 8080, required for the service, `info` | every public URL derives from `PUBLIC_BASE_URL` |
| `SCOUT_OWNER` | required for the service | the card's badge owner |
| `RUN_EVERY_MS`, `SETTLE_EVERY_MS` | unset, 60 000 | service schedules; the settlement checks run whenever `LINE_ID` is set |
| `RUN_ON_START` | `off` | `run`: one paid report at start, once per `RAILWAY_DEPLOYMENT_ID` |
| `RAILWAY_DEPLOYMENT_ID` | set by Railway | compared only, for `RUN_ON_START` |
| `LIVE_RUN` | `off` | `on` serves the live-run routes above; a run starts only once the paid side is ready (503 `not_ready` before) |
| `LIVE_RUN_CALLS`, `LIVE_RUN_MIN_INTERVAL_MS`, `LIVE_RUN_DAILY_CAP` | 20, 180 000, 30 | calls per run (1 to 50), the least time between runs, runs per UTC day; the counters are kept in memory |
| `LIVE_RUN_RESERVE_MICROCCD` | `MAX_PAID_CALLS` × the tab's per-call maximum, at most ¾ of the tab's limit | tab credit a live run must leave for the scheduled report; a run needs credit for its own calls plus this. The cap keeps a report sized to fill the tab (4000 calls at 0.005 CCD on a 20 CCD tab) from refusing every live run: they may use the first quarter of a cycle's credit |
| `LIVE_RUN_SELLER`, `LIVE_RUN_CORS_ORIGINS` | `meter`, `https://app.useopentab.com` | the `SELLERS` id paid (a Meter API seller), and the comma-separated origins allowed to call the routes from a browser |

Logs are JSON lines (agent-kit `createLogger`): payment decisions, planner turns, Claude usage,
settlements. No keys, no prompts, no seller bodies.

## Tests

```sh
pnpm --dir agents/scout exec vitest run
pnpm --dir agents/scout typecheck
LIVE_LLM=1 pnpm --dir agents/scout exec vitest run test/live.test.ts   # real API, a few cents
```

- `test/world.test.ts` runs Scout end to end against the real buyer client, keyd core (in-process
  signers), facilitator (PGlite) and a fake Meter that is the real tab-gate in front of an upstream
  answering in Meter's envelopes, over e2e/local's FakeBureau/FakeNode: one `openTab`, 33 paid calls (14 agents of 5 owners; `owner_keys` once per owner) with zero chain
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
LIVE_LLM=1 pnpm --dir agents/scout run eval                    # needs ANTHROPIC_API_KEY in the environment
EVAL_REPORT_DIR=~/opentab-evals LIVE_LLM=1 pnpm --dir agents/scout run eval   # also writes the JSON reports (outside the repo)
EVAL_STRICT=1 LIVE_LLM=1 pnpm --dir agents/scout run eval      # also fails below the targets in evals/scoring.ts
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

Proven on testnet (the hosted record
[2026-11-28-hosted-211449Z](../../e2e/runs/2026-11-28-hosted-211449Z.md), generated 28 Nov 2026):
Scout's line 3 (agent 1492, opened 25 Nov 2026), its tab 33 with Meter settled eight times
through the live facilitator, its tab 48 with Notary opened by a hosted run and settled, the burst
tab 46 (400 calls on 16 lanes from the operator's machine, 320 of them charged and 80
registry-fallback answers receipted at 0; one `settleTab`, the wallet nonce unchanged by the
calls), and
a RegisterData report anchor from W_scout. Running Scout live yourself needs a funded line, its
session key in keyd, and the wallet's exported key or ccd-signer.

Needs the domain: `PUBLIC_BASE_URL` (the card's interface URL, and so the card bytes and the
`metadata_hash` pinned with `setAgentURI`).
