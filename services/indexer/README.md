# @opentab/indexer

The OpenTab indexer and standing API for Concordium **testnet**:

- **Follows finalized blocks** from the tab_bureau init block and decodes tab_bureau, CIS-8 and
  CIS-8004 (incl. CIS-2) events with `@opentab/codec`, strictly: an undecodable event, an unknown
  block item or an upgraded registry halts following instead of letting the index miss a change.
- **Watches the tab_bureau module.** An upgrade of the bureau is admin-only and takes effect at
  once, so the indexer records the module the instance was created from and every `Upgraded` trace
  element of the instance, reads the module the instance runs at the last finalized block every
  minute, and compares it with `EXPECTED_BUREAU_MODULE`: a difference is logged at `error` on every
  check and makes `/healthz` `degraded` (`GET /v1/bureau/module`, `src/bureau/module.ts`).
- **Postgres** (numbered migrations in `migrations/`, every table in the schema `indexer`, so the
  database can be shared with the facilitator): events idempotent per (block, tx, contract,
  event index), recorded transactions with measured fees in microCCD and microEUR, the latest
  seller/line/tab views and standing per key, settlements with the calls each close voucher proved,
  agents and CIS-8 keys recomputed from their events, badges, reviews, daily roots.
- **Standing API** ([API.md](API.md) is the authoritative contract): agents, owners, CIS-8 keys,
  bureau records and events, standing with deterministic explanations and human-review requests,
  transactions, metrics split ours vs external, the EUR ledger, anchors, an SSE feed, health.

## How the index is built

| Source | How |
|---|---|
| tab_bureau | Followed from its init block (`docs/deployments/testnet.json` → `initTx`). Views (`sellerOf`, `lineOf`, `tabOf`, `standingOf`, `capOf`) are read at the end of each block with bureau activity and stored with the events. |
| CIS-8004 | One-off bootstrap from the hosted registry indexer (`/status`, `/agents`, `/agents/:id/history`, always `network=testnet`): its testnet sync height is stored first as the **cut-over**, every raw history event is decoded with the codec and checked against its row (tag, name, token), and events above the cut-over come from the follower only. Resumable per agent. |
| CIS-8 | Followed from the bureau's init block; before that, a **targeted** one-off backfill: `CIS-8.view` lists every registration with its `last_updated` time, the block with exactly that slot time is found by interpolation search, and when that block is not the registration (the key was revoked or updated later) the registration block is found by binary search on `ownerOfKey`. Scanning all ~7.6M blocks since the instance's creation is not practical on the rate-limited public node (measured: 429s at 16 concurrent requests, ~1 block/s sequentially from a laptop). |
| Badges | Background refresh, one agent at a time with a TTL: local recomputation (`@opentab/registry`: agentOf, SSRF-safe card fetch, hash and badge checks) and the hosted check-badge, which honours Retry-After. |
| tab_bureau module | The init module (`ContractInitialized`) and each `Upgraded` trace element of the instance, recorded with its block (`bureau_modules`). An index built before that table existed re-reads, once at start, the init block and the blocks holding an `upgrade` call. The live module comes from `getInstanceInfo` at the last finalized block (`BUREAU_MODULE_CHECK_SECONDS`, default 60). |
| Paid calls | Prometheus `/metrics` of the team's facilitator and tab-gates, when configured. |
| EUR | `microGTUPerEuro` from `getBlockChainParameters` at the block of each transaction. |

Every chain read goes through a shared backoff: a 429 pauses all workers together. Blocks are
fetched with bounded concurrency and applied strictly in height order, each in one database
transaction that also advances the cursor, so a crash resumes at the first unapplied block and
re-applying a block changes nothing. Only finalized heights are read, so there are no reorgs.

