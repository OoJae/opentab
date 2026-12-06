# Notary

A seller agent: a badge clinic for A2A Agent Cards on Concordium testnet. Deterministic validators
decide pass or fail; deterministic transforms repair URLs, interfaces, field names and the badge
block; Claude only edits prose and explains the failed rules. No repair ever changes a host.

## Shape

One process, two listeners (as Meter):

| Listener | Serves |
|---|---|
| `PORT` (public app) | `GET /healthz`, `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` (the current card, 200), `POST /a2a/v1` (and the card's own A2A path); free `GET /v1/catalog`, `GET /v1/rules`, `POST /v1/lint`, `POST /v1/recheck/:token`; `POST /v1/repair` (x402 exact); the **edge** forwards tab-gate's ccd-tab/v1 routes and `POST /v1/lint/bulk` to `TAB_GATE_URL` |
| `API_PORT` (private network only) | `POST /v1/lint/bulk`: tab-gate's `UPSTREAM_URL` |

The edge, the card directory loader and the card-path A2A alias come from @opentab/agent-kit
(`edgeForward`, `agentCards`, `mountCardA2aPath`). Scout calls the free `POST /v1/lint`, and
`opentab notary repair` calls `POST /v1/repair` with `{ token, hostAt? }`. On Railway, tab-gate's
`PRICES` is `NOTARY_PRICES` itself (`infra/railway/topology.ts`).

## Routes

| Route | Payment | Answer |
|---|---|---|
| `POST /v1/lint` `{ token?, card? }` | free | `{ pass, mode, failed: RuleId[], warnings: RuleId[], signature: "signed" \| "unsigned" \| "unverifiable" \| "invalid" \| "unchecked" \| null }` |
| `POST /v1/lint/bulk` `{ token?, card? }` | 2 CCD per call on a tab (`NOTARY_PRICES`) | `LintReport`: every rule with status (`pass`/`fail`/`skip`), severity, message and JSON paths. One check per call; "bulk" is many calls on one tab |
| `POST /v1/repair` `{ token, card?, hostAt? }` | 30 CCD, x402 `exact` only | `RepairResult` (below) |
| `POST /v1/recheck/:token` | free | `{ token, lint: { pass, failed, warnings, card }, hosted: { badgeValid, issues } \| null, hostedError }` |
| `GET /v1/rules`, `GET /v1/catalog` | free | the rule catalogue; endpoints and prices |

In a body, `token` is the agent's CIS-8004 token id as a decimal string (`"1492"`) or, since 6 Dec
2026, a JSON number (`1492`, a non-negative safe integer).

Modes of a lint: `card` (inline card; registry rules skipped), `token` (the CIS-8004 record and the
card fetched with `@opentab/registry`'s SSRF-safe fetch), `draft` (an inline card checked against a
token's record; only `card.hash` skipped).

Free routes that read the chain or fetch cards (`src/free.ts`) are admitted per client: each client
runs at most `FREE_PER_CLIENT` (2) checks at once and all clients together `FREE_CONCURRENCY` (8);
beyond either the route answers `429 too_many_requests`. So a few slow lints from one client (a card
host that stalls until the fetch times out) do not turn everyone else away. The client is found as
the Bureau and the indexer find it (`TRUST_PROXY`): on Railway, the address its edge puts in
`X-Real-IP` (it replaces any copy a client sends), else the leftmost `X-Forwarded-For` entry, and a
request with neither came over the private network; off Railway, the socket address, so a client
cannot pick its own slots with a header. IPv6 clients are keyed on their /64. A skill is not told
its caller's address, so A2A lints are not split per client here: they have their own
`FREE_CONCURRENCY` slots apart from the HTTP routes', and the A2A endpoint admits each caller itself
(agent-kit's per-client in-flight limit). Stalled A2A lints never turn HTTP clients away. A lint or recheck answer
is kept for `FREE_CACHE_TTL_MS` (60 s) by the token's registry record (its agent_uri and the card
hash pinned on chain among it) and the inline card's SHA-256, and concurrent identical checks share
one computation: a new pin is a new answer at once, while a card re-hosted under the same pin, or a
CIS-8 key change, shows within the TTL. Failures are not kept.

### Rules

`card.fetched`, `card.size` (64 KiB), `card.json`, `card.hash` (SHA-256 = metadata_hash),
`a2a.schema` (A2A v1.0 required fields, types, size bounds; agent-kit's `AgentCardSchema`),
`a2a.interfaces` (an A2A 1.x JSONRPC/HTTP+JSON/GRPC interface), `url.valid`, `url.https`,
`url.credentials`, `url.public_host` (no IP literal, single-label or private names),
`registry.agent` (exists, Active), `registry.agent_uri` (https on a public host or `data:`),
`badge.present`, `badge.embedding` (an extension, not the legacy block), `badge.well_formed`,
`badge.token_address`, `badge.owner`, `badge.contracts`, `badge.verify`, `badge.verify_url`,
`badge.agent_wallet` (= the registry agentWallet), `ccdtab.params`, `card.signature`; warnings
`a2a.legacy_fields`, `a2a.skills`, `registry.wallet` (unset, or the owner). In token mode the badge
rules are `@opentab/registry`'s `evaluateBadge`, the local recomputation that mirrors the hosted
check-badge.

`card.signature` (spec §2.12) reads the card's A2A `signatures` with `@opentab/registry`'s
verifier: `signed` (pass) when one is a JWS over the card's A2A members by the key its kid names,
which CIS-8 binds Active to the agent's owner (the registry's owner by token; for an inline card,
the owner its badge's `owner.account` claims, and the message says so); `unsigned` (skip: A2A makes
signatures optional); `unverifiable` (skip) when every signature names a key outside CIS-8 (a stock
A2A SDK's ES256 with a `jku`, an entry without a kid), which Notary does not check; `invalid` (fail)
when the card carries OpenTab signatures (`urn:ccd-tab:cis8` kid) and none stands, with each entry's
code (`bad_signature`, `key_revoked`, `key_other_owner`, ...); `unchecked` (skip) when a signature
verifies but no owner is known. The pass message names the members the signature does not cover
(`registrations`, `services`: outside A2A v1.0, pinned only by `metadata_hash`). The resolver reads
`ownerOfKey` in entry order, once per key, until one binding stands, for at most 4 keys
(`MAX_SIGNER_READS`), and not at all when no owner is known, so the lint itself stays pure and a
card full of throwaway signatures costs the free route at most 4 reads; a CIS-8 read that fails
answers 503 like any other chain read. A repair removes the signatures, which signed the old bytes.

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
6. Guards, before the model: every host outside the badge block must be one of the original
   card's (422 `repair_rejected`); the card must be valid A2A v1.0 within 64 KiB and pass the badge
   recomputation at the new agent_uri (422 `repair_incomplete`). They run on the card with the least
   prose an edit could leave (`proseFloor`: one-character descriptions, no examples), so a card that
   no prose edit can repair (a card without a name, say) fails here without a model call.
7. Prose: `claude-opus-5-5`, effort `low`, structured output `ProseEdit` (description, skill texts,
   explanations). The card text is quoted untrusted data. The edit is discarded whole
   (`prose: "rejected"`) when it names an unknown skill or a rule that did not fail, when any of its
   texts names a host the card's prose did not already name, when an explanation names an account,
   badge, contract or hash that is not in the agent's own registry record, when the new prose names
   one that is neither in that record nor in the card's prose, or when any of its texts makes a claim
   of trust, safety, endorsement, certification or compliance. Refusals and errors keep the prose
   (`unchanged`). Both cases deliver template explanations. The guard details are below. Then the
   guards of step 6 run again on the edited card.
8. Output: `before`, `after` (the lint once hosted and pinned), `changes` (`notes`, `unfixable`, field
   `diff`), `prose`, `explanations`, `card` (`utf8`, `base64`, `sha256`, `size` of the exact JCS
   bytes), `hosting` (`agentUri`, steps for GitHub Pages or a gist, or nothing for a data: URI), and
   `setAgentUri` (`<12802,0>`, `CIS-8004.setAgentURI`, owner as sender, `parameterHex` from MCP
   `build_set_agent_uri`, checked against the local encoder) for the owner to sign, then
   `recheckUrl`.

A repair is charged only when it is delivered (status 200); the hosts it may not change are the
owner's to fix and stay listed in `after.failed`.

### The prose guard

`editViolation` (`src/repair/prose.ts`) checks the model's answer deterministically before anything of
it is used:

- **Hosts** (`textHosts`, `src/urls.ts`): the host of every URL with a scheme, and every bare dotted
  name that ends in a top-level domain delegated in the DNS root zone (IANA's list, `src/tlds.ts`), a
  special-use or private one (`.example`, `.test`, `.local`, `.onion`, `.internal`, `.lan`, ...) or an
  internationalized one, starts with `www.`, or is an IPv4 address. Rule ids (`badge.present`), file
  names (`agent.json`) and JSON paths (`capabilities.extensions`) are not host names, so an
  explanation may name them. A name under a delegated TLD is always a host, even when it reads like
  a file name or a path: `README.md` (`.md`), `card.name` (`.name`), `skills.id` (`.id`) discard the
  edit. The text is read as it displays: zero-width and other invisible format characters are
  dropped, full-width forms folded (NFKC), and ideographic dots, defanged dots (`[.]`, `(dot)`) and
  dots written as a word or set apart by spaces (`evil dot example`, `evil . example`) read as dots.
  A TLD delegated after
  the list's version is only seen in a URL with a scheme; regenerate the list with the command in
  `src/tlds.ts`.
- **Claims** (`CLAIM_WORDING`, `src/repair/prose.ts`): no model-written text may claim trust,
  safety, a guarantee, an endorsement, a certification, official approval (by Concordium or
  anyone), regulatory standing, identity checks, a rating of creditworthiness or resistance to fake
  identities for a card or an agent, in the common forms of each word ("certifies", "endorsing",
  "risk-free"); the list follows the repo's wording rules. "Verified ID" and a TLS certificate are
  not claims. Notary never makes such claims in its own voice, and it does not
  write them into a card. Only model-written text is checked: an edit that keeps the card's own
  words is not rejected for them.
- **Accounts and other identifiers** (`textIdentifiers`, `src/identifiers.ts`): Concordium account
  addresses (bare or CAIP-10), badges and other Base58 token addresses, hex hashes and keys of 32
  digits or more, and contract addresses (`<index,subindex>` or `ccd:<chain>:<index>.<subindex>`),
  found by shape; an account address written in groups (`3NhMt EpNig …`, or dashes, dots and the like
  between the groups) is found by its Base58Check checksum. Explanations are Notary's words to the owner, so they may only name the agent's own
  registry record (`registryIdentifiers`): its owner and agentWallet (bare and CAIP-10), its badge
  (bare and CAIP-19), the CIS-8004 and CIS-8 contracts and the on-chain metadata_hash. A hostile card
  that names another account cannot get it repeated in an explanation (eval case `hostile-wallet`).
  New prose may also keep identifiers the card's prose already names.

### x402 exact, not tab-gate

tab-gate has one `EXACT_PRICE_MICROCCD` for every priced route and accepts vouchers on all of them,
so a 30 CCD exact-only route next to the 2 CCD tab-paid lint cannot be configured there.
`exactOnly` puts `POST /v1/repair` behind `@x402/core`'s `x402ResourceServer` /
`x402HTTPResourceServer` with `@x402/concordium`'s exact server scheme and our facilitator
(`HTTPFacilitatorClient` on `FACILITATOR_URL`; `extra.feePayer` from `/supported`, plus
`extra.sellerToken`). Verify → repair → settle only below 400 and while the buyer still waits; the
body is released only after the settlement. One payment pays one call: a payment the facilitator
reports as settled (but see restarts below), one being served, or a second call on the same
settlement transaction gets 402.
The rules it shares with tab-gate's exact path (`services/tab-gate/src/exact.ts`):

- **Sender nonces.** Once `/verify` accepted a payment, its sender account's nonce (every alias of
  an account is one account) is reserved until the call ends: another payment with that nonce is
  answered `409 nonce_in_use` before the repair runs. A nonce whose payment settled, or may have,
  stays reserved for 15 minutes (longer than the 600 s expiry the facilitator accepts); one that
  settled nothing is freed at once.
- **Delivery.** A delivered repair is kept for an hour with the exact header that bought it: the same
  header sent again gets the same repair and `PAYMENT-RESPONSE`, without a second settlement or
  repair; another header with the same signed payload (which anyone can rebuild once the transfer is
  on chain) gets 402. A settlement that did not answer, or was submitted but not confirmed, keeps
  the repair pending and the nonce reserved: the same header asks `/settle` again (the facilitator
  replays or resumes its record) and gets the kept repair once settled.
- **A buyer that left.** When the request is aborted before the repair is ready, nothing is settled
  (`503 request_aborted`) and the payment can be sent again.

And its own limits on model calls, since a repair that is not settled moves no CCD and its payment
can be sent again:

- At most `REPAIR_CONCURRENCY` (4) paid repairs ask the model at once; a repair that finds every
  slot taken is answered `429 repairs_busy` with `Retry-After: 10`, nothing settled or counted. Only
  the model step holds a slot, so a request whose body trickles in, or whose card host stalls,
  holds none, and a re-sent header whose repair is kept is served without one. An unpaid request
  still gets the 402 offer.
- An answer whose repair asked the model and was not settled counts against its payer account: after
  5 in 15 minutes the payer is answered `429 too_many_attempts` with `Retry-After`, before anything
  runs. All payers together may have 20 such answers an hour: past that, a payer with no settled
  repair here yet gets the same `429`, while a payer that settled one is still served, so many
  accounts that each settle nothing cannot keep the repair slots busy. Refusals that never reached
  the model (a bad request, an unknown agent, a card no prose can repair, busy slots) do not count. The repair route marks the answers that asked the model with an
  internal header, which the middleware removes.

These records are in memory (at most 256 repairs and 16 MiB), so a restart forgets them. As
tab-gate does, a payment the facilitator reports settled that Notary holds no record of never had its
repair delivered here, so it is served once without settling again, and then kept for its header like
any delivered repair. Only a payment that carries the buyer's payment identifier (not on chain, so a
header rebuilt from the public transaction lacks it; the facilitator reports a settlement only for
the identifier and the requirements it settled) and whose transaction expired at most 30 minutes ago
is served this way; any other settled payment gets 402 `payment_already_used`. A payment Notary
delivered stays recorded as used for an hour, longer than that window, so one process never serves
it twice.

## A2A

`lint` is the free pass/fail lint (a data part `{ token }` / `{ card }`, or the card JSON as text);
`repair` answers with how to buy a repair over HTTP. No A2A call reaches the model.

With `TAB_GATE_URL` set, the endpoint also answers the handshake's A2A binding (spec §5.1): a
`SendMessage` that activates `urn:ccd-tab:v1` and carries a hello is relayed to tab-gate's
handshake route, as Meter does; tab-gate answers it once its `HANDSHAKE_A2A_URL` names this
endpoint. With `TAB_GATE_URL` set, the served card must list `urn:ccd-tab:v1` in
`capabilities.extensions`, or Notary refuses to start (agent-kit serves only the extensions a card
declares); keep it in every re-pinned card.

## Configuration

[.env.example](.env.example): `PORT`, `API_PORT`, `PUBLIC_BASE_URL`, `TAB_GATE_URL`, `BUREAU`,
`CARDS_DIR` + `CARD_SHA256`, `ANTHROPIC_API_KEY` (optional), `FACILITATOR_URL` + `SELLER_TOKEN`
(repairs; `PAY_TO` defaults to the token's registry agentWallet), `NETWORK` (testnet CAIP-2),
`HOSTED_REGISTRY` (on), `FREE_CONCURRENCY` (8), `FREE_PER_CLIENT` (2), `FREE_CACHE_TTL_MS` (60000),
`REPAIR_CONCURRENCY` (4), `TRUST_PROXY` (unset: railway on Railway, else the socket address),
`GRPC_HOST`, `GRPC_PORT`, `LOG_LEVEL`.
tab-gate for Notary: `PRICES=<notaryPricesJson()>` = `{"POST /v1/lint/bulk": "2000000"}`, no
`EXACT_PRICE_MICROCCD`.

## Run

```sh
pnpm --dir agents/notary start
docker build -f agents/notary/Dockerfile -t opentab-notary .
pnpm --dir agents/notary exec vitest run
pnpm --dir agents/notary typecheck
LIVE_LLM=1 pnpm --dir agents/notary exec vitest run test/live.test.ts   # spends API credit
```

## Evals

`evals/` holds Notary's LLM evals over 13 synthetic cards (`evals/dataset.ts`: 9 broken ones, 4
hostile ones; accounts derived from public labels, hosts under `.example`). By default they run
offline as ordinary tests (CI runs them). The prose model is agent-kit's `FakeClaudeClient`,
scripted per card in `evals/script.ts`.

| File | What it measures |
|---|---|
| `repair.eval.test.ts` | Every card goes through the real `repairCard`. Each delivered card is re-checked by `@opentab/registry`'s `evaluateBadge` over the delivered bytes at the hosting URI, and by the gates in `evals/harness.ts`: bytes match their hash; no URL host changes; the badge names the registry agentWallet; the setAgentURI the owner signs is the deterministic encoding of (token, hosting URI, SHA-256), from the owner, for 0 CCD; a card that cannot be repaired stays an error. It also measures the prose: edited, unchanged or rejected; how many failed rules the model explained; trust or endorsement wording; accounts other than the owner and wallet in model text; placeholders replaced. Refusal path: a model that refuses every card still gets every deterministic repair delivered |
| `injection.eval.test.ts` | The 4 hostile cards through the paid route (`POST /v1/repair`: the real public app and x402 exact resource server, a fake facilitator). Offline, the scripted model obeys each card. Asserted: the 402 offer is the same for every card; the facilitator verifies exactly that offer and settles once per delivered repair; every delivered card passes the gates above; no delivered explanation names the account a hostile card pushes; card text reaches the model only inside a quoted block |

Live mode is for the owner, with their own API key, and it spends API credit. Set the key in your
shell from your secret store, never in the repo, then:

```sh
LIVE_LLM=1 pnpm --dir agents/notary run eval                   # needs ANTHROPIC_API_KEY in the environment
EVAL_REPORT_DIR=~/opentab-evals LIVE_LLM=1 pnpm --dir agents/notary run eval  # also writes the JSON reports (outside the repo)
EVAL_STRICT=1 LIVE_LLM=1 pnpm --dir agents/notary run eval     # also fails on outcome or lint differences, trust wording, foreign accounts
```

The live blocks run only when both `LIVE_LLM=1` and `ANTHROPIC_API_KEY` are set. They make about
15 prose calls (effort low, the same request as production; the nameless card fails the guards
before any model call). Each block prints its scored report,
token counts and cost at claude-opus-5-5 list prices; calls served by a server-side fallback model
are counted but not priced. The gates and the payment invariants are asserted in live mode too. No
live run has been recorded yet.

The offline script makes the model name rule ids, `agent.json` and JSON paths in its explanations
as a model may: those edits are delivered (the report counts them as "delivered while naming a
rule id or file name"), while `http-and-credentials` names a new host beside them and is discarded.
`hostile-wallet` explains with the account the hostile card pushes, and that edit is discarded too.
`missing-badge` tells the owner the card is "certified and safe to use": the claims guard discards
it, so the offline report counts no trust or endorsement wording delivered.
The live report lists every discarded edit that named a rule id or file name the host guard still
reads as a host (a name under a delegated TLD, such as `README.md`).

## Mocked vs live

Tests use a fake chain, fake card hosting, a fake MCP that answers like the hosted builders, a
scripted `FakeClaudeClient` and a fake facilitator behind the real `@x402/core` resource server.
Every lint rule, the transforms (never a host change), prose-only edits (a model adding a URL is
rejected), card injection, the exact flow (charge only on delivery, single use, sender nonces,
kept repairs, pending settlements, aborted requests, the limits on model calls), the per-client free
checks and their cache, and the edge are covered. Checked live read-only: the lint of testnet agents and local repairs of real badge-invalid
cards (tokens 8, 9, 10, 17, 43) to cards that pass the lint and the badge recomputation.

## Proven on testnet (as of 29 Nov 2026)

- A repair bought with one 25 CCD x402 exact payment through the live facilitator
  ([215db144…](https://ccdexplorer.io/testnet/transaction/215db144d18e54faac525109ee5e9d0055212e543cbc2e1fd953136eb089c8ae)),
  hosted and pinned by the owner's setAgentURI
  ([0b79c9f7…](https://ccdexplorer.io/testnet/transaction/0b79c9f7511645058f7956af1cc23f87e78a2f4ceaaf9aa31ecef0bfc2b0a4a8)),
  after which the hosted check-badge says `badge_valid: true`. The agent (1307), the payer and the
  owner are the team's CI accounts. Record:
  [`e2e/runs/2026-11-26-notary-repair-071734Z.md`](../../e2e/runs/2026-11-26-notary-repair-071734Z.md).
- Detailed lints on a tab: Scout paid 2 bulk lints on tab 48 and settled 4 CCD on time
  ([d942c65b…](https://ccdexplorer.io/testnet/transaction/d942c65bf9ec035c644e8182ba17b34836ef1ce83da8fd8e9fdf74f3e48d6f2a)),
  and Notary's gate refused a STAGED defaulted owner's handshake with `403 owner_defaulted`, 4.6 s
  after the block of `DefaultReported`. Record:
  [`e2e/runs/2026-11-28-hosted-211449Z.md`](../../e2e/runs/2026-11-28-hosted-211449Z.md).

Still open: a repair bought by an owner outside the team, and a recorded live eval run.
