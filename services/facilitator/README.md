# @opentab/facilitator

The OpenTab facilitator, sponsor and relay for Concordium testnet:

- **x402 `exact`**: `@x402/core` 2.31.0 `x402Facilitator` with `@x402/concordium` 2.31.0's
  `ExactConcordiumScheme` registered for `ccd:4221332d34e1694168c2a0c0b3fd0f27`, behind a policy
  layer (no facilitator account as sender *or* recipient, `payTo` = the paid agent's CIS-8004
  agentWallet, CCD only unless a PLT is allow-listed with a pause / allow / deny preflight, no CCD
  payment below `EXACT_MIN_CCD`, an energy cap and at most twice the energy the transfer costs built
  the standard way, the sender signature checked before anything else is taken for the payment,
  payment-identifier idempotency, one payment in flight per payer account, EUR budgets). Every
  `invalidReason` and `errorReason` is a bare snake_case code, the same on a first attempt and after
  a restart; details go in the message.
  `/verify` of a settled payment reports it (`extra.settled` with its transaction) only to the
  requirements the payment accepted (network, asset, amount, payTo, after the same static checks
  as the policy); any other requirements get the policy's reason, such as `accepted_mismatch`. A
  resource server that serves a payment it never delivered on `extra.settled` (tab-gate does, once)
  therefore never serves a payment made to another payee or price. `/verify` does not reserve the
  sender's nonce: several transfers signed with one nonce all verify until one of them executes,
  and `/settle` executes only one. tab-gate reserves the nonce itself, per gate process, from before
  `/verify` until the call ends (`services/tab-gate/README.md`).
- **`/redeem`**: co-signs a buyer-signed, sponsored `tab_bureau.settleTab` after recomputing the
  amount due from `tabOf` and the CloseVoucherV1, checking the sender is the tab's buyer wallet, and a
  dry run; waits for finalization; idempotent on the transaction.
- **`/sponsor/submit`**, **`/sponsor/build`**, **`/relay`**: allow-listed (bureau, entrypoint) pairs
  only, each after a dry run. `/relay` sends a `pruneExpired` only when every key it names is
  prunable now (`standingOf`: nothing open, a flag that ran out): the contract skips any other key,
  so a prune of unknown keys would cost the relay a fee and change nothing. It relays a
  `reportDefault` only when its `ReportV1` signature verifies under the key the contract checks
  (the seller's current key from `sellerOf`, or the tab's snapshot once the seller agent changed
  hands), so unsigned reports never wait in the relay account's one queue lane. `/sponsor/build`
  is unauthenticated (the wallet signs later), so builds run in a lane of their own per account,
  never in the lane of that account's settlements and payments.
- **Senders first**: `/redeem` and `/sponsor/submit` check the sender signature against the
  sender's keys on chain before the request takes the sender's queue lane or any budget, so forged
  transactions naming someone else's account cannot fill that account's lane. Lanes and owner
  budgets are per account: every alias of an account (the same first 29 bytes) shares them.
- **Budget pools** (per UTC day): `/redeem` always has `REDEEM_RESERVED_DAILY_EUR` of the sponsor
  cap, because the other sponsored kinds stop at the cap less that; relayed prunes have their own
  `RELAY_PRUNE_DAILY_CAP_EUR` and relayed reports the rest of the relay cap; an owner's budget counts
  each pool separately, so its x402 payments never use up its settlements. A seller owner's relayed
  reports have a small budget of their own (`RELAY_OWNER_DAILY_EUR`, at most half of the report
  cap), and `RELAY_RESERVED_DAILY_EUR` of the report cap is kept for the owners in
  `RELAY_RESERVED_OWNERS` (the operator's own sellers), so one seller owner cannot use up the
  reports that guard the operator's tabs.
- **Restarts**: the hash of every co-signed or relayed transaction is recorded before it is sent;
  for x402 `exact`, whose transfer the scheme submits inside its own `settle`, the sponsor signer
  adapter hands the hash to the ledger just before the submission. After a stop between
  submission and record, a retry of the same request or payment (or `recover()`, which `main.ts`
  runs at start) asks the node for that hash and records the outcome instead of preparing the
  transaction again; rows the node never saw are released. `recover()` resolves each row in its
  sender's queue, so it never races a retry of the same request (`test/restart.test.ts`).
- **Deploys**: Railway keeps the previous process serving until the new one is healthy. A
  reservation another process wrote that changed less than 2 minutes ago (`recoveryGraceMs`) is
  left alone: `recover()` counts it as pending and `main.ts` runs it again later, and a retry that
  meets it answers `409 request_in_progress`. A release lands only on a row still as it was read,
  so a process that records its hash just before sending is never released under it. A process
  whose reservation was released meanwhile sends nothing (`409 reservation_released`; for x402
  `errorReason: "reservation_released"`).
- **HTTP hygiene**: per-client limits on every POST route and `/healthz` (a smaller one on `/relay`),
  keyed on the client address the Railway way (below), counted per route (any other path as
  `other`, so refused requests cannot add metric series); `Strict-Transport-Security` and
  `X-Content-Type-Options: nosniff` on every answer; errors from the database or the node are
  logged and answered with a generic message; `/metrics` is never on the public domain.
- **Postgres EUR ledger**: every transaction's fee in NRG, microCCD and microEUR (chain exchange
  rates), the daily budget pools above, and the paid calls each transaction settled. Builds
  (`/sponsor/build`) are signed for a wallet to submit and are never followed on chain: they count
  against the day's budgets at their estimate and are reported apart in `/metrics`
  (`facilitator_ledger_built_*`), not in the on-chain counts or fees.
  All of it, `schema_migrations` included, lives in the Postgres schema `facilitator`, so the
  database can be shared with the indexer (schema `indexer`).