At start the genesis check retries transient node errors (HTTP 429, deadlines) for up to 2 minutes
before it gives up (`startupRead` from `@opentab/registry`); a wrong genesis stops the start at once.
On SIGTERM or SIGINT one stop signal cancels the block streams and every chain wait or read in
flight, the follower finishes the block it is writing and starts no other (a block it was still
reading is read again after the restart), the jobs get at most 3 s, then the Postgres pool is closed
and the process exits: 0, or 1 when a step failed or the whole shutdown took more than 6 s
(`src/shutdown.ts`; below the container entrypoint's 8 s grace).

## Layout

```
src/
  main.ts                 process entry (tsx src/main.ts): config, testnet check, Postgres, migrations
  server.ts               startIndexer(): HTTP and the background jobs (also used by scripts/dev-memory.ts)
  shutdown.ts             ordered shutdown with a time limit and an explicit exit
  config.ts, provenance.ts, log.ts
  chain/                  ChainPort, RawTx (JSON form for fixtures), web-sdk 12 gRPC adapter, retry/backoff
  bureau/                 view readers (tab_bureau, CIS-8 view/ownerOfKey), view JSON, standing-key text form,
                          the module history and the live-module check (module.ts)
  ingest/                 decode, fetch, enrich, apply, projections, follower, bootstrap, cis8Backfill, startHeights
  hosted/indexerApi.ts    hosted registry indexer client
  standing/               explain templates, Merkle root, anchor scheduler, RegisterData signer (keyd)
  metrics/                summary + ledger SQL, EUR conversion, Prometheus scraper
  badges/                 badge worker and the @opentab/registry port
  http/                   Hono app, queries, SSE hub, rate limiter, live tx lookup
migrations/001_indexer.sql, 002_bureau_modules.sql
scripts/record-fixtures.ts   read-only testnet recorder for test/fixtures
scripts/dev-memory.ts        the indexer against testnet with in-memory PGlite
test/                        vitest with PGlite, a fake chain and recorded testnet data
```

## Configuration

Environment variables; [.env.example](.env.example) lists all of them with defaults. Only
`DATABASE_URL` is required. It may name a database other services use too: at start the indexer
creates the schema `indexer` if it is missing and applies its migrations there, and every pooled
connection selects it (`search_path`, set as a startup option; a `DATABASE_URL` with its own
`options` parameter is refused). Public URLs come only from configuration: `CORS_ORIGINS` (the web app's
origin), `FACILITATOR_URL`, `TAB_GATE_URLS`, `HOSTED_INDEXER_URL`; clients find the indexer through
their own `INDEXER_URL`. Team accounts, sponsors, Notary's wallet and the ANCHOR account come from
`docs/provenance.md` (labels `SPONSOR*`, `W_notary`, `ANCHOR`) unless overridden.

## Run

```sh
pnpm --dir services/indexer start            # tsx src/main.ts, reads the environment
pnpm --dir services/indexer dev:memory       # same against testnet, with in-memory PGlite (no Postgres)
pnpm --dir services/indexer exec vitest run  # tests (PGlite, no network)
pnpm --dir services/indexer test:live        # LIVE=1 read-only testnet checks
pnpm --dir services/indexer record-fixtures  # re-record test/fixtures from testnet (read-only)
docker build -f services/indexer/Dockerfile -t opentab-indexer .   # from the repo root
```

On Railway: one replica (the follower, rate limiters and SSE hub are in-process), `DATABASE_URL`
from the project's one Postgres (`${{Postgres.DATABASE_URL}}`, shared with the facilitator), `TRUST_PROXY=true`, `CORS_ORIGINS` set to the web app's origin once the
domain is chosen. The first start resolves the start heights, bootstraps CIS-8004 (about 1 300
history requests at concurrency 4), backfills CIS-8 and catches up from the bureau's init block
(two node reads per block; about 1.3 blocks/s at concurrency 2 from a high-latency laptop, so
expect hours of catch-up there and much less near the node); `/healthz` shows the lag. The daily
root waits until the follower has passed midnight.

## Mocked vs live

- Tests never touch the network: a fake chain answers views from codec-encoded state, the hosted
  indexer and Prometheus endpoints are fake fetches, Postgres is PGlite. Decoding is tested on
  recorded testnet blocks (CIS-8004 registration, transfer and revocation, CIS-8 registration and
  revocation located through the CIS-8 view, the tab_bureau init) and recorded hosted histories.
- `test/live.test.ts` (LIVE=1) reads testnet: the bureau init block, views, the CIS-8 view, a hosted
  history, and follows a few recent blocks into PGlite. It also records the module history from the
  real init and upgrade blocks of `<13064,0>` (`cca64e76…a93d`, then `0e9c4127…1229` in upgrade
  `e2ddc385…f1c9`) and reads the live module; this passed on 20 Nov 2026 (LIVE, read-only).
- The module watch is tested on the fake chain (`test/bureauModule.test.ts`): history from the init
  and `Upgraded` elements, the one-off re-read, the error log and `degraded` on a mismatch, a failed
  or cut read.
- The RegisterData anchor needs the ANCHOR account's key file (`ANCHOR_KEY_FILE`, outside the repo)
  and testnet CCD for fees; without it roots are computed and served with `txHash: null`. It is
  never sent from tests.
- No public domain is needed to run; the web app's origin goes into `CORS_ORIGINS` when known.
