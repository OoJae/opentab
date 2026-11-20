# e2e/testnet: the P0 golden path on testnet (CI)

`golden-path.ts` runs the OpenTab loop of [e2e/local](../local/README.md) against the **live**
`tab_bureau` `<13064,0>` on Concordium **testnet**, with every service's real code over real HTTP on
`127.0.0.1` and real transactions. It writes a run record that `opentab verify demo` re-checks from
the chain.

**Everything it does is CI-flagged.** The buyer is the CI probe agent 1307 (owner `CI_OWNER`,
agentWallet `CI_WALLET`); the two sellers are CI agents registered under
`https://ci.opentab.invalid/...`; the credit line is attested by the flagged CI attestor, so it is
`ci = true` on chain and excluded from metrics. The default it provokes and cures is a CI exercise
of the protocol, not a customer's default. The public agents are registered separately, under the
real domain.

## What one run does

1. **Preflight.** The node's genesis must be the testnet genesis (`TESTNET_GENESIS_HEX`) before
   anything is sent. Agent 1307 must be Active with owner `CI_OWNER` and wallet `CI_WALLET`, and its
   `ccdtab:session-v1` key `059e1ce9…22c1` bound Active to `CI_OWNER` in CIS-8. The keyd key that
   signs for the line is found by matching that public key; the runner never holds a session key.
2. **Setup, idempotent.** It reads [docs/deployments/testnet-ci.json](../../docs/deployments/testnet-ci.json)
   and re-checks every entry on chain. Whatever exists and matches is reused (the bundle labels it
   `setup (reused)`); anything missing is created locally:
   - two CI seller agents owned by `CI_SELLER_OWNER`, not `CI_OWNER`, because `openTab` refuses
     `SameOwner`. Each is registered wallet-first through `@opentab/onboard`: CIS-8004 `register`,
     then `setAgentWallet` (`CI_SELLER1_WALLET`, `CI_SELLER2_WALLET`) with the raw 162-byte proof as
     in spike S1, then a keyd `ccdtab:session-v1` key bound in CIS-8, then `registerSeller`. The
     policy allows the shortest cycle the contract permits (1 minute), tabs up to 5 CCD and 200 new
     tabs a day. `price_schedule_hash` is H(JCS(`{"GET /v1/*":"1000"}`)), the gates' price table;
   - the CI line: `openLine` from `CI_OWNER` with a `ConsentAttestationV1` signed by keyd's
     `ci-attestor` key. It is T0 with a 20 CCD line limit and 10 CCD per seller, valid 180 days. No
     identity proof is anchored for a CI line, so `vra_tx` and `vaa_tx` are zero (the verify kit
     reports such a line as having no anchored identity proof). A local run replaces a line with
     less than 6 hours left, and closes the old one with `closeLine`, which releases its limit.
3. **Services**, all local: the facilitator (`services/facilitator` with an in-process PGlite ledger;
   sponsor `SPONSOR`, relay `SPONSOR2`), a small upstream API, one tab-gate per seller
   (`services/tab-gate`, full mode, x402 `exact` offered too, SQLite receipt stores), and the buyer
   client (`@opentab/client`). Tabs left open by an earlier run that stopped early are closed by
   the seller wallet. A Defaulted leftover tab stops the run, with the remedy in the message.