[API.md](API.md) is the authoritative HTTP contract, including the exact transaction hex format.

## Layout

```
src/
  main.ts              process entry (tsx src/main.ts)
  config.ts            environment (zod, fail closed) and the Policy
  facilitator.ts       composition: ports -> services -> Hono app
  http/app.ts          routes, headers, per-client limits, body limit, error mapping, /metrics
  http/schemas.ts      strict request schemas;  http/clientAddress.ts, http/rateLimit.ts  client keys, token buckets
  account.ts           account aliases (29-byte prefix): canonicalAccount, sameAccount
  pipeline.ts          shared checks, dry run, quote, reserve, submit, wait, idempotent replay
  exact/               x402 exact: policy layer, FacilitatorConcordiumSigner adapter, service
  services/            redeem (+ settlement maths), sponsorSubmit, sponsorBuild, relay
  tx/wire.ts           transaction hex wire format (web-sdk 12 AccountTransactionV1)
  chain/port.ts        ChainPort;  chain/grpc.ts  web-sdk 12 + @opentab/registry adapter
  ledger/              Ledger, SqlClient (pg), migration runner (schema `facilitator`);  migrations/00N_*.sql
  signer.ts            AccountTxSigner (from @opentab/keyd);  keyFileSigner.ts  keyd's key-file signer loader
  cost.ts, queue.ts, hash.ts, metrics.ts, errors.ts
test/                  vitest: fake chain, PGlite ledger, every route and rejection path
```

## API (TypeScript)

```ts
import { createFacilitator, GrpcChain, Ledger, loadKeyFileSigner, defaultPolicy } from '@opentab/facilitator';
const { app, metricsApp } = createFacilitator({ chain, ledger, sponsor, relay, policy, clientLimits, metrics });
// app.fetch is a Hono handler; metricsApp serves GET /metrics alone, for a listener of its own
```

`ChainPort`, `AccountTxSigner`, `SqlClient` are the three ports; tests swap in fakes. Without
`clientLimits` nothing is limited per client (`main.ts` passes the configured limits); `metrics` is
`public` (default), `private-network` or `none`.

## Configuration

All configuration is environment variables; [.env.example](.env.example) lists them with defaults.
`CORS_ORIGINS` (comma-separated bare origins) lets the web app's consent and onboarding pages call
`POST /sponsor/build` and `POST /sponsor/submit` from the browser; no other route sends CORS
headers.

