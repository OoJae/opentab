# @opentab/facilitator

The OpenTab facilitator, sponsor and relay for Concordium testnet:

- **x402 `exact`**: `@x402/core` 2.31.0 `x402Facilitator` with `@x402/concordium` 2.31.0's
  `ExactConcordiumScheme` registered for `ccd:4221332d34e1694168c2a0c0b3fd0f27`, behind a policy
  layer (no facilitator account as sender *or* recipient, `payTo` = the paid agent's CIS-8004
  agentWallet, CCD only unless a PLT is allow-listed with a pause / allow / deny preflight, an energy
  cap, payment-identifier idempotency, one payment in flight per payer, EUR budgets).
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
  only, each after a dry run.
- **Restarts**: the hash of every co-signed or relayed transaction is recorded before it is sent;
  for x402 `exact`, whose transfer the scheme submits inside its own `settle`, the sponsor signer
  adapter hands the hash to the ledger just before the submission. After a stop between
  submission and record, a retry of the same request or payment (or `recover()`, which `main.ts`
  runs at start) asks the node for that hash and records the outcome instead of preparing the
  transaction again; rows the node never saw are released. `recover()` resolves each row in its
  sender's queue, so it never races a retry of the same request (`test/restart.test.ts`).
- **Postgres EUR ledger**: every transaction's fee in NRG, microCCD and microEUR (chain exchange
  rates), daily budgets per owner and per fee payer, and the paid calls each transaction settled.
  All of it, `schema_migrations` included, lives in the Postgres schema `facilitator`, so the
  database can be shared with the indexer (schema `indexer`).

[API.md](API.md) is the authoritative HTTP contract, including the exact transaction hex format.

## Layout

```
src/
  main.ts              process entry (tsx src/main.ts)
  config.ts            environment (zod, fail closed) and the Policy
  facilitator.ts       composition: ports -> services -> Hono app
  http/app.ts          routes, body limit, error mapping;  http/schemas.ts  strict request schemas
  pipeline.ts          shared checks, dry run, quote, reserve, submit, wait, idempotent replay
  exact/               x402 exact: policy layer, FacilitatorConcordiumSigner adapter, service
  services/            redeem (+ settlement maths), sponsorSubmit, sponsorBuild, relay
  tx/wire.ts           transaction hex wire format (web-sdk 12 AccountTransactionV1)
  chain/port.ts        ChainPort;  chain/grpc.ts  web-sdk 12 + @opentab/registry adapter
  ledger/              Ledger, SqlClient (pg), migration runner (schema `facilitator`);  migrations/001_ledger.sql
  signer.ts            AccountTxSigner (from @opentab/keyd);  keyFileSigner.ts  keyd's key-file signer loader
  cost.ts, queue.ts, hash.ts, metrics.ts, errors.ts
test/                  vitest: fake chain, PGlite ledger, every route and rejection path
```

## API (TypeScript)

```ts
import { createFacilitator, GrpcChain, Ledger, loadKeyFileSigner, defaultPolicy } from '@opentab/facilitator';
const { app } = createFacilitator({ chain, ledger, sponsor, relay, policy });   // app.fetch is a Hono handler
```

`ChainPort`, `AccountTxSigner`, `SqlClient` are the three ports; tests swap in fakes.

## Configuration

All configuration is environment variables; [.env.example](.env.example) lists them with defaults.
`CORS_ORIGINS` (comma-separated bare origins) lets the web app's consent and onboarding pages call
`POST /sponsor/build` and `POST /sponsor/submit` from the browser; no other route sends CORS
headers. Transaction hashes are SHA-256 of the block item, kind byte included, as the node computes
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
| Chain (submit, dry run, finalization, block item status, account info, nonces, chain rates, tabOf / lineOf, agentWallet, PLT state) | `FakeChain`: checks nonces and every sender and sponsor signature, charges fees, records concurrency; hooks stop a request before or after submission (`test/restart.test.ts`) | `GrpcChain` over `ConcordiumGRPCNodeClient` and `RegistryReader` |
| Ledger | PGlite (in-process Postgres) with the real migration, in schema `facilitator` | Postgres via `pg`, in schema `facilitator` |
| Signing | keyd's `KeyFileAccountSigner` with TEST-ONLY keys | keyd's `KeyFileAccountSigner` from key files (dev, CI, testnet); keyd's ccd-signer-backed `CcdSignerAccountSigner` has the same shape |
| x402 `exact` checks | the real `@x402/concordium` 2.31.0 scheme, against the fake chain | same, against testnet |

## Needs funded testnet accounts

Every path is unit-tested against the fake chain; these need a funded sponsor S and relay R, a
deployed `tab_bureau`, and real agents before they are proven on chain:

- a sponsored `settleTab` with a non-zero attached amount through `/redeem` (Protocol 10
  `AccountTransactionV1`, dry-run energy, forwarding to the seller wallet);
- a sponsored `openTab` / `closeTab` through `/sponsor/submit`;
- a `/sponsor/build` transaction signed and submitted by Browser Wallet `sendSponsoredTransaction`;
- an x402 `exact` CCD payment end to end (client `ExactConcordiumScheme` → `/verify` → `/settle`);
- a relayed `reportDefault` with a seller-signed `ReportV1`;
- the EUR figures against real `euroPerEnergy` / `microGTUPerEuro` and real sponsor fees.
