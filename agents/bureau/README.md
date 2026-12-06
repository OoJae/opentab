# @opentab/agent-bureau

The Bureau agent: explains payment standing from the indexer's facts, takes human-review requests,
and serves the claimant-only DRP-1 route. It moves no money. Its only key, and only when
`DRP_ANCHOR_KEY_FILE` is set, is the anchor account's key for DRP-1 anchors (RegisterData, which
pays a fee); the eligibility attestation path (and its attestor key) lives in `services/verifier`.

- **Explanations are deterministic.** One fixed template per standing state (`no_record`, `clean`,
  `climbing`, `flagged`, `flag_expired`, `flag_cleared`, `cured`), filled from the indexer's
  `GET /v1/standing/:key` (`k`, `openLimits`, `flagUntil`, counters `openDefaults`,
  `defaultsTotal`, `onTimeCycles`, history). No model is involved.
- **Model drafts are optional and labelled (P2).** With `LLM_DRAFTS=on`, `?draft=1` adds a
  plain-language draft from claude-opus-5-5 at effort `low` (structured output, adaptive thinking,
  server-side fallbacks, refusal checked first, through `@opentab/agent-kit`). It is labelled as a
  draft; the facts and template stay authoritative. Drafts are rate limited for all callers
  together (`DRAFTS_PER_HOUR`) and per client (`DRAFTS_PER_CLIENT_PER_HOUR`, a public IPv6 client
  by its /48), and cached per set of facts, and a draft using wording the project never uses about
  standing (the list in `src/drafts.ts`) is discarded.
- **Humans decide reviews.** Review requests are validated and forwarded to the indexer's
  `POST /v1/review`. A decision that changes the record (`clearFlag` or `resolveDefault`) is sent
  on chain by the bureau's admin with the SHA-256 of the written decision record as its evidence
  hash: that one hash is carried on chain, as the evidence hash in the transaction's parameters and
  its `FlagCleared` event; the record stays off chain, and a decision to change nothing sends no
  transaction (`docs/runbooks/review.md`). An operator-only route drafts a non-binding memo for the reviewer: the
  requester's reason reaches the model only as quoted untrusted data, the model lists
  considerations for `clear_flag`, `resolve_default` and `no_change` without recommending one, and
  the contact field never reaches it.

## Routes

| Route | |
|---|---|
| `GET /v1/standing/:key/explain[?draft=1]` | `{ key, state, facts, explanation, generatedBy: 'template', asOf, draft }`; `draft` is null unless asked, else `{ status: 'ok', generatedBy: 'llm-draft', label, summary, nextSteps }` or `{ status: 'unavailable', reason }` |
| `POST /v1/review` | `{ key, reason, contact? }` → `202 { reviewId }` (forwarded to the indexer), or `200 { reviewId, existing: true }` when the key has used up its daily requests: this request was not stored (its reason and contact are not kept), and `reviewId` names the key's open request, which the reviewer decides with the key's whole record |
| `POST /v1/review/memo` | operator only (`Authorization: Bearer $OPERATOR_TOKEN`; 404 when unset): `{ key, reason }` → facts and a labelled non-binding memo |
| `POST /v1/drp/packs` | claimant only (`CCD-TAB-DRP` signed by the seller's pinned session key): see `services/drp` |
| `POST /a2a/v1` | A2A v1.0 JSON-RPC; skills below |
| `GET /cards/<sha256>.json`, `/.well-known/agent-card.json`, `/healthz` | from agent-kit |

Errors are `{ error, message }`: `400 invalid_key | invalid_review | invalid_request`, `401`,
`429 too_many_requests`, `502 incomplete_standing | indexer_invalid`, `503 indexer_unavailable`.

A2A skills (select with `metadata.skillId`; refusals come back as a data part
`{ error, message, status }` with `metadata.outcome = 'refused'`):

- `explain-standing`: text (the key) or data `{ key, draft? }` → text explanation + data answer.
- `review-request`: data `{ key, reason, contact? }` → data `{ reviewId, status: 202 }` (or
  `{ reviewId, existing: true, status: 200 }`).
- `drp-build`: data `{ case, auth }`, `auth` being the `CCD-TAB-DRP` value signed over the RFC 8785
  bytes of `case` → data `{ pack, key, anchored }`.

The card (A2A v1.0) carries the ccd-tab/v1 extension and, once registered, the badge block from
the registry's `build_agent_badge` (`BADGE_PARAMS`).

Logs never carry a standing key (the access log shows `/v1/standing/:key/explain`), a review reason
or contact, or a client's address; the DRP route logs only codes, counts and keyed roots.

**Clients.** Each request, A2A included, is served for one client, found as the indexer finds it
(`clientAddress` in `@opentab/indexer-client`; `TRUST_PROXY`, which on Railway defaults to
`railway`: `X-Real-IP`, which the edge sets and replaces, else the leftmost `X-Forwarded-For`
entry; IPv6 per /64). The Bureau calls the indexer over Railway's private network and passes the
client's address on in `X-Forwarded-For`; the indexer believes it only on a request that did not
come through the public edge (no `X-Real-IP`), so it counts the call against that client, not
against the Bureau.

- Drafts: each client has a share of the hour's drafts (`DRAFTS_PER_CLIENT_PER_HOUR`, default 2; a
  public IPv6 client by its /48, so one site cannot take many shares) before the shared
  `DRAFTS_PER_HOUR` (30). The shared budget caps the model's cost, so callers spread over enough
  addresses (15 IPv4 addresses or /48s at the defaults) can still use it up for an hour; drafts are
  then unavailable and the template answer is given as always.
