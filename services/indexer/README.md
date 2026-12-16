# @opentab/indexer

The OpenTab indexer and standing API for Concordium **testnet**:

- **Follows finalized blocks** from the tab_bureau init block and decodes tab_bureau, CIS-8 and
  CIS-8004 (incl. CIS-2) events with `@opentab/codec`, strictly: an unknown block item, an upgraded
  registry or an undecodable event that may come from a pinned module halts following instead of
  letting the index miss a change. An undecodable event from history before the pinned module is
  recorded raw and skipped ([Undecodable events](#undecodable-events)). A registry upgrade to the
  module the indexer pins for that registry (the `@opentab/codec` constants) does not halt: once a
  person has reviewed a new registry module and moved the pins to it, a redeployed indexer follows
  on from the block it stopped at (`docs/runbooks/registry-upgrade.md`).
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
| CIS-8 | Followed from the bureau's init block; before that, a **targeted** one-off backfill between the instance's creation block (found once by binary search on instance existence, 43,395,585 on testnet) and the bureau's init block: `CIS-8.view` lists every registration with its `last_updated` time, the block with exactly that slot time is found by interpolation search, and when that block is not the registration (the key was revoked or updated later) the registration block is found by binary search on `ownerOfKey`. Scanning all ~7.6M blocks since the instance's creation is not practical on the rate-limited public node (measured: 429s at 16 concurrent requests, ~1 block/s sequentially from a laptop). The modules before the pinned one also log `Upgraded` (tag 234, below). A key is named in the form the registry stores it under: a secp256k1 key logged uncompressed is its compressed key ([CIS-8 key identity](#cis-8-key-identity)). |
| Badges | Background refresh, one agent at a time with a TTL: local recomputation (`@opentab/registry`: agentOf, SSRF-safe card fetch, hash and badge checks), whose node reads go through a rate-limited gate ([Badge checks](#badge-checks)), and the hosted check-badge, which honours Retry-After. |
| tab_bureau module | The init module (`ContractInitialized`) and each `Upgraded` trace element of the instance, recorded with its block (`bureau_modules`). An index built before that table existed re-reads, once at start, the init block and the blocks holding an `upgrade` call. The live module comes from `getInstanceInfo` at the last finalized block (`BUREAU_MODULE_CHECK_SECONDS`, default 60). |
| Paid calls | Prometheus `/metrics` of the team's facilitator and tab-gates, when configured. |
| EUR | `microGTUPerEuro` from `getBlockChainParameters` at the block of each transaction. |

Every chain read goes through one shared budget and backoff (`src/chain/retry.ts`): reads start
evenly spaced at `CHAIN_READS_PER_SECOND` (default 6.5) across every job, and a 429 pauses all workers
together ([Catch-up speed](#catch-up-speed)). The follower
works a window at a time (`FOLLOW_WINDOW`, default 64 blocks): it reads the window's block hashes
in one batch (the top block by height, then its ancestors in one `getAncestors` stream), fetches
the blocks with bounded concurrency (one block stream each) and applies them strictly in height
order, each in one database transaction that also advances the cursor, so a crash resumes at the
first unapplied block and re-applying a block changes nothing. Only finalized heights are read, so
there are no reorgs.

At start the genesis check retries transient node errors (HTTP 429, deadlines) for up to 2 minutes
before it gives up (`startupRead` from `@opentab/registry`); a wrong genesis stops the start at once.
On SIGTERM or SIGINT one stop signal cancels the block streams and every chain wait or read in
flight, the follower finishes the block it is writing and starts no other (a block it was still
reading is read again after the restart), the jobs get at most 3 s, then the Postgres pool is closed
and the process exits: 0, or 1 when a step failed or the whole shutdown took more than 6 s
(`src/shutdown.ts`; below the container entrypoint's 8 s grace).

### CIS-8 `Upgraded` (tag 234)

The CIS-8 registry `<12801,0>` ran five modules before the bureau's init block (read with
`getInstanceInfo` at historical heights, `scripts/record-cis8-upgrades.ts`): `6314d4e8…` from its
creation at 43,395,585, then upgrades at 44,622,628 (`5a01f413…`), 46,433,205 (`ee38b9fe…`),
46,650,578 (`e003cc21…`, tx `fe8958103e0b…6eb90b4d`, which also called `migrate`) and 48,939,093
(`3236c12f…`, the module tab_bureau was initialised with). On 16 Dec 2026, at 52,174,204, CIS-8 moved
to `4b9feb00…`, which tab_bureau pins now (same embedded schema). Each of the four earlier `upgrade` calls logged one event with tag 234. The
event schemas embedded in the four earlier modules (`getModuleSource`) declare it as
`Upgraded { new_module: ModuleRef, upgraded_at: Timestamp }`; `3236c12f…` and `4b9feb00…` no longer
declare it. In all four events `new_module` is the module of the node's `Upgraded` trace element and
`upgraded_at` the block's slot time. `@opentab/codec` decodes it (`decodeCis8Event`, vectors from
those four transactions); the indexer stores it as a CIS-8 event of kind `Upgraded` (`data`:
`newModule`, `upgradedAt`) with no key, so it changes no key projection and is not streamed. The
staged indexer on Railway (`703bb86`) could not decode it, and its CIS-8 backfill failed and
restarted on that transaction from 04:18 UTC on 20 Nov (`infra/railway/README.md`).

Re-checked LOCAL and read-only on 24 Nov 2026: the four blocks, their transaction hashes, the
event bytes and the module before and after each upgrade, read again from the public node, equal
the recorded vectors (`packages/codec/test/fixtures/testnet-cis8-upgraded.json`), and the module
files fetched for the schemas hash to their module references.

### CIS-8 key identity

The live CIS-8 stores a secp256k1 key in compressed form. `registerExternalKey` with a
`secp256k1-uncompressed` key (`0x04 || X || Y`) logs `ExternalKeyRegistered` with the key as sent,
but stores, lists (`view`) and answers (`ownerOfKey`) the `secp256k1-compressed` key
`(0x02 | parity of Y) || X` (`packages/registry/src/cis8.ts`; testnet: tx `10d80f500af56dd9…` at
50,748,881 logged `0417191b…`, the view lists `0217191b…`). The `migrate` call at 46,650,578 converted
the keys earlier modules had stored uncompressed (the view at 46,650,577 lists 7 `eip155:1` and 2
`eip155:11155111` uncompressed keys), and logged no event. The indexer named a key by its event, so
such a key was indexed under a form the registry does not list, and the CIS-8 backfill could not
match its registration to the view's key: in the LOCAL run below, 43 keys (every one an `eip155:*`
`secp256k1-compressed` key) ended as not located, after a binary search on `ownerOfKey` led each to
a block without a matching event (the migration block, or a registration logged in the other form).

`cis8Key` (`src/ingest/eventData.ts`) now names a CIS-8 event's key in the registry's form; the
event's `data` keeps the key as logged. The projections, the SSE feed and the backfill's match all
use that name. A database written before this is repaired once at start
(`src/ingest/canonicalKeys.ts`, recorded in `kv`): its events of uncompressed keys are re-keyed,
the projections of both forms recomputed, and the backfill's not-located outcomes deleted so those
keys are looked for again. Tests: `test/decode.test.ts` (agent 7's key pair from testnet),
`test/backfill.test.ts` (a registration logged uncompressed is located for the view's compressed
key; it was not before), `test/canonicalKeys.test.ts` (the repair, once).

### LOCAL run through block 46,650,578 (24 Nov 2026)

The whole indexer (`startIndexer`, wired as `src/main.ts`) against the public testnet node from a
laptop, read-only, with Postgres 17 in Docker and a new database, `EXPECTED_BUREAU_MODULE` set to
the verifiable build. Restarted three times on the same database (to change the log level and the
code under measurement); every job resumed where it stopped.

- The CIS-8004 bootstrap finished in 1 min 46 s (1,485 agents, cut-over 51,247,684).
- The CIS-8 backfill read block 46,650,578 and stored the `Upgraded` event of
  `fe8958103e0b4348217089de478c3479c0e9a7fdff3ac00e36b86b566eb90b4d` (origin `backfill`,
  `newModule` `e003cc21…`, `upgradedAt` 2026-08-10T10:26:39.824Z), recorded 0 undecodable events,
  and finished: `done (43 not located)` of 357 registrations, after about 70 minutes of running
  beside the follower.
- With the key identity fix, the next start re-keyed 45 keys, retried the 43, and the backfill
  finished in 5 minutes: `done`, 0 not located.
- Every one of the 360 keys in `cis8_keys` then equalled `CIS-8.view` at the follower's height
  (50,996,300): key, owner and status; no key missing, none extra. Nine of them (3 revoked
  `fetchai`, 3 active before 46,650,578, 3 active after, among them agent 7's `eip155:1` key) also
  equalled `ownerOfKey` at the last finalized block (51,250,007) and the hosted registry's MCP
  `owner_of_key`, key form included. Before the fix, two of three such sample keys differed in
  form (indexed `secp256k1-uncompressed`, answered `secp256k1-compressed`).
- `/healthz` showed `undecodable.recorded` 0, `bureauModule.matches` true and `degraded` only for
  the follower's lag: it started at the bureau's init block (50,981,655), 266,000 blocks behind on
  24 Nov.

## Undecodable events

What the indexer does with a logged event of tab_bureau, CIS-8 or CIS-8004 that `@opentab/codec`
cannot decode (`src/ingest/undecodable.ts`). It looks at the module the contract ran when the
transaction started: the instance's module at the end of the parent block (`getInstanceInfo`),
moved on by upgrades earlier in the same block. A transaction that upgrades the contract from or to
the pinned module counts as the pinned module's. The pinned modules are the CIS-8 (`4b9feb00…`) and
CIS-8004 (`0e574737…`) modules tab_bureau pins (the `@opentab/codec` constants), and
`EXPECTED_BUREAU_MODULE` for tab_bureau.

- **Fail closed** when the event may come from the pinned module, when no module is pinned (every
  undecodable tab_bureau event while `EXPECTED_BUREAU_MODULE` is unset), when the module cannot be
  read, or when the contract does not run the pinned module at the anchor height (the block before
  the follower's start for the CIS-8 backfill, the last finalized block for the follower). The
  follower halts (`follower.halted` in `/healthz`); the CIS-8 backfill halts (`bootstrap.cis8:
  halted: …`). Both make `/healthz` `degraded`, and neither job is retried: the transaction is
  read again only after a restart, once.
- **Record and continue** when the contract ran an earlier module and runs the pinned module at the
  anchor height: the event is history from before the pinned module. Its raw bytes, block,
  transaction, event index and module go to the table `undecodable_events`, a `warn` line
  `undecodable event recorded` is logged, `/healthz` counts it (`undecodable.recorded`, which does
  not make the status degraded), and the job goes on. The other events of the transaction are
  applied, and the skipped event keeps its place in the event count, so later events keep the index
  the hosted registry indexer gives them.

Why. Standing, owners and session keys come from the pinned modules: tab_bureau checks both
registry module references before every cross-contract read and stops new credit on a mismatch. An
event of a pinned module that we cannot read may be a state change the index would otherwise miss,
so halting (an availability cost, as before) is the safe failure. An event of an earlier module
cannot change what the pinned module answers today except through state the pinned module carries,
and the CIS-8 backfill starts from that state (`CIS-8.view` at the block before the follower's
start). Refusing to finish because of such an event is what the staged indexer did with tag 234: its
job runner retried the whole backfill every minute, 64 times in about 3 hours, on one transaction.
The cost of skipping: a key whose only registration event is among the skipped ones is reported as
not located (`bootstrap.cis8: done (n not located)`), and the raw bytes stay in
`undecodable_events` to be decoded once the codec knows the layout. A fatal error ends a one-off
job for good (`untilDone` in `src/server.ts`); other errors (HTTP 429 or timeouts after the read's retries) are still
retried after a minute, and the backfill resumes per key.

## Badge checks

Local badge checks read the node (`agentOf`, and the registry module check, cached for 5 minutes)
through a `ReadGate` from `@opentab/registry` (`localBadgeReader` in `src/badges/registryPort.ts`):

- at most `BADGE_READ_CONCURRENCY` reads in flight (default 1) and `BADGE_READS_PER_SECOND` started
  per second (default 1);
- a read that fails in transit is asked again with `retryRead`, the helper behind `startupRead`:
  4 attempts within 60 s, waits of 2 s doubling to 20 s with jitter (`BACKGROUND_READ_RETRY`); an
  answer is never retried;
- an HTTP 429 closes the gate for every badge read for that wait, and badge reads also wait while
  the follower's shared backoff is paused after a 429 of its own, so catching up keeps the node's
  budget;
- every read the gate sends, retries included, also takes a slot of the node budget the other jobs
  share (`CHAIN_READS_PER_SECOND`, `Backoff.turn`), so badge reads and chain reads together stay
  under it;
- reads still failing in transit after those retries (429s, timeouts, or a pause longer than the
  time allowed) become a pause of the local loop (at least 60 s) instead of a failed check, and an
  agent whose check fails for another reason rests 10 s, doubling per failure up to the TTL, while
  the other agents go first.

A result is kept in `badges` for `BADGE_TTL_MINUTES` (default 360; the hosted check
`HOSTED_BADGE_TTL_MINUTES`) and checked again when the agent's record changes. Before this, badge
reads went to the node directly with no retry and no limit beside one check every 2 s, and lost to
the follower's reads: the staged indexer logged 536 `badge check failed` warnings (HTTP 429) in
3 h 45 min. Tests (no network): `test/badges.test.ts` runs local checks against a fake node that
refuses reads closer together than 40 ms (no read refused with the gate below that pace; every check
still gets a result when the node is stricter than the gate), and `packages/registry/test/readGate.test.ts`
covers concurrency, rate, the shared pause, an outside pause and the final error.

## Clients and limits

Every limit is per client, in memory (one replica). How the client of a request is found depends
on `TRUST_PROXY` (`clientAddress` in `@opentab/indexer-client`, which the Bureau uses too):

- `railway` (and `true` when Railway's own `RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PRIVATE_DOMAIN` is
  set): Railway's public edge sets `X-Real-IP` to the client's address and replaces any copy the
  client sent; its `X-Forwarded-For` handling varies (sometimes appended, sometimes stripped). The
  client is `X-Real-IP`, else the leftmost `X-Forwarded-For` entry. A request with neither came over
  Railway's private network from another service: it is keyed `private:<caller's address>` and
  counted in a window of its own, `PRIVATE_RATE_LIMIT_PER_MINUTE` (default 3 000), so Meter's bursts no longer
  share the public 300 a minute (in the 28 Nov 2026 hosted record, 80 of 400 burst calls fell back
  to Meter's registry reads).
  Public clients cannot reach that class, because the edge always sets `X-Real-IP`. A service that
  calls for one of its own clients (the Bureau) sends the client's address in `X-Forwarded-For`
  and is then counted as that client.
- `last-hop` (and `true` elsewhere): behind a proxy that writes `X-Forwarded-For` itself, such as
  Caddy's `header_up X-Forwarded-For {remote_host}`: the last entry.
- `false`: the socket address only.

Public IPv6 clients are keyed on their /64 (a private-network caller on its whole address, since
services there may share a /64). A 429 carries `Retry-After` in seconds. The limits:

| What | Limit |
|---|---|
| Every route but `/healthz` | `RATE_LIMIT_PER_MINUTE` (300), or `PRIVATE_RATE_LIMIT_PER_MINUTE` (3 000) for a private-network caller |
| `POST /v1/review` | `REVIEWS_PER_HOUR` (5) per client, checked first, so a refused request counts toward no key; then 20 stored requests per key in 24 hours (counted and stored under a lock on the key, so requests arriving together cannot pass it), beyond which the request is not stored and the key's newest open request is answered (`200 { reviewId, existing: true }`) instead of a refusal |
| `GET /v1/tx/:hash` not recorded | the node reads go one at a time at `LIVE_TX_READS_PER_SECOND` (1) through a lane of their own inside the shared node budget, so the follower loses at most that share of its reads; at most `LIVE_TX_MAX_PENDING` (4) lookups read the node at once (else `503 chain_busy`), at most 2 of them for one client, whose further lookups wait their turn (4 at most, then `429`); `LIVE_TX_PER_CLIENT_PER_MINUTE` (20) node reads a client may start a minute (then `429`). Answers from memory cost nothing: a decoded transaction, a hash the node did not know in the last 10 seconds (short, because a transaction not yet finalized reads as unknown too), a read of the same hash under way (`src/http/liveTx.ts`) |
| `GET /v1/events` | `SSE_MAX_PER_CLIENT` (5) streams per client (`429 too_many_streams`), `SSE_MAX_CLIENTS` (200) in all |

The `railway` rule relies on Railway's edge always setting `X-Real-IP` and replacing a copy the
client sent. That has not been measured yet (29 Nov 2026). After a deploy,
`pnpm --dir services/indexer check-edge-keying https://index.useopentab.com` checks it from one
host: six read-only event-stream requests with made-up `X-Real-IP` and `X-Forwarded-For` values
(`scripts/check-edge-keying.ts`). It exits 0 (`replaced`) only if the streams counted as one client
and the sixth was refused, and 1 (`believed`) if each counted as another client, in which case every
per-client limit can be dodged and the rule must not be relied on.

Before 29 Nov 2026 the indexer keyed on the last `X-Forwarded-For` entry (`TRUST_PROXY=true`),
took the review limits of the client and of the key together before checking either (so one client
could hold a key's daily review requests for 24 hours), and sent live lookups through the
follower's budget with no queue cap.

Every answer carries `Strict-Transport-Security` and `X-Content-Type-Options: nosniff`.

**Review notices.** With `REVIEW_WEBHOOK_URL` set, each stored review request is announced by one
POST carrying its id and time only, never the key, reason or contact (`src/http/reviewWebhook.ts`,
API.md). The URL is a secret, never logged. Requesters can follow their request at
`GET /v1/review/:id`, which answers its status and decision transaction only; the operator sets
both when closing it (`indexer.reviews.status` and `tx_hash`, migration 004).

## Memory while catching up

The staged indexer's memory grew about 0.15 GB an hour while it caught up (`infra/railway/README.md`).
Cause: the process keeps one `AbortSignal` for its whole life (the stop signal), and the chain
adapter handed it to every block stream. The web-sdk's gRPC transport (`@protobuf-ts/grpc-transport`
2.11.1) adds an `abort` listener that cancels the call to the signal of every server stream and
never removes it, so each block read left a listener on the stop signal that kept that call's
objects reachable. `abortableSleep` also left its listener after the time was up (one per poll,
retry wait and job interval). Fix: `GrpcChain` gives each stream an `AbortController` of its own,
linked to the stop signal only while the stream runs (`#stream` in `src/chain/grpc.ts`), and
`abortableSleep` removes its listener when it resolves. A stop still cancels the streams in
flight. Tests: `test/memory.test.ts` (a fake client that leaks like the transport: no listener left
after 200 streams, 100 sleeps or 500 followed blocks; it failed before the fix with 200, 100 and
500 listeners).

LOCAL measurement, 20 Nov 2026 (`scripts/measure-catchup.ts`: the follower alone against the public
testnet node from a laptop, Postgres 17 in Docker, from height 50,981,654, concurrency 4, window 64,
15 minutes each, heap read after a forced GC):

| Run | Blocks | Heap after GC, start → end | Live `abort` listeners at the end | HTTP 429 retries |
|---|---|---|---|---|
| before (HEAD `168b7e4`) | 2,892 | 26.4 → 64.6 MB (+38 MB, about 13 KB per block, still rising) | 3,331 | 188 |
| after | 2,872 | 27.0 → 32.5 MB (flat at 32.x MB from the 3rd minute) | 9 | 182 |

At the staged indexer's 1.8 blocks/s (about 6,500 blocks an hour) 13 KB per block is about 85 MB of
heap an hour, the same order as the growth seen on Railway. The other caches are bounded: the
CIS-8 block locator (100,000 slot times), the registry module checks (64), the hosted results (256),
the undecodable-event module reads (256), the badge failure list (4,096) and the SSE buffers
(`SSE_BUFFER` per client). Not yet re-measured on Railway.

LOCAL, 24 Nov 2026, the whole indexer (the run in [LOCAL run through block
46,650,578](#local-run-through-block-46650578-24-nov-2026): follower, CIS-8004 bootstrap, CIS-8
backfill, badge checks, module checks; heap read after a forced GC every minute): over four runs of
20, 12, 36 and 6 minutes, in which the follower applied 14,458 blocks (50,981,655 to 50,996,112), the heap stayed between 45.4
and 50.6 MB and rss at or below 121 MB, with no upward trend within a run.

## Catch-up speed

The staged indexer followed about 1.8 blocks/s on Railway (`FOLLOW_CONCURRENCY=6`) while the tip
moved about 0.5 blocks/s, and estimated about 10 h for the 44,500 blocks it was behind. The public
node rate-limits by requests, and most testnet blocks hold no transaction, so the cost of a block is
the number of node reads it needs. It needed two: its hash by height (`getBlocksAtHeight`) and its
stream (`getBlockTransactionEvents`). The follower now reads the hashes of a whole window in one
batch (`blockHashes`: the top block by height, then `getAncestors` from it, one stream; a window of
one block, when caught up, reads only its hash), so a block costs about one read (with
`FOLLOW_WINDOW=64`, 67 reads per 64 empty blocks: the last finalized height, the top block's hash, its ancestors and 64 block streams). A finalized block's ancestors are the finalized blocks
below it, and a block with a relevant transaction is still checked against its height
(`getBlockInfo`). Tests: `test/catchup.test.ts`.

LOCAL measurement, 20 Nov 2026 (`scripts/measure-catchup.ts`, the follower alone from height
50,981,654 against the public node from a laptop, Postgres 17 in Docker):

| Code | `FOLLOW_CONCURRENCY` | Time | Blocks | Blocks/s | Retries after HTTP 429 |
|---|---|---|---|---|---|
| HEAD `168b7e4` | 4 | 15 min | 2,892 | 3.21 | 188 |
| memory fix only | 4 | 15 min | 2,872 | 3.19 | 182 |
| memory fix and batched hashes | 4 | 15 min | 5,024 | 5.58 | 16 |
| HEAD `168b7e4` | 6 | 5 min | 998 | 3.33 | 211 |
| memory fix and batched hashes | 6 | 5 min | 1,886 | 6.29 | 128 |

At 5.6 to 6.3 blocks/s, less the tip's 0.5, 44,500 blocks take about 2 to 2.5 hours from this
laptop; Railway's numbers are not re-measured. More concurrency mostly adds 429s (every 429 pauses
all workers together). The badge checks and a backfill that retried every minute also drew on the
same node budget on Railway; both are bounded now (above). Already in place and unchanged: the
CIS-8 backfill is targeted (no scan) and searches only between the instance's creation block
(43,395,585, found once by binary search on instance existence, about 26 reads, and stored) and the
bureau's init block; CIS-8004 history comes from the hosted indexer bootstrap; the follower starts
at the bureau's init block (50,981,655), not at genesis.

### One node budget, and a 429 pause that follows the node (24 Nov 2026)

In every LOCAL run the public node answered about 400 reads a minute from the laptop's address and
refused the rest with HTTP 429: the follower alone, unbounded, had 403 reads a minute answered and 42
refused; the whole indexer had at most 406 answered in any minute but its first (463, after a
start). Two things lost time beyond that limit:

- **The pause after a 429 doubled with one read's attempts.** The shared pause was the backoff of
  the read that got the 429, so a read refused five or six times in a row closed the gate for every
  worker for 5 to 15 s. With six reads in flight (follower and backfill) they were refused
  together: the debug log of the whole indexer shows groups of six retries at attempts 5 and 6, and
  it had minutes of 73 to 150 follower blocks between minutes of about 230. Now the pause doubles
  with the 429s in a row across all reads (reads refused together count once) and drops back to
  one step (0.25 to 0.5 s) as soon as any read is answered; other transient errors still back off per read,
  without the shared pause (`Backoff` in `src/chain/retry.ts`; `test/retry.test.ts`: one read's
  six 429s while other reads are answered pause 100 ms each, where they paused 100 ms to 3.2 s).
- **Sending faster than the node answers buys only refusals.** Every node read of the indexer now
  starts at most `CHAIN_READS_PER_SECOND` a second (default 6.5, 390 a minute), evenly spaced: the
  follower, the backfill, the module and start-height reads, the live transaction lookups, and the
  badge checks' reads (`Backoff.turn`, inside their own gate). 0 turns the budget off.

LOCAL, the whole indexer while the CIS-8 backfill ran its binary searches beside the follower (the
runs of [LOCAL run through block 46,650,578](#local-run-through-block-46650578-24-nov-2026); the
first two with the code before this change, the third with a budget of 6):

| Code | Minutes | Reads answered / min | 429s / min | Follower blocks/s | Worst minute (blocks) |
|---|---|---|---|---|---|
| before | 12 | 324 | 46 | 3.16 | 73 |
| before | 7 | 314 | 49 | 3.04 | 120 |
| budget 6, pause per node | 26 | 358 | 0.3 | 3.46 | 158 |

LOCAL, the follower alone (`scripts/measure-catchup.ts`, 8 minutes each from height 50,981,654,
`FOLLOW_CONCURRENCY=4`, the new pause, run one after another):

| `CHAIN_READS_PER_SECOND` | Blocks | Blocks/s | Reads answered | Retries after HTTP 429 |
|---|---|---|---|---|
| 0 (no budget) | 3,072 | 6.40 | 3,224 | 336 |
| 6 | 2,736 | 5.70 | 2,867 | 0 |
| 6.5 | 2,955 | 6.16 | 3,098 | 0 |

The default 6.5 costs the follower alone about 4 % against no budget, and none of its reads was
refused in 8 minutes; with the one-off jobs and badge checks running too, a budget of 6 followed
about 10 % faster than the code before, and its worst minute was 158 blocks against 73 and 120. At 6.2 blocks/s, less the tip's 0.5, the
266,000 blocks between the bureau's init block and the tip on 24 Nov take about 13 hours from a
new database, and the staged indexer's 44,500 about 2 hours 10 minutes. On a host whose address
other clients of the node share (Railway's egress may be one), the node can refuse earlier: the
pause then still applies, and a lower `CHAIN_READS_PER_SECOND` avoids the refusals. Not measured on
Railway.

A database restored from a dump skips most of that: `scripts/ops/backup.ts` copies the Postgres
service with `pg_dump`, and after a restore the follower goes on from where the dump left it
([`docs/runbooks/backup.md`](../../docs/runbooks/backup.md)). The review requests and their contacts
are in the same database and exist nowhere else.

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
  ingest/                 decode, fetch, enrich, apply, projections, follower, bootstrap, cis8Backfill, startHeights,
                          undecodable (what an event the codec cannot decode does), canonicalKeys (one-off re-key)
  hosted/indexerApi.ts    hosted registry indexer client
  standing/               explain templates, Merkle root, anchor scheduler, RegisterData signer (keyd)
  metrics/                summary + ledger SQL, EUR conversion, Prometheus scraper
  badges/                 badge worker and the @opentab/registry port (local reads through a ReadGate)
  http/                   Hono app, queries, SSE hub, rate limiter, live tx lookup, review webhook
migrations/001_indexer.sql, 002_bureau_modules.sql, 003_undecodable_events.sql, 004_review_decisions.sql
scripts/record-fixtures.ts   read-only testnet recorder for test/fixtures
scripts/record-cis8-upgrades.ts  read-only recorder of the CIS-8 module history and upgrade blocks
scripts/measure-catchup.ts   LOCAL catch-up measurement (blocks/s, heap, abort listeners, 429 retries)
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
pnpm --dir services/indexer record-cis8-upgrades   # re-record test/fixtures/testnet-cis8-upgrades.json (read-only)
DATABASE_URL=… pnpm --dir services/indexer measure-catchup 15 50981654 4 out.jsonl   # LOCAL, read-only; scratch database
docker build -f services/indexer/Dockerfile -t opentab-indexer .   # from the repo root
```

On Railway: one replica (the follower, rate limiters and SSE hub are in-process), `DATABASE_URL`
from the project's one Postgres (`${{Postgres.DATABASE_URL}}`, shared with the facilitator), `TRUST_PROXY=true` (which is `railway` there, see
[Clients and limits](#clients-and-limits)), `CORS_ORIGINS` set to the web app's origin. The first start resolves the start heights, bootstraps CIS-8004 (about 1 300
history requests at concurrency 4), backfills CIS-8 and catches up from the bureau's init block
(about one node read per block; 6.2 blocks/s with the default read budget from a laptop, see
[Catch-up speed](#catch-up-speed)); `/healthz` shows the lag and when the node last answered the
follower (`tipReadAt`; `degraded` after `FOLLOWER_STALE_SECONDS`, default 90, without an answer).
The daily root waits until the follower has passed midnight.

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
- The CIS-8 upgrades are tested on the four recorded upgrade blocks of `<12801,0>`
  (`test/fixtures/testnet-cis8-upgrades.json`, `scripts/record-cis8-upgrades.ts`), including a
  backfill that reads block 46,650,578 and finishes; the undecodable-event policy, the job runner's
  stop on fatal errors and the `/healthz` counter on synthetic events (`test/undecodable.test.ts`).
- Memory and catch-up reads are tested with fake clients that behave like the SDK's transport
  (`test/memory.test.ts`, `test/catchup.test.ts`), the shared read budget and the 429 pause with a
  fake clock (`test/retry.test.ts`); the measurements in this README are LOCAL runs against testnet
  (`scripts/measure-catchup.ts`, and the whole indexer for the 24 Nov runs).
- The RegisterData anchor needs the ANCHOR account's key file (`ANCHOR_KEY_FILE`, outside the repo)
  and testnet CCD for fees; without it roots are computed and served with `txHash: null`, and
  `GET /v1/anchors` says `anchoring: off`. It is never sent from tests. The production indexer has
  no anchor key: on 29 Nov 2026 every root it served had `txHash: null`, so its roots are not
  anchored on chain (anchoring is opt-in in `infra/railway/topology.ts`).
- No public domain is needed to run; the web app's origin goes into `CORS_ORIGINS` when known.
