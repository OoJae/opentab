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
  draft; the facts and template stay authoritative. Drafts are rate limited (`DRAFTS_PER_HOUR`)
  and cached per set of facts, and a draft using wording the project never uses about standing
  (credit score, guaranteed, frozen everywhere, KYC, ...) is discarded.
- **Humans decide reviews.** Review requests are validated and forwarded to the indexer's
  `POST /v1/review`. An operator-only route drafts a non-binding memo for the reviewer: the
  requester's reason reaches the model only as quoted untrusted data, the model lists
  considerations for `clear_flag`, `resolve_default` and `no_change` without recommending one, and
  the contact field never reaches it.

## Routes

| Route | |
|---|---|
| `GET /v1/standing/:key/explain[?draft=1]` | `{ key, state, facts, explanation, generatedBy: 'template', asOf, draft }`; `draft` is null unless asked, else `{ status: 'ok', generatedBy: 'llm-draft', label, summary, nextSteps }` or `{ status: 'unavailable', reason }` |
| `POST /v1/review` | `{ key, reason, contact? }` → `202 { reviewId }` (forwarded to the indexer) |
| `POST /v1/review/memo` | operator only (`Authorization: Bearer $OPERATOR_TOKEN`; 404 when unset): `{ key, reason }` → facts and a labelled non-binding memo |
| `POST /v1/drp/packs` | claimant only (`CCD-TAB-DRP` signed by the seller's pinned session key): see `services/drp` |
| `POST /a2a/v1` | A2A v1.0 JSON-RPC; skills below |
| `GET /cards/<sha256>.json`, `/.well-known/agent-card.json`, `/healthz` | from agent-kit |

Errors are `{ error, message }`: `400 invalid_key | invalid_review | invalid_request`, `401`,
`429 too_many_requests`, `502 incomplete_standing | indexer_invalid`, `503 indexer_unavailable`.

A2A skills (select with `metadata.skillId`; refusals come back as a data part
`{ error, message, status }` with `metadata.outcome = 'refused'`):

- `explain-standing`: text (the key) or data `{ key, draft? }` → text explanation + data answer.
- `review-request`: data `{ key, reason, contact? }` → data `{ reviewId, status: 202 }`.
- `drp-build`: data `{ case, auth }`, `auth` being the `CCD-TAB-DRP` value signed over the RFC 8785
  bytes of `case` → data `{ pack, key, anchored }`.

The card (A2A v1.0) carries the ccd-tab/v1 extension and, once registered, the badge block from
the registry's `build_agent_badge` (`BADGE_PARAMS`).

Logs never carry a standing key (the access log shows `/v1/standing/:key/explain`), a review reason
or contact; the DRP route logs only codes, counts and keyed roots.

**DRP-1 anchors.** With `DRP_ANCHOR_KEY_FILE` (the key export of the anchor account,
`DRP_ANCHOR_ACCOUNT`, default ANCHOR `4HT2tWdv…EVvTh597b9aTaYXMGeo`), every issued pack's root is
anchored with a plain RegisterData `"OTDRP1" ‖ root` from that account, which pays the fee, and the
pack records the transaction (`anchored: true`). The key file is read once at start into keyd's
`KeyFileAccountSigner`; a file for another account, or one that cannot be read, stops the start
with an error naming the variable. Without it, packs carry the anchor payload only. The golden
path's `drp` leg runs the Bureau locally this way (`e2e/testnet/README.md`); the Railway topology
does not pass the key yet.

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
| `REVIEWS_PER_HOUR` | default 120 |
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
rtk proxy pnpm --dir agents/bureau exec vitest run
pnpm --dir agents/bureau typecheck
LIVE_LLM=1 pnpm --dir agents/bureau exec vitest run test/live.test.ts   # real API, a few cents
```

## Mocked vs live

Tests use a scripted indexer, agent-kit's `FakeClaudeClient` and a stub or real DRP-1 handler over
a fake chain (with the SQLite nonce store in a temp directory, a fake anchor signer, and TEST-ONLY
key exports for the anchor key checks); nothing calls the API (the `LIVE_LLM=1` test is skipped by
default) or the chain.

## Needs the domain, testnet or accounts

- `PUBLIC_BASE_URL` (the domain) before the card is pinned on chain with the agent's registration.
- The Bureau's registration (owner `O4`, wallet `W_bureau`) and its `BADGE_PARAMS`.
- A deployed indexer at `INDEXER_URL`; DRP-1 reads testnet gRPC.
- The Railway volume at `/data` for `DRP_NONCE_DB` (in the topology).
- The anchor account's key (`DRP_ANCHOR_KEY_FILE`) for anchored DRP-1 packs: not in the Railway
  topology yet.