- Review requests: `REVIEWS_PER_CLIENT_PER_HOUR` (5) per client here, and the indexer's own limits
  per client and per key. The shared `REVIEWS_PER_HOUR` applies only to calls whose client cannot be
  passed on (a private-network caller, or none), so requests spread over many clients cannot shut
  the intake for everyone, as they cannot on the indexer's own route.

**DRP-1 anchors.** With `DRP_ANCHOR_KEY_FILE` (the key export of the anchor account,
`DRP_ANCHOR_ACCOUNT`, default ANCHOR `4HT2tWdv…EVvTh597b9aTaYXMGeo`), every issued pack's root is
anchored with a plain RegisterData `"OTDRP1" ‖ root` from that account, which pays the fee, and the
pack records the transaction (`anchored: true`). The key file is read once at start into keyd's
`KeyFileAccountSigner`; a file for another account, or one that cannot be read, stops the start
with an error naming the variable. Without it, packs carry the anchor payload only. The golden
path's `drp` leg runs the Bureau locally this way (`e2e/testnet/README.md`); the Railway topology
passes the Bureau its own anchor account's key (`SECRET_FILE__DRP_ANCHOR_KEY_FILE`, ANCHOR_DRP
`3mJWFAQp…MuZmRgjE49`, with `DRP_ANCHOR_ACCOUNT` set to it; `infra/railway/topology.ts`).

DRP-1 request nonces are the Bureau's only durable state: a `SqliteNonceStore` at `DRP_NONCE_DB`
(`src/drp.ts`). The image creates `/data` for the node user, and the Railway service has a volume
mounted there (`infra/railway/topology.ts`), so the nonces survive a restart and a redeploy.

## Configuration

| Variable | |
|---|---|
| `PORT` | default 8080 |
| `PUBLIC_BASE_URL` | required; https origin of the agent (every card URL derives from it) |
| `INDEXER_URL` | required; the standing API |
| `BUREAU` | default `<13064,0>` |
| `GRPC_HOST`, `GRPC_PORT` | testnet node for DRP-1 reads |
| `LLM_DRAFTS` | `on`/`off` (default `off`); `on` needs `ANTHROPIC_API_KEY` |
| `ANTHROPIC_API_KEY` | Railway variable; never in the repo |
| `DRAFTS_PER_HOUR` | default 30 (all callers) |
| `DRAFTS_PER_CLIENT_PER_HOUR` | default 2 (one client; a public IPv6 client by its /48) |
| `REVIEWS_PER_HOUR` | default 120 (together, the calls whose client is not passed on to the indexer) |
| `REVIEWS_PER_CLIENT_PER_HOUR` | default 5 (one client; the indexer's own per-client limit) |
| `TRUST_PROXY` | `railway`, `last-hop`, `true` or `false`; unset: `railway` on Railway (its `RAILWAY_ENVIRONMENT_ID` is set), else `false` (the socket address) |
| `OPERATOR_TOKEN` | at least 32 characters; enables the memo route |
| `BADGE_PARAMS` | JSON badge block from `build_agent_badge` |
| `DRP_PATTERN_MIN_ACCOUNTS` | default 2 (never lower) |
| `DRP_ANCHOR_KEY_FILE` | optional; path of the anchor account's key export (owner-only, outside the repository). Set: packs are anchored. Unset: they carry the payload only |
| `DRP_ANCHOR_ACCOUNT` | default ANCHOR (`docs/provenance.md`); the account the key file must be for |
| `DRP_NONCE_DB` | default `/data/drp-nonces.sqlite`: the SQLite file of DRP-1's single-use request nonces, so a request accepted before a restart is still refused after it; its directory must exist and be writable or the Bureau does not start. `memory` keeps them in process only (development; logged as a warning) |
| `LOG_LEVEL` | default `info` |

## Run

```sh
pnpm --dir agents/bureau start                         # tsx src/main.ts (outside the image: set DRP_NONCE_DB)
docker build -f agents/bureau/Dockerfile -t opentab-bureau .
pnpm --dir agents/bureau exec vitest run
pnpm --dir agents/bureau typecheck
LIVE_LLM=1 pnpm --dir agents/bureau exec vitest run test/live.test.ts   # real API, a few cents
```

## Mocked vs live

Tests use a scripted indexer (which records the client address each call passes on),
agent-kit's `FakeClaudeClient` and a stub or real DRP-1 handler over a fake chain (with the SQLite
nonce store in a temp directory, a fake anchor signer, and TEST-ONLY key exports for the anchor
key checks); nothing calls the API (the `LIVE_LLM=1` test is skipped by default) or the chain.

## Proven on testnet

- Registered as agent token 1496 (owner `O4`, wallet `W_bureau`) with a signed card
  (`docs/deployments/testnet.json`, `infra/cards/bureau/`), served at
  `https://bureau.useopentab.com`, which answered `/healthz` with card `62b8636a…239afd` on
  29 Nov 2026.
- An anchored DRP-1 pack: on 20 Nov 2026 the golden path's `drp` leg ran the Bureau locally, which
  built a pack for two owner accounts from chain data and anchored its root from ANCHOR
  (`487719b4…36fc`); `drp verify --check-anchor` passed (`docs/decisions.md`, 20 Nov 2026;
  [`2026-11-20-golden-path-extended-082242Z`](../../e2e/runs/2026-11-20-golden-path-extended-082242Z.md)).

Still open: an anchored pack issued by the Railway service itself from ANCHOR_DRP (the topology
passes the key; no such pack is recorded yet), and the per-client limits behind Railway's edge,
which are tested here with the edge's headers but not yet measured live.
