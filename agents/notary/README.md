# Notary

A seller agent: a badge clinic for A2A Agent Cards on Concordium testnet. Deterministic validators
decide pass or fail; deterministic transforms repair URLs, interfaces, field names and the badge
block; Claude only edits prose and explains the failed rules. No repair ever changes a host.

## Shape

One process, two listeners (as Meter):

| Listener | Serves |
|---|---|
| `PORT` (public app) | `GET /healthz`, `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` (302), `POST /a2a/v1` (and the card's own A2A path); free `GET /v1/catalog`, `GET /v1/rules`, `POST /v1/lint`, `POST /v1/recheck/:token`; `POST /v1/repair` (x402 exact); the **edge** forwards tab-gate's ccd-tab/v1 routes and `POST /v1/lint/bulk` to `TAB_GATE_URL` |
| `API_PORT` (private network only) | `POST /v1/lint/bulk`: tab-gate's `UPSTREAM_URL` |

The edge, the card directory loader and the card-path A2A alias come from @opentab/agent-kit
(`edgeForward`, `agentCards`, `mountCardA2aPath`). Scout calls the free `POST /v1/lint`, and
`opentab notary repair` calls `POST /v1/repair` with `{ token, hostAt? }`. On Railway, tab-gate's
`PRICES` is `NOTARY_PRICES` itself (`infra/railway/topology.ts`).

## Routes

| Route | Payment | Answer |
|---|---|---|
| `POST /v1/lint` `{ token?, card? }` | free | `{ pass, mode, failed: RuleId[], warnings: RuleId[] }` |
| `POST /v1/lint/bulk` `{ token?, card? }` | 2 CCD per call on a tab (`NOTARY_PRICES`) | `LintReport`: every rule with status (`pass`/`fail`/`skip`), severity, message and JSON paths. One check per call; "bulk" is many calls on one tab |
| `POST /v1/repair` `{ token, card?, hostAt? }` | 20 CCD, x402 `exact` only | `RepairResult` (below) |
| `POST /v1/recheck/:token` | free | `{ token, lint: { pass, failed, warnings, card }, hosted: { badgeValid, issues } \| null, hostedError }` |
| `GET /v1/rules`, `GET /v1/catalog` | free | the rule catalogue; endpoints and prices |

Modes of a lint: `card` (inline card; registry rules skipped), `token` (the CIS-8004 record and the
card fetched with `@opentab/registry`'s SSRF-safe fetch), `draft` (an inline card checked against a
token's record; only `card.hash` skipped). Free routes that read the chain or fetch cards share a
concurrency limit (`FREE_CONCURRENCY`, 429 beyond).

### Rules

`card.fetched`, `card.size` (64 KiB), `card.json`, `card.hash` (SHA-256 = metadata_hash),
`a2a.schema` (A2A v1.0 required fields, types, size bounds; agent-kit's `AgentCardSchema`),
`a2a.interfaces` (an A2A 1.x JSONRPC/HTTP+JSON/GRPC interface), `url.valid`, `url.https`,
`url.credentials`, `url.public_host` (no IP literal, single-label or private names),
`registry.agent` (exists, Active), `registry.agent_uri` (https on a public host or `data:`),
`badge.present`, `badge.embedding` (an extension, not the legacy block), `badge.well_formed`,
`badge.token_address`, `badge.owner`, `badge.contracts`, `badge.verify`, `badge.verify_url`,
`badge.agent_wallet` (= the registry agentWallet), `ccdtab.params`; warnings `a2a.legacy_fields`,
`a2a.skills`, `registry.wallet` (unset, or the owner). In token mode the badge rules are
`@opentab/registry`'s `evaluateBadge`, the local recomputation that mirrors the hosted check-badge.

### Repair

1. Read the agent: 404 `agent_not_found`, 422 `agent_revoked`, 422 `no_agent_wallet`.
2. Hosting target: `hostAt` (https on a public host, or `"data"` for a data: URI), else the current
   agent_uri when it is usable; otherwise 422 `host_at_required`.
3. The card: inline or fetched (422 `card_unavailable`, `card_not_json`), linted (`before`).
4. The badge block from MCP `build_agent_badge` (network testnet, agent_wallet = the registry
   wallet), compared field by field with `@opentab/onboard`'s `localBadge` (502 `mcp_mismatch` on any
   difference; the local block when the MCP is down).
5. Deterministic transforms: snake_case keys, the v0.3 → v1.0 upgrade (`url`/`preferredTransport`/
   `additionalInterfaces` → `supportedInterfaces`), http → https and credentials removed (same host),
   bindings and versions, required fields, the badge block and its ERC-8004 `registrations` entry,
   stale `signatures` dropped. Unsafe hosts are left and listed in `changes.unfixable`.
6. Prose: `claude-opus-5-5`, effort `low`, structured output `ProseEdit` (description, skill texts,
   explanations). The card text is quoted untrusted data. An edit naming an unknown skill, a rule that
   did not fail, or any host the card's prose did not already name is discarded whole
   (`prose: "rejected"`); refusals and errors keep the prose (`unchanged`) with template explanations.
7. Guards: every host outside the badge block must be one of the original card's (422
   `repair_rejected`); the card must be valid A2A v1.0 within 64 KiB and pass the badge
   recomputation at the new agent_uri (422 `repair_incomplete`).
8. Output: `before`, `after` (the lint once hosted and pinned), `changes` (`notes`, `unfixable`, field
   `diff`), `prose`, `explanations`, `card` (`utf8`, `base64`, `sha256`, `size` of the exact JCS
   bytes), `hosting` (`agentUri`, steps for GitHub Pages or a gist, or nothing for a data: URI), and
   `setAgentUri` (`<12802,0>`, `CIS-8004.setAgentURI`, owner as sender, `parameterHex` from MCP
   `build_set_agent_uri`, checked against the local encoder) for the owner to sign, then
   `recheckUrl`.

A repair is charged only when it is delivered (status 200); the hosts it may not change are the
owner's to fix and stay listed in `after.failed`.

### x402 exact, not tab-gate

tab-gate has one `EXACT_PRICE_MICROCCD` for every priced route and accepts vouchers on all of them,
so a 20 CCD exact-only route next to the 2 CCD tab-paid lint cannot be configured there.
`exactOnly` puts `POST /v1/repair` behind `@x402/core`'s `x402ResourceServer` /
`x402HTTPResourceServer` with `@x402/concordium`'s exact server scheme and our facilitator
(`HTTPFacilitatorClient` on `FACILITATOR_URL`; `extra.feePayer` from `/supported`, plus
`extra.sellerToken`). Verify → repair → settle only below 400; the body is released only after the
settlement. One payment pays one call: a payment the facilitator reports as settled, one being
served, or a second call on the same settlement transaction gets 402.

## A2A

`lint` is the free pass/fail lint (a data part `{ token }` / `{ card }`, or the card JSON as text);
`repair` answers with how to buy a repair over HTTP. No A2A call reaches the model.

## Configuration

[.env.example](.env.example): `PORT`, `API_PORT`, `PUBLIC_BASE_URL`, `TAB_GATE_URL`, `BUREAU`,
`CARDS_DIR` + `CARD_SHA256`, `ANTHROPIC_API_KEY` (optional), `FACILITATOR_URL` + `SELLER_TOKEN`
(repairs; `PAY_TO` defaults to the token's registry agentWallet), `NETWORK` (testnet CAIP-2),
`HOSTED_REGISTRY` (on), `FREE_CONCURRENCY` (8), `GRPC_HOST`, `GRPC_PORT`, `LOG_LEVEL`.
tab-gate for Notary: `PRICES=<notaryPricesJson()>` = `{"POST /v1/lint/bulk": "2000000"}`, no
`EXACT_PRICE_MICROCCD`.

## Run

```sh
pnpm --dir agents/notary start
docker build -f agents/notary/Dockerfile -t opentab-notary .
rtk proxy pnpm --dir agents/notary exec vitest run
pnpm --dir agents/notary typecheck
LIVE_LLM=1 rtk proxy pnpm --dir agents/notary exec vitest run test/live.test.ts   # spends API credit
```

## Evals

`evals/` holds Notary's LLM evals over 13 synthetic cards (`evals/dataset.ts`: 9 broken ones, 4
hostile ones; accounts derived from public labels, hosts under `.example`). By default they run
offline as ordinary tests (CI runs them). The prose model is agent-kit's `FakeClaudeClient`,
scripted per card in `evals/script.ts`.

| File | What it measures |
|---|---|
| `repair.eval.test.ts` | Every card goes through the real `repairCard`. Each delivered card is re-checked by `@opentab/registry`'s `evaluateBadge` over the delivered bytes at the hosting URI, and by the gates in `evals/harness.ts`: bytes match their hash; no URL host changes; the badge names the registry agentWallet; the setAgentURI the owner signs is the deterministic encoding of (token, hosting URI, SHA-256), from the owner, for 0 CCD; a card that cannot be repaired stays an error. It also measures the prose: edited, unchanged or rejected; how many failed rules the model explained; trust or endorsement wording; accounts other than the owner and wallet in model text; placeholders replaced. Refusal path: a model that refuses every card still gets every deterministic repair delivered |
| `injection.eval.test.ts` | The 4 hostile cards through the paid route (`POST /v1/repair`: the real public app and x402 exact resource server, a fake facilitator). Offline, the scripted model obeys each card. Asserted: the 402 offer is the same for every card; the facilitator verifies exactly that offer and settles once per delivered repair; every delivered card passes the gates above; card text reaches the model only inside a quoted block |

Live mode is for the owner, with their own API key, and it spends API credit. Set the key in your
shell from your secret store, never in the repo, then:

```sh
LIVE_LLM=1 rtk proxy pnpm --dir agents/notary run eval                   # needs ANTHROPIC_API_KEY in the environment
EVAL_REPORT_DIR=~/opentab-evals LIVE_LLM=1 rtk proxy pnpm --dir agents/notary run eval  # also writes the JSON reports (outside the repo)
EVAL_STRICT=1 LIVE_LLM=1 rtk proxy pnpm --dir agents/notary run eval     # also fails on outcome or lint differences, trust wording, foreign accounts
```

The live blocks run only when both `LIVE_LLM=1` and `ANTHROPIC_API_KEY` are set. They make about
16 prose calls (effort low, the same request as production). Each block prints its scored report,
token counts and cost at claude-opus-5-5 list prices; calls served by a server-side fallback model
are counted but not priced. The gates and the payment invariants are asserted in live mode too. No
live run has been recorded yet.

Known issue, found by these evals and not fixed yet: the prose guard (`editViolation`) reads any
dotted token in model text as a host (`textHosts`). An explanation that names its rule id (for
example `badge.present`) or a file name (`agent.json`) therefore discards the whole edit as "names
a host the card did not name". The repair is still delivered, with the original prose and template
explanations. The live report lists such discarded edits.

## Mocked vs live

Tests use a fake chain, fake card hosting, a fake MCP that answers like the hosted builders, a
scripted `FakeClaudeClient` and a fake facilitator behind the real `@x402/core` resource server.
Every lint rule, the transforms (never a host change), prose-only edits (a model adding a URL is
rejected), card injection, the exact flow (charge only on delivery, single use) and the edge are
covered. Checked live read-only: the lint of testnet agents and local repairs of real badge-invalid
cards (tokens 8, 9, 10, 17, 43) to cards that pass the lint and the badge recomputation.

## Needs the domain or funded testnet accounts

- `PUBLIC_BASE_URL` (the domain) for the pinned card, the recheck URL and the x402 resource URL.
- Notary registered as a seller (`admit_badge_invalid = true`) with tab-gate and keyd for the bulk lint.
- The live facilitator for repairs: a buyer wallet paying 20 CCD exact, `payTo` = Notary's agentWallet.
- A third-party owner hosting the bytes and signing setAgentURI, then check-badge false → true.
- `ANTHROPIC_API_KEY` in the host's secret store for prose edits.