Client addresses (`TRUST_PROXY`, the rule the indexer and the Bureau use): behind Railway
(`railway`, the default when Railway's own variables are set) the key is `X-Real-IP`, which
Railway's public edge sets to the client's address and replaces when a client sends it, else the
leftmost `X-Forwarded-For` entry; a request with neither came from another service over the private
network and is not limited. `last-hop` takes the last `X-Forwarded-For` entry (a proxy such as Caddy
that sets it); `false` the socket address. IPv6 clients are keyed on their /64. Over the limit:
`429 rate_limited` with `Retry-After`.

`/metrics`: with `METRICS_PORT` set, a second listener on that port serves it and `PORT` does not;
without it, behind Railway, only private-network callers (the indexer's scraper) get it on `PORT`,
and everyone else a 404. Elsewhere it is served on `PORT`: set `METRICS_PORT` on a public host.
The ledger totals it shows are read at most every 30 s.

Transaction hashes are SHA-256 of the block item, kind byte included, as the node computes
them (`transactionHash`); web-sdk 12.0.2's `getAccountTransactionHash` omits that byte.
`DATABASE_URL` may name a database other services use too: at start the facilitator creates the
schema `facilitator` if it is missing and applies its migrations there, and every pooled connection
selects it (`search_path`, set as a startup option; a `DATABASE_URL` with its own `options`
parameter is refused). On Railway it is the project's one Postgres, shared with the indexer.
Required: `DATABASE_URL`, `BUREAU_INDEX`, `SPONSOR_KEY_FILE`, `RELAY_KEY_FILE`. The key files are
Browser Wallet key exports of two different single-key **testnet** accounts, stored outside the
repository with mode 600; the service refuses relative paths, group/other-readable files, other
networks and multi-key accounts, and checks at start that the node's genesis is testnet.

## Run

```sh
pnpm --dir services/facilitator start          # tsx src/main.ts, reads the environment
docker build -f services/facilitator/Dockerfile -t opentab-facilitator .   # from the repo root
```

In Docker, mount the key directory read-only and make the files readable by the container user
(`node`, uid 1000), for example with `--user "$(id -u)"`.

## Test

```sh
pnpm --dir services/facilitator exec vitest run
pnpm --dir services/facilitator typecheck
```

## Mocked vs live

| Part | In tests | Live |
|---|---|---|
| Chain (submit, dry run, finalization, block item status, account info, nonces, chain rates, tabOf / lineOf / sellerOf / standingOf, agentWallet, PLT state) | `FakeChain`: checks nonces and every sender and sponsor signature, charges fees, records concurrency; hooks stop a request before or after submission (`test/restart.test.ts`) | `GrpcChain` over `ConcordiumGRPCNodeClient` and `RegistryReader` |
| Ledger | PGlite (in-process Postgres) with the real migration, in schema `facilitator` | Postgres via `pg`, in schema `facilitator` |
| Signing | keyd's `KeyFileAccountSigner` with TEST-ONLY keys | keyd's `KeyFileAccountSigner` from key files (dev, CI, testnet); keyd's ccd-signer-backed `CcdSignerAccountSigner` has the same shape |
| x402 `exact` checks | the real `@x402/concordium` 2.31.0 scheme, against the fake chain | same, against testnet |

## Proven on testnet

Every path is unit-tested against the fake chain. Each has also run on testnet, through the hosted
facilitator or the golden path's local one, with sponsor SPONSOR and relay SPONSOR2:

- a sponsored `settleTab` with a non-zero attached amount through `/redeem`, forwarded to the
  seller's wallet in the same transaction: [`7ccc00ad…`](https://ccdexplorer.io/testnet/transaction/7ccc00adfa013708804f6329d224dd99c4ded899f91892faeb424b793346a59b)
  (0.4 CCD, 19 Nov, CI), and Scout's settlements to Meter in the hosted records;
- a sponsored `openTab` and `closeTab` through `/sponsor/submit`: [`1df9cdc6…`](https://ccdexplorer.io/testnet/transaction/1df9cdc6041a55f111193f7e249ec34637c649cc23daeb218131e0d5e12f899a)
  and [`3f3e8d88…`](https://ccdexplorer.io/testnet/transaction/3f3e8d886db48ead158ed6e1f2a1c69f05bb20576314200cbeb4ffe2914fd284) (19 Nov, CI);
- a `/sponsor/build` transaction: [`0ace9c2d…`](https://ccdexplorer.io/testnet/transaction/0ace9c2def2825fff46cb55fa1910850c3de36a4541fe8b0b9585bcae2823682)
  (registerSeller, 19 Nov, CI), and signed in Browser Wallet with `sendSponsoredTransaction`, the
  owners' `openLine` calls from 25 Nov, for example [`a4c151de…`](https://ccdexplorer.io/testnet/transaction/a4c151ded449590f5077c54a73614cf71750153bf702d50531b38c3053781b79)
  (line 3). Browser Wallet has signed only zero-amount calls; every payable `settleTab` is signed
  server-side and goes through `/redeem`;
- an x402 `exact` CCD payment end to end (client `ExactConcordiumScheme` → `/verify` → `/settle`):
  [`3d191c87…`](https://ccdexplorer.io/testnet/transaction/3d191c873848e672416f21cb2310182c987753c7f0d4e228565d0c6f21deadee) (0.05 CCD, 19 Nov, CI);
- a relayed `reportDefault` with a seller-signed `ReportV1`: [`2ff82dcc…`](https://ccdexplorer.io/testnet/transaction/2ff82dccfb41aba65c60cf5779acc6baf8a573471cadce427498d97829600da9)
  (19 Nov, CI) and [`b537f007…`](https://ccdexplorer.io/testnet/transaction/b537f00742b32946924d9f4c5c5d9cf60c0273411d1431556f4f32d38b7c34ee)
  (the 25 Nov STAGED drill, sent by SPONSOR2);
- the EUR figures against the chain's own `euroPerEnergy` / `microGTUPerEuro` and real sponsor
  fees: `scripts/ops/reconcile-euro.ts` recomputed the dashboard's € per paid call from the node on
  28 Nov (every fee read from its transaction and converted at its block's rate) and found each
  line within 0.1% of the dashboard's figure, with every fee equal to ⌈energy × `euroPerEnergy` ×
  `microGTUPerEuro`⌉ at its block ([`e2e/runs/2026-11-28-euro-reconcile-190458Z`](../../e2e/runs/2026-11-28-euro-reconcile-190458Z.md)).