4. **Tab A**, with seller 1: discovery from the 402, the handshake, then `openTab` sent by
   `CI_WALLET` and sponsored by `SPONSOR` through the facilitator. Next, 400 paid calls on 16 lanes
   with vouchers and receipts. `getNextAccountNonce(CI_WALLET)` must be the same before and after.
   Then `settleTab` (sponsored, sent by `CI_WALLET`) for cycle 0. It must log `TabSettled` OnTime
   and acked with a CloseAck signed by seller 1's key, forward exactly the amount due to seller 1's
   snapshot wallet in the same transaction (the wallet's balance delta in that block), and leave the
   bureau holding 0 CCD.
5. **One x402 exact payment** to seller 2 through the facilitator (spike S5). `payTo` must equal
   seller 2's registry agentWallet, and the transaction must be a sponsored CCD transfer of the price.
6. **Default leg, tab D**, with seller 1 on a 1-minute cycle: 8 calls in cycle 0, never paid. After
   the 6 s grace period the gate answers `403 past_due`. When the report window opens (end of the
   cycle + grace + the 10-minute `settle_window_ms`), seller 1's tab-gate reporter relays
   `reportDefault` through the facilitator. It is built from the buyer's own vouchers and seller 1's
   `ReportV1`. Then `check_spend` must answer NoGo `OwnerDefaulted` and `CI_OWNER`'s standing key
   must be flagged. The run times how long until seller 2's tab-gate answers a fresh handshake with
   `403 owner_defaulted`, and records that request as a curl command.
7. **Cure.** `settleTab` of everything receipted on tab D must log `DefaultCured`. Afterwards
   `CI_OWNER` has no open default and `check_spend` answers Go, so the next run starts clean.
8. **Close.** Seller 1's wallet closes tabs A and D (`closeTab`, sponsored), so the line's headroom
   and its 32-tab cap stay free across nightly runs.
9. **Evidence.** It writes `e2e/runs/<UTC date>-golden-path-<HHMMSS>Z.json` in `opentab-evidence/v1`:
   every transaction of the run and of the setup it relied on, with `expect` values; the line; both
   tabs with their settlements; and both receipt logs. The bundle schema is strict, so each
   transaction's CCDExplorer link, energy and fee are in its `label`, and the headline measurements
   are in `run.label`. A Markdown companion `<same name>.md` holds every measurement, the transaction
   table and the curl-reproducible refusal. The runner then runs `verify demo` on the bundle and
   fails if it does not pass.

DRP-1 is not run for the CI default; the companion file records why.

Every expectation fails closed. The run stops at the first one that does not hold, with
`[<step>] <what was expected>`, and exits 1.

## Run it locally

```sh
pnpm exec tsx e2e/testnet/golden-path.ts                        # dry run: read-only checks, sends nothing
pnpm exec tsx e2e/testnet/golden-path.ts --execute              # one run (real testnet transactions)
pnpm exec tsx e2e/testnet/golden-path.ts --execute --runs 2     # two in a row; the second reuses the setup
rtk proxy pnpm exec tsx scripts/ci/check-explorer-links.ts --online
pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/<id>.json"
```

Without `--execute` it is a dry run. It checks that the node is testnet and that agent 1307 and its
session key are as recorded. It reports which sellers and line a run would reuse, and what it would
set up or clean up first. It sends nothing, starts no keyd or service, reads no key file and writes
nothing. It exits 1 in CI when a run could not go ahead (CI never sets up).

What it reads, always by path at runtime. Nothing is copied into the repository:

| What | Default location | Override |
|---|---|---|
| Wallet exports `CI_OWNER`, `CI_WALLET`, `SPONSOR`, `SPONSOR2` (relay), `CI_SELLER1_WALLET`, `CI_SELLER2_WALLET` (only if tab cleanup needs it) | `~/opentab-keys/<NAME>.export` | `OPENTAB_KEYS_DIR`, or `<NAME>_KEY_FILE` (`RELAY_KEY_FILE` for `SPONSOR2`) |
| Setup only: `CI_SELLER_OWNER`, `CI_SELLER1_WALLET`, `CI_SELLER2_WALLET` exports | same | same |
| keyd key `ci-probe` (public key `059e1ce9…22c1`) | `~/.opentab/keyd-ci` | `GP_BUYER_KEY_DIR` |
| keyd keys `ci-seller-1`, `ci-seller-2` (created by the setup, 0600 in a 0700 directory) | `~/.opentab/keyd-ci-sellers` | `GP_SELLER_KEY_DIR` |
| keyd key `ci-attestor` (only when a line must be opened; started with `KEYD_CI_OWNERS=CI_OWNER`) | `~/.opentab/keyd` | `GP_ATTESTOR_KEY_DIR` |
| keyd lane state, onboarding plans (no secrets), sockets, per-run stores | `~/.opentab/golden-path` | `GP_STATE_DIR` |

Locally the runner starts one `opentab-keyd serve` child process per key directory, so the keys stay
inside keyd. It writes `docs/deployments/testnet-ci.json` when the setup changes. CI never writes it.

## Run it in CI

`.github/workflows/nightly-testnet.yml` runs `node infra/entrypoint.mjs pnpm exec tsx
e2e/testnet/golden-path.ts --execute`. The entrypoint writes each `SECRET_FILE__<VAR>` secret to a 0600 file
on a tmpfs and sets `<VAR>` to its path. It starts one keyd with every `KEYD_KEY__*` key and sets
`KEYD_SOCKET`. The runner is not root, so keyd runs under the runner's own uid
(`OPENTAB_KEYD_SHARED_UID=1` in the workflow; Railway services never set it). The runner then uses that keyd for every key and finds each key by its public key.
CI never sets up: the sellers and the line must already exist and match the record, and they are
re-checked on chain. If they do not, or the line has less than 6 hours left, the run stops and says
to run once locally.

| Secret (repository) | Becomes | Needed for |
|---|---|---|
| `CI_OWNER_EXPORT_B64` | `CI_OWNER_KEY_FILE` | not used on a set-up chain (the line is opened by a local run) |
| `CI_WALLET_EXPORT_B64` | `CI_WALLET_KEY_FILE` | openTab, settleTab, the exact payment |
| `CI_KEYD_KEY_B64` | keyd key `ci-probe` | vouchers, closes, the handshake |
| `SPONSOR_EXPORT_B64` | `SPONSOR_KEY_FILE` | the facilitator's sponsor |
| `RELAY_EXPORT_B64` (`SPONSOR2`) | `RELAY_KEY_FILE` | the facilitator's relay (`reportDefault`) |
| `CI_SELLER1_WALLET_EXPORT_B64` | `CI_SELLER1_WALLET_KEY_FILE` | closeTab of the run's tabs |
| `CI_SELLER1_KEYD_KEY_B64`, `CI_SELLER2_KEYD_KEY_B64` | keyd keys `ci-seller-1`, `ci-seller-2` | the tab-gates' receipts, acks and ReportV1 |

## Duration and cost

A run takes about 15 minutes on a set-up chain. Most of that is waiting for the default's report
window: one 1-minute cycle, 6 s of grace, then the bureau's 10-minute `settle_window_ms`. The first
run, which also sets up the sellers and the line, takes a minute or two longer. On testnet a
bureau transaction costs about 15 to 50 CCD in fees, at testnet rates. The bundle records each
fee, and who paid it, per transaction.

## Tests

The runner's pure parts have unit tests: receipt logs from the wire, labels, the bundle, the curl
record, retries, the line and seller policy, key paths and the CI record.

```sh
rtk proxy pnpm --dir e2e/testnet exec vitest run
rtk proxy pnpm --dir e2e/testnet typecheck
```

Nothing in these tests talks to a chain. The live path is the runner itself.
