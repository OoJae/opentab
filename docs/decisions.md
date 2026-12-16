# Decisions and spike log

Each spike must end in a testnet transaction hash, or its feature moves to the documented fallback.

| Spike | What it proves | Result | Tx / evidence | Fallback if it fails |
|---|---|---|---|---|
| S1 | Raw ed25519 signature over the 162-byte `setAgentWallet` message | proven 19 Nov 2026 | register `827be21c…dd2b9` (token 1307), setAgentWallet `682dee3f…d75729` ([`docs/deployments/testnet-spikes.json`](deployments/testnet-spikes.json)) | none needed (proven by others on testnet) |
| S2 | CIS-8 `registerExternalKey` under `ccdtab:session-v1` with a `solana-ed25519` proof | proven 19 Nov 2026 | `9916e07d…48fe33`, `ownerOfKey` Active for CI_OWNER ([`docs/deployments/testnet-spikes.json`](deployments/testnet-spikes.json)) | a different namespace convention |
| S3 | Toy contract: cross-contract `agentOf`/`ownerOfKey`, `contract_module_reference`, `ctx.policies()` in a sponsored tx, payable pass-through with `invoke_transfer` | proven 19 Nov 2026 on `tab_bureau` itself (no toy contract), CI run | sponsored openTab `1df9cdc6…2f899a` (live cross-contract `agentOf` and `ownerOfKey` with the module-ref check); sponsored registerSeller `0ace9c2d…823682` through `/sponsor/build` (`ctx.policies()` in a sponsored tx); sponsored settleTab `7ccc00ad…46a59b` (payable pass-through with `invoke_transfer`, bureau holds 0 after); [`e2e/runs/2026-11-19-golden-path-222502Z.json`](../e2e/runs/2026-11-19-golden-path-222502Z.json) | witnessed exact-transfer settlement (not needed) |
| S4 | V1 proof from Browser Wallet through self-hosted verifier 0.3.1 with a `contextString` (VRA + VAA) | proven 25 Nov 2026 in Browser Wallet 2.12.2 (production attestor, T0) | line 3 (Scout): CCDVRA `8c5c5876…b77226`, CCDVAA `4a4cd6c0…5d3e75`, openLine `a4c151de…3781b79`; line 4 (Lapse-1): CCDVRA `d9bc2650…d7e51907`, CCDVAA `6b3d4f3e…fe45ce5f`, openLine `1cb74369…1bebd054`; both pass `opentab verify line` | pre-recorded labelled fallback for the video only (not needed) |
| S4b | `RevealAttribute` (idDocNo + idDocIssuer; businessNumber + registrationAuth with IdP 4) | not pursued; T0 fallback (the owner's decision, 25 Nov 2026). No T1/T2 line exists; T1/T2 run in tests only | Lapse-3 (token 1513) registered under O3 for the refusal scene (see the log, 25 Nov) | T0 standing only. The refusal scene uses a second STAGED agent under O3, the owner account that defaulted with Lapse-1. Its line 5 was opened while O3 was in good standing, and in the 26 Nov drill Meter's tab-gate refused its handshake with 403 owner_defaulted while O3 was flagged (`e2e/runs/2026-11-26-hosted-192824Z.md`). An openLine sent while O3 is flagged would finalize rejected with -7316 Flagged, as CI_OWNER's did on 20 Nov; none was sent for O3. O3p, a fresh account of the same person, would not be refused under T0 (standing is per account) |
| S5 | x402 exact CCD payment through the self-hosted facilitator 2.31.0 with ccd-signer adapters | proven 19 Nov 2026 with key-file signers (CI run); the ccd-signer adapters are dropped (25 Nov 2026): key-file signers are the shipped design | `3d191c87…deadee`: 0.05 CCD from CI_WALLET to seller 2's registry agentWallet (= `payTo`), sponsored by SPONSOR through the local facilitator ([`e2e/runs/2026-11-19-golden-path-222502Z.json`](../e2e/runs/2026-11-19-golden-path-222502Z.json)) | key-file signers (in use) |
| S6 | Browser Wallet `sendSponsoredTransaction` for an `UpdateContract` with a non-zero amount | partly proven 25 Nov 2026: a sponsored zero-amount `UpdateContract` (`openLine`) signed in Browser Wallet 2.12.2; the non-zero case is not needed (owners sign only zero-amount calls; every payable settleTab is signed server-side) | openLine `a4c151de…3781b79` and `1cb74369…1bebd054`, sponsored by SPONSOR `3DG5CPMm…87KEkXrE` | agents and cures settle through server-side key-file signers (the shipped design) |
| S7 | (optional) `id-app-sdk` `create_account` on testnet | dropped (25 Nov 2026) | | second account in use (O3p, from `scripts/testnet/accounts.ts`) |

## Log

- 18 Nov 2026: fetched the live testnet registry modules (`pnpm registry:fetch`). CIS-8004 is contract
  `CIS-8004`, module `0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb`; CIS-8 is
  contract `CIS-8`, module `3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd`;
  genesis `4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796`.
- 18 Nov 2026: built `tab_bureau` P0/P1/P2, `@opentab/codec` and `@opentab/registry`. Rust and
  TypeScript agree byte for byte on all 9 signed messages and all 100 contract-type vectors.
- 18 Nov 2026: the live registries differ from their `.rst` specs. CIS-8004 `agentOf` returns
  `Option<AgentView>` with an extra `on_chain_metadata` field; `getAgentWalletNonce` returns
  `Option<u64>`; its events carry an extra timestamp. CIS-8 `ownerOfKey` also returns Revoked
  registrations. Our parsers follow the live modules (spec §3.5).
- 18 Nov 2026: an adversarial review of the contract reproduced 3 major and 9 minor flaws (cure a
  small default then close; ladder farming with zero-limit lines; a leaked key forging an unbounded
  default; and others). All 12 are fixed with regression tests that replay each exploit; the
  reviewer's proof-of-concept tests now fail at the exploit step. Spec draft 0.2 §7.
- 18 Nov 2026: linked T1/T2 standing to the owner's account key, so a default under one tier blocks
  the owner under every tier (spec §3.4).
- 18 Nov 2026: removed the time-only PastDue from `check_spend`. It froze every tab that sat idle for
  a cycle. tab-gate decides PastDue from receipts (spec §3.9, §4).
- 18 Nov 2026: built the off-chain layer (keyd, handshake, seller, client, tab-gate, facilitator,
  verifier, x402 binding, e2e/local). Signing keys live only in keyd, which signs typed messages
  only (no raw-bytes method) and persists each lane's high-water mark before releasing a signature.
  The local loop runs handshake, openTab, 400 calls on 16 lanes with zero chain transactions,
  settle, default and refusal at a second gate.
- 18 Nov 2026: a second adversarial review of the off-chain layer found and fixed four defects: an
  exact payment replayed for unlimited calls at tab-gate, a stale `check_spend` Go after a default
  event, unbounded proxy request bodies, and a client rewind that stuck lanes. Follow-up fixes:
  refused first vouchers no longer block a lane; calls belong to the cycle of their voucher's
  `issued_at`, so buyers settle cycle `c` in the grace of `c + 1` while calling continuously; keyd
  clamps voucher policy to the on-chain `settled_total + limit`; `GET /tab/:id` needs a signed
  `TabStatusRequestV1`. Spec draft 0.3 §7.
- 18 Nov 2026: testnet identities and accounts are created by `scripts/testnet/accounts.ts` from a
  project wallet whose recovery phrase stays in `~/opentab-keys/` (runbook
  `docs/runbooks/testnet-accounts.md`); the 16 team accounts are in `docs/provenance.md`.
- 18 Nov 2026: deployed `tab_bureau` to testnet: module
  `cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d`, instance `<13064,0>`, admin
  `DEPLOYER` (`docs/deployments/testnet.json`). The `config` view returns exactly the init bytes and
  the instance holds 0 CCD. This is a regular `cargo concordium build` (schema embedded); the
  verifiable build needs Docker and will replace it through the admin `upgrade` entrypoint, keeping
  the address.
- 19 Nov 2026: web-sdk 12.0.2's `getAccountTransactionHash` hashes a transaction without its
  block-item kind byte, so its hash never matches the node's (proven on testnet for V0 during S1:
  node `827be2…`, web-sdk `8e367f…`). Everything that names a transaction now uses
  SHA-256(`serializeBlockItem`): onboarding (`v0TransactionHash`), the facilitator
  (`transactionHash`, the client hash it keys requests by) and the indexer's anchor signer. The V1
  (sponsored) case has the same code shape; the first sponsored transaction confirms it live.
- 19 Nov 2026: built the agents and the services around them (agent-kit, Scout, Meter, Notary,
  Bureau, Lapse, DRP-1, onboarding, the CLI and verify kit, the indexer and standing API, the web app).
  Every model call goes through agent-kit: `claude-opus-5-5`, adaptive thinking, an explicit effort
  per route, structured outputs, server-side fallbacks (`fallbacks: "default"`), refusal checked
  first, untrusted text only as quoted data. Models choose and explain; deterministic code moves money.
- 19 Nov 2026: integration decisions.
  - One ccd-tab/v1 A2A card extension: agent-kit's `urn:ccd-tab:v1` with params `binding`,
    `network`, `bureau {index, subindex}`, `sessionKeyNamespace`, `assets`, `handshakeUrl`/`termsUrl`
    for sellers; onboarding adds `role`, the agent wallet (CAIP-10) and `staged`. Cards declare A2A
    at `<origin>/a2a/v1`, where agent-kit serves it.
  - Every agent serves onboarding's pinned card bytes from `CARDS_DIR` (`CARD_SHA256` = the pinned
    one, earlier ones still served at their hashes), and its development card otherwise.
  - The consent link is the web app's `/line/<token>#p=<base64url LineProposalV1>` (session key and
    proposed terms in the fragment, never sent to a server); `opentab line open` and onboarding
    build it.
  - The evidence bundle is the CLI's `opentab-evidence/v1` everywhere: `opentab verify demo` and the
    web app's `/verify` (which imports `opentab/bundle`) read the same file.
  - The indexer contract is `@opentab/indexer-client`; the web app, the CLI, Scout, Meter and the
    Bureau use its schemas. Meter wraps them in answer envelopes, which Scout reads.
  - Each seller's price table (`METER_PRICES`, `NOTARY_PRICES`) is the only source of its prices:
    the seller policy's `price_schedule_hash` and its tab-gate's `PRICES` on Railway both come from it.
  - Railway: one service per deployable, all rendered from `infra/railway/topology.ts`; agents on
    `<role>.<domain>` from one shared `PUBLIC_DOMAIN` variable; tab-gates private behind the agents'
    edges; secrets as base64 variables that `infra/entrypoint.mjs` writes to a tmpfs, keyd beside
    every service that signs; the facilitator and the indexer in separate databases (both keep a
    `schema_migrations` table).
- 19 Nov 2026: the P0 golden path ran on testnet (`e2e/testnet/golden-path.ts`, CI-flagged throughout). Three
  runs passed, and their records are in `e2e/runs/` (`opentab-evidence/v1` with a `.md` companion each):
  [`2026-11-19-golden-path-222502Z`](../e2e/runs/2026-11-19-golden-path-222502Z.json) and then two back to back,
  [`2026-11-19-golden-path-224637Z`](../e2e/runs/2026-11-19-golden-path-224637Z.json) and
  [`2026-11-19-golden-path-225928Z`](../e2e/runs/2026-11-19-golden-path-225928Z.json). Each later run reused the setup
  and opened fresh tabs. Two runs failed closed and are not recorded. The first stopped on a wrong expectation of
  the runner about `check_spend`; the next run cured its default from the kept keyd state and gate store. The
  second stopped on a keyd timeout (below). Two CI seller agents
  (tokens 1311 and 1312, owner `CI_SELLER_OWNER`, wallets `CI_SELLER1_WALLET` and `CI_SELLER2_WALLET`) were
  registered wallet-first, and CI line 0 of agent 1307 was opened with the CI attestor
  (`docs/deployments/testnet-ci.json`). The first real `openTab` / `settleTab` / `reportDefault` / `DefaultCured`
  came from it. In run `222502Z`: 400 paid calls on 16 lanes with CI_WALLET's nonce unchanged; settleTab `7ccc00ad…46a59b`
  OnTime and acked, forwarding exactly 0.4 CCD to seller 1's snapshot wallet; reportDefault `2ff82dcc…600da9` relayed by
  seller 1's tab-gate from the buyer's own vouchers; seller 2 refused a fresh handshake with `403 owner_defaulted`
  seconds after the report finalized; the cure `0b9c5946…b4ec5e` logged `DefaultCured`. `opentab verify demo` passes on the
  record. What the live chain showed:
  - `check_spend` answers per tab in spec §3.9 order, so the Defaulted tab itself is `TabNotActive`, and the
    owner's other Active tabs answer `OwnerDefaulted`.
  - Testnet fees are high at testnet rates: openTab about 46 CCD, settleTab about 30 CCD, an exact transfer
    about 4.6 CCD, all paid by the sponsor. That is about 0.24 CCD of sponsor fees per paid call over a 400-call tab.
  - The web-sdk applies a client's call deadline to server streams, so tab-gate's finalized-block watcher was
    cut every `GRPC_TIMEOUT_MS`. It now streams on its own client (`GRPC_STREAM_TIMEOUT_MS`, 24 h).
  - The verify kit failed every line opened without a verifier proof. A line attested by the flagged CI attestor
    that names no anchors (zero `vra_tx`/`vaa_tx`) is now reported as having no anchored identity proof; any
    other line still needs both anchors.
  - keyd reads a new tab's terms with up to three sequential node calls (15 s deadline each, no retry) and
    has no shared in-flight lookup, so 16 lanes opening at once during a slow spell of the public node
    timed out a run. The runner now makes the first call of a tab alone, gives keyd's client 90 s, and
    calls again after a keyd `unavailable` refusal (nothing was signed). Whether keyd should retry
    transient reads itself is open.
  - DRP-1 is not run for the CI default: one owner account (no pattern across accounts), no typed
    `signDrpRequest` in keyd yet, and the default is cured in the same run.
- 20 Nov 2026: deployment hardening (replaces the two-database setup above).
  - The facilitator and the indexer share the Railway project's one Postgres database
    (`${{Postgres.DATABASE_URL}}`): each keeps its tables, `schema_migrations` included, in its own
    schema (`facilitator`, `indexer`), which its migration step creates and every pooled connection
    selects (`search_path` as a startup option). No manual SQL; a test runs both migration sets
    against one database.
  - The container entrypoint re-executes itself (`process.execve`) once the secrets are files, so no
    long-lived process keeps `SECRET_FILE__*` / `KEYD_KEY__*` in its initial environment. As root it
    runs keyd as a user of its own (uid 1001) and the service as `node` (uid 1000); not root, it
    refuses to start keyd, because keyd and the service would share a uid.
  - The verify kit compares a bundle's `expect.amountMicroCcd` with the bureau call itself: a node
    lists a transaction's calls in trace order with the outermost last, so nested registry reads
    come first (the live openTab `6730e815…` lists four).
- 20 Nov 2026: `tab_bureau` <13064,0> upgraded to the verifiable build `0e9c4127…1229`
  (deployModule `7096e4b4…1a19`, upgrade `e2ddc385…f1c9`, by DEPLOYER). The source is unchanged since
  b0b711c; the previous module `cca64e76…a93d` differs only in embedded build paths and build info.
  All 28 views returned identical bytes before and after, and golden path
  `2026-11-20-golden-path-003024Z` passed on the new module. Details: `docs/deployments/testnet.json`
  and `docs/deployments/verifiable-build.json`.
- 20 Nov 2026: tab-gate exact payments and keyd terms lookups (CI and unit tests only; nothing
  sent to the chain).
  - tab-gate answered `500` after an `exact` payment had settled on testnet (reported live, transfer
    `68f84add…`). The proxy wrapped the upstream fetch body in a new `Response` and dropped the fetch
    `Response`; undici cancels the body of a garbage-collected `Response` unless it is locked, so a
    collection while the gate awaited `/settle` cancelled the body, and setting `PAYMENT-RESPONSE`
    threw. The proxy now reads every upstream body through a reader it takes at once, and the exact
    path reads the whole body (at most 8 MiB) before settling, then answers a fresh response. Nothing
    is settled when the body fails or is too large; once a payment settled, every answer carries
    `PAYMENT-RESPONSE` (a delivery failure is `502 delivery_failed` with it), and each settlement is
    logged. An exact-paid body is no longer streamed: `/settle` waits for finalization, longer than
    an unread upstream body can be relied on. Regression tests run the gate behind node-server with
    the cancellation injected and with real garbage collections (`--expose-gc`).
  - keyd retries transient node errors when it reads a tab's terms (`UNAVAILABLE`,
    `DEADLINE_EXCEEDED`, `RESOURCE_EXHAUSTED`, HTTP 429: at most 4 attempts per call, backoff with
    jitter, a 30 s budget per lookup, a shared pause after a 429), keeps one read per tab in flight
    for every lane, and runs the genesis check beside the first `tabOf`. A read that still fails is
    refused `unavailable` as before, and nothing of it is cached. This answers the open question in
    the 19 Nov entry; the runner's own retry stays.
  - keyd signs `DrpRequestV1` for seller keys (`signDrpRequest`), so a seller can make a DRP-1
    claimant request without its key leaving keyd. The encoder is tested against services/drp's,
    and the signatures against its `authorizeDrpRequest`.
- 20 Nov 2026: contract assurance for `tab_bureau` (CI tests, LOCAL checks, read-only live
  dry-runs; nothing sent to the chain; no file of `contracts/tab_bureau` changed).
  - Property tests in `contracts/tab_bureau_props` (CI contract job): 96 seeded cases of 100
    random calls each, against a build of the same source with `overflow-checks = true`. The calls
    are registerSeller, openLine, openTab, buyer vouchers, settleTab, reportDefault, closeTab,
    closeLine, raiseLimit, resolveDefault and clearFlag. After every call the tests check that
    settled totals never exceed what the buyer's key acknowledged, counters only go up, a line's
    open tab limits stay within the line and `per_seller_max`, no arithmetic overflows, the
    instance holds 0, and `check_spend` never answers Go for a flagged standing key. The crate
    README lists every property. LOCAL: seven mutants of the contract, built from a copy outside
    the repository, all fail the suite.
  - That crate is a workspace of its own, not a member of the root workspace.
    `contracts/tab_bureau/Cargo.lock` is a symlink to the root `Cargo.lock`, and its contents are
    part of the verifiable build's source archive, so a new root member would change the archive.
    Its own `Cargo.lock` pins the root's versions, and it adds no crate.
  - `TransferFailed` (-7331) now has a test (`contracts/tab_bureau_props/tests/transfer_failed.rs`).
    It removes the seller wallet's account from the test chain between openTab and settleTab. That
    state cannot occur on chain, where CIS-8004 only accepts a wallet that signed its proof and
    accounts are never deleted. The settlement is rejected with -7331 and rolled back. The contract
    README says unit tests cover -7331, but no test did until now. The README stays as it is
    because it is part of the source archive.
  - Rejection dry-runs (M4): `e2e/testnet/test/rejections.live.test.ts` (`LIVE=1`) makes 33
    read-only InvokeInstance calls on `<13064,0>`. They cover 20 reject codes and check_spend Go and
    NoGo 1, 4 and 9, and every answer was the expected one. Results, and the codes that cannot be
    dry-run without a key: [`docs/verify-kit.md`](verify-kit.md#rejection-dry-runs).
- 20 Nov 2026: optional legs of the golden path, run live once (CI-labelled; every account and
  agent is a team CI one, `docs/provenance.md`). `golden-path.ts --legs <a,b>` or `--extended` adds
  them; the default path and the nightly workflow are unchanged, and the runner refuses the legs in
  CI. Run [`2026-11-20-golden-path-extended-082242Z`](../e2e/runs/2026-11-20-golden-path-extended-082242Z.md)
  passed with all three legs in about 17 minutes, and `opentab verify demo` passed on its record.
  The default path then passed on its own as
  [`2026-11-20-golden-path-083936Z`](../e2e/runs/2026-11-20-golden-path-083936Z.md) (about 15 minutes), reusing
  the setup and leaving seller 3 and the new agents and lines in the record. `verify demo` passed on
  both records (55 and 23 items), and `scripts/ci/check-explorer-links.ts --online` passed on all 137
  links in `e2e/runs`.
  - Setup, recorded in `docs/deployments/testnet-ci.json` and reused by later runs: four new team
    accounts (CI_OWNER2, CI_PROBE2_WALLET, CI_PROBE3_WALLET, CI_SELLER3_WALLET, each funded by its
    faucet drop first); CI seller 3 (token 1317, tabs up to 100 CCD, registerSeller `22d65467…1ffc`);
    CI_OWNER's second agent `ci-probe-2` (token 1318) and its cap line 1 (100 CCD, openLine
    `4943a42b…bbb1`); CI_OWNER2's agent `ci-probe-3` (token 1319) and its CI line 2 (20 CCD,
    openLine `578a0543…9d7c`). Both agents were registered wallet-first with keyd session keys.
  - **Cap step.** Two 100 CCD tabs with seller 3 on the cap line, each settled in cycle 0 for exactly
    the bureau's `min_step`. Without a CloseAck: `TabSettled` OnTime, unacked, no `CapStepped`
    (`9bd2d856…fc24`, 2,842 NRG). With one: `CapStepped` for line 1 with k = 1 (`386fafbb…3761`,
    3,708 NRG). The unacked settlement ran first, while every other condition of a step held. A
    single tab cannot hold both: after a `current` settlement keyd refuses further vouchers in that
    cycle, and in a later cycle a settlement is OnTime only within the grace period after that cycle
    starts (or after an OnTime settlement in it).
  - **Rejected openLine.** While CI_OWNER was flagged by the run's default, its `openLine` for
    `ci-probe-2` finalized rejected with -7316 `Flagged` (`fe4a699d…929d`; 3,180 NRG, 23.45 CCD paid
    by CI_OWNER). The runner sends it only after a dry run gives exactly that code, and without
    `submitUpdate`'s dry-run gate, which refuses to send a call that would fail.
  - **DRP-1 anchored.** CI_OWNER2's agent defaulted on tab 16 with seller 1 beside CI_OWNER's tab 15
    (reports `166c05a5…e2ad` and `01eca7d1…dea1`). Seller 1's key signed a `DrpRequestV1` in keyd
    and a local Bureau (nonce store in a SQLite file outside the repository) built the pack from
    chain data: 2 owner accounts, ready for an Authority, and labelled CI. The Bureau anchored root
    `18331bee…259a` from ANCHOR (`487719b4…36fc`, 501 NRG), and `drp verify --check-anchor` passed.
    Both defaults were cured in the same run (`64eece15…013e`, `46b9fc8b…408f`). The pack and its key
    stay in the runner's state directory.
  - Code: the verify kit checks expected rejections (`expect.rejectCode`, with the owner flagged at
    the block before for `Flagged`), `expect.capStepped` and DRP-1 anchors (`anchorDRP`,
    `expect.drpRoot`). services/drp gained the claimant's side, `requestDrpPack`, and marks each
    default `ci` plus an informational `no_ci_lines` checklist item. The Bureau anchors packs when
    `DRP_ANCHOR_KEY_FILE` is set. The nightly workflow now verifies the newest default-path record,
    so a same-day extended record cannot stand in for the CI run's own.
  - Open: the Railway topology does not pass the Bureau its anchor key; the web app's `/verify` page
    does not read `expect.rejectCode` yet and would look for `LineOpened` on the rejected openLine.
- 20 Nov 2026: restart safety, third round (CI tests and a LOCAL SIMULATION; nothing sent to the
  chain).
  - Seller epochs (`packages/seller`). Every claim on a voucher carries the epoch of the seller
    process that made it. `engine.recover()` opens a new epoch when a process starts, and tab-gate's
    `main.ts` runs it before it serves. Claims of an earlier epoch belong to a process that is gone, so
    they count as stale at once instead of after `pendingTimeoutMs`: a tab-gate killed with calls in
    flight and restarted on the same store serves the buyer's resent voucher, and the dead calls
    reserve nothing against the limit. Taking over a claim is a compare-and-set on its epoch and
    claim time, so of two concurrent replays of one dead claim exactly one is served; the other gets
    `409 voucher_in_flight` and then the stored receipt. If the old process was still running, its
    late completion gets the stored receipt: nothing is charged twice, but the upstream may have run
    the request twice. One process serves a store at a time (`test/restart.test.ts`).
  - tab-gate retries its startup reads (the testnet genesis check and `sellerOf`) through transient
    node errors, up to 10 attempts within 2 minutes; another network or an unregistered seller still
    fails at once.
  - Client reconciliation (`packages/client`). A lost answer (`facilitator_unreachable`, or a
    502/503/504 that did not come from the facilitator) leaves the outcome of a sponsored
    `settleTab` open. `SponsoredSender` then reads the wallet's next nonce on chain and sends the
    same signed transaction again: at most 10 times, waits of 1 s doubling to 15 s, and no resend
    after 180 s. The facilitator keys the request by that transaction and records the co-signed hash
    before sending it, so a restarted facilitator answers from its ledger, and the chain takes the
    nonce once. Without an answer the client reports `not_submitted`, `submitted_unconfirmed` or
    `facilitator_unreachable`; in the last two cases `Tab` keeps the redemption and the next
    `settle()` sends it first. `e2e/local`'s chaos suite stops the facilitator in the middle of a
    redemption, and the client gets the settlement from the restarted one (LOCAL SIMULATION).
  - Facilitator, x402 `exact` (`services/facilitator`). The scheme submits its transfer inside its
    own `settle`, so the sponsor signer adapter hands the transaction hash to the ledger just before
    the submission. After a stop between submission and record, a retry of the same payment, or
    `recover()` at start, asks the node for that hash and records the outcome instead of making a
    second transfer. `recover()` resolves each row in its sender's queue, so it never races a retry
    of the same request (`test/restart.test.ts`). Until then `exact` was the one path without a
    write-ahead hash.
- 20 Nov 2026: filters on model output, and a limit on Meter's `ask` (CI tests and offline evals
  against agent-kit's `FakeClaudeClient`; no live model run is recorded).
  - Notary's prose guard (`agents/notary/src/repair/prose.ts`). Hosts are read only from URLs and
    from dotted names that end in a real top-level domain (delegated, special-use or
    internationalized), start with `www.` or are IPv4 addresses (`textHosts`, `src/urls.ts`), so rule
    ids (`badge.present`), file names (`agent.json`) and JSON paths no longer discard a valid edit. A
    name under a delegated TLD still counts (`README.md`). Explanations may name no account, badge,
    contract or hash outside the agent's registry record (owner, agentWallet, badge, the CIS-8004
    and CIS-8 contracts, the on-chain metadata_hash), and new prose only those and the ones the card
    already named (`src/identifiers.ts`). Both checks read text as it displays: zero-width characters
    removed, full-width forms folded, defanged and spaced-out dots read as dots, and an account
    address written in groups found by its Base58Check checksum. Any violation still discards the
    whole edit. The eval case `hostile-wallet` now ends with its edit discarded.
  - Scout (`agents/scout/src/llm/wording.ts`). Links and account addresses are removed from the
    report prose and from the published decision reasons before the wording check: URLs of any
    scheme, e-mail addresses, dotted host names, IPv4 addresses, CAIP-10 ids, hex identifiers of 32
    digits or more, long Base58 runs and addresses written in groups. Each becomes `[link removed]`
    or `[address removed]`. Removal is by shape and errs on the side of removing (`Node.js` goes too).
  - Meter (`agents/meter/src/askLimit.ts`). A token bucket per buyer at the public edge limits the
    `POST /v1/ask` answers that called the model. The buyer is a tab (`tab:<id>`) or an exact payer
    (`payer:<account>`), and every alias of one account counts as one payer. The bucket allows 10
    calls at once (`ASK_BURST`), then 6 a minute (`ASK_LIMIT_PER_MINUTE`). Beyond that the edge
    answers `429 rate_limited` with `Retry-After` before tab-gate, so the voucher or payment is not
    used and nothing is charged. The API marks answers that called the model (`x-meter-model-call`);
    the edge counts them and removes the mark, so cached answers, pre-check refusals and forged
    payment headers use no budget. Answers of 400 and above are still not charged, and a buyer with
    many tabs or accounts gets a budget for each.
- 20 Nov 2026: the indexer watches the `tab_bureau` module (CI tests). It records the module the
  instance was created from and every `Upgraded` trace element of the instance in `bureau_modules`
  (migration `002`), in the same database transaction as the block. Blocks indexed before that table
  existed are read again once. Every `BUREAU_MODULE_CHECK_SECONDS` (default 60) it reads the module
  the instance runs at the last finalized block and compares it with `EXPECTED_BUREAU_MODULE` (in
  the Railway topology, the verifiable build `0e9c4127…1229`). A difference is logged at `error` on
  every check and makes `/healthz` `degraded`; `GET /v1/bureau/module` serves the history and the
  check (`services/indexer/src/bureau/module.ts`). The web app's `/verify` page shows the live module
  against `docs/deployments/verifiable-build.json`, with the upgrade history. This makes an upgrade
  visible after the fact. It does not stop one: following goes on through a bureau upgrade (it halts
  only for registry upgrades), and keyd, the client and tab-gate do not pin the module. The staged
  indexer runs `703bb86`, which predates the check (`infra/railway/README.md`).
- 20 Nov 2026: spec draft 0.4 adds §2.11 `DrpRequestV1`, the claimant seller's signed,
  single-use request for a DRP-1 pack. It writes down the format `services/drp` and keyd already
  used: 126 bytes under the domain tag `"CCD-TAB/v1/drp"`, the `CCD-TAB-DRP` header, the route's
  checks in order, and what keyd checks before it signs. The golden vector
  `spec/vectors/offchain/DrpRequestV1.json` is TS-generated and checked by the tests of both
  `services/drp` and keyd. The contract and every existing byte layout are unchanged (spec §7).
- 20 Nov 2026: GitHub release
  [`tab_bureau-v1`](https://github.com/OoJae/opentab/releases/tag/tab_bureau-v1), published at 06:54
  UTC, with its tag on `623f380`. It holds the source archive `tab_bureau.wasm.v1.tar` (SHA-256
  `ace1ed25…9723`, the archive hash in the module's build info), the module `tab_bureau.wasm.v1`
  (140,537 bytes, SHA-256 `0e9c4127…1229`, the module `<13064,0>` runs) and `SHA256SUMS`. The
  repository, and with it the release, is private until submission. The module embeds no source
  link; adding one would change the module ref (`docs/deployments/verifiable-build.json`).
- 20 Nov 2026: the nightly's secrets are environment secrets. The GitHub environment
  `testnet-nightly` (created at 06:54 UTC) allows deployments from `main` only and holds the eight
  secrets `nightly-testnet.yml` names. The repository has no repository-level secrets. Only the two
  jobs that declare the environment (`gate`, `golden-path`) get the secrets, and GitHub starts them
  only for `main`, so a `workflow_dispatch` from another branch is refused at the gate job. The
  environment has no required reviewers, and repository admins can bypass its rules (GitHub's
  default). No run of the nightly had used it at the time of this entry.
- 20 Nov 2026: the CLI is packaged for npm as `opentab` 0.1.0 (`packages/cli`). `build/build.ts`
  bundles every `@opentab/*` workspace package with esbuild. Its 11 third-party packages stay imports,
  pinned to the versions the workspace tests ran. The build fails unless `dependencies` lists exactly
  the packages the bundle imports at those versions, and the output holds no local path and no
  source map. `prepublishOnly` builds and runs every test of the package, and it refuses `npm
  publish` (only pnpm applies `publishConfig.exports`). Piped output is no longer cut at 64 KiB:
  the process exits once stdout and stderr are flushed. The package is built and packed from
  `168b7e4`; publishing it waits for the owner's npm two-factor confirmation, so it is not on npm
  yet.
- 20 Nov 2026: `opentab --version`, and commands loaded on demand (`packages/cli`, CI tests, LOCAL
  timings). `--version` prints the package version, which the bundle inlines from package.json at
  build time (only `name` and `version`). `src/cli.ts` and `src/live.ts` import each command and
  adapter when it is used, and esbuild splits them into chunks. A build now writes `dist/bin.js`
  plus `dist/chunks/`: 14.2 KiB and 23 chunks, about 430 KiB in all (one 389 KiB file before). The
  tarball packed from `168b7e4` predates this change. `--help` and `--version` load no installed
  package. `verify …` loads neither the tab, line, init, notary and gate commands nor the buyer SDK,
  onboarding, keyd's client or the MCP SDK. For the bundle, the build treats
  `packages/registry/src` as free of side effects, which it is (declarations only), so the
  registry's MCP client stays out of the verify path. `build/build.test.ts` records the files Node
  loads for each case. Run from source, `verify` still loads the MCP SDK, because
  `@opentab/registry`'s index imports it. A malformed hash given to `verify tx` or
  `verify settlement` is now a usage error before the node is contacted; before, the command read
  the node's genesis first. LOCAL timings (macOS, Apple M5,
  Node 26.0.0, median of 20 runs; `node -e 0` takes 43 ms): `node dist/bin.js --help` took 212 ms
  before and 54 ms after; `--version` takes 54 ms. From source (`tsx src/bin.ts --help`, median of
  5 and 10 runs), it took 423 ms before and 144 ms after. A read-only `verify demo` of
  `2026-11-20-golden-path-083936Z` with the new bundle passed (23 items).
- 20 Nov 2026: first tier staged on Railway (RAILWAY; details and measurements in
  `infra/railway/README.md`, "Staging status"). Project `opentab`, environment `production`, region
  `sfo`, one replica each: `facilitator`, `cvs`, `verifier`, `indexer` and `web`, with `Postgres`.
  Each was built from a clean `git archive` of `703bb86` (`railway up`, no GitHub connection). No
  service has a public or Railway domain, and the tier has sent no transactions. The shared
  `PUBLIC_DOMAIN` is `useopentab.com`, the planned domain, which is not registered yet. The
  verifier's first deployment failed its health check: its secrets were not set, and the topology
  named the attestor key `attestor` instead of the allow-listed `bureau-attestor`. The topology was
  corrected, and the 07:06 UTC deployment passed. Open defects of the staged indexer:
  - its CIS-8 backfill fails every few minutes on `fe8958103e0b…6eb90b4d` (the `<12801,0>` upgrade at
    block 46,650,578) with "unknown CIS-8 event tag 234", and restarts the whole backfill;
  - its memory grew by about 0.15 GB an hour while it caught up;
  - its badge checks get many HTTP 429 answers from the public node.
- 24 Nov 2026: `useopentab.com` registered (Namecheap BasicDNS). Railway custom domains attached for
  `app`, `index`, `pay`, `verify`, `meter`, `notary`, `scout`, `bureau` and `lapse`, with their 18 CNAME
  and TXT records at Namecheap; all nine certificates issued.
- 25 Nov 2026: domain day (`scripts/deploy/domain-day.ts`). The first tier was redeployed from
  `dba1149`, which fixes the staged indexer's three defects above. The six agents are registered
  wallet-first on testnet and served on the domain (cards in `infra/cards/`):

  | Agent | Token | Owner | Hosted check-badge |
  |---|---|---|---|
  | Scout (buyer) | 1492 | O2 | `badge_valid: true` |
  | Meter (seller) | 1494 | O1 | `badge_valid: true`; `registerSeller` `968463b5…a1cf10` |
  | Notary (seller) | 1495 | O1 | `badge_valid: true`; `registerSeller` `f9c49920…27dbe3` |
  | Bureau (operator) | 1496 | O4 | `badge_valid: true` |
  | Lapse-1 (STAGED) | 1497 | O3 | `badge_valid: true` |
  | Lapse-2 (STAGED) | 1498 | O3p | `badge_valid: true` |

  The Bureau's and Lapse's first cards declared placeholder skills (`standing`, `staged`), but the
  agents serve `explain-standing`, `review-request`, `drp-build` and `lapse-status`, and agent-kit
  refuses to serve a skill its pinned card does not declare, so both crashed at start. Their skills
  now come from dependency-free catalogues their own cards and `register-agents.ts` share; the
  script's `refreshCard` rebuilt the three cards and pinned them again with `setAgentURI` for the
  same tokens. Railway's `volume add` panics on a service name (it takes IDs); the domain-day adapter
  now passes IDs. Both tab-gates are deployed and the indexer scrapes them (`TAB_GATE_URLS`).
- 25 Nov 2026 (afternoon): the first credit lines from owner consent in Browser Wallet. Both owners
  used a Concordium Wallet restored from the project wallet's recovery phrase, in its own Edge profile.

  | Line | Agent | Owner | openLine | Tier, limit |
  |---|---|---|---|---|
  | 3 | Scout (1492) | O2 | `a4c151de…3781b79` | T0, 100 CCD (25 CCD a seller) |
  | 4 | Lapse-1 (1497, STAGED) | O3 | `1cb74369…1bebd054` | T0, 100 CCD (25 CCD a seller) |

  Both carry `ci = false` (the production attestor) and pass `opentab verify line`. Lines 0 to 2 are
  the CI golden path's. The first live run found five defects, all fixed and deployed:
  - `/consent/attest` refused with `anchor_not_finalized`: the page calls it seconds after the CCDVRA
    anchor. `checkAnchor` now waits up to 60 s for a known anchor to finalize (`08f1e3e`).
  - The verifier's gRPC channel to the public node went dead after about 10 idle minutes, and every
    read then hung to `DEADLINE_EXCEEDED`. `chain_unavailable` refusals are now logged with their cause
    (`fd2d332`), and the shared registry client pings every 60 s and drops a channel idle for 4 min
    (`5af02c6`); every service was redeployed with it.
  - The wallet proved with another account of the restored wallet (`credential_not_on_owner`). The
    page now names the account to prove with and explains the refusal (`bd7053c`).
  - Browser Wallet refused `sendSponsoredTransaction` before any prompt: it checks the sender with
    `connectedAccounts.includes(sender)` against base58 strings, and the page passed an
    `AccountAddress` object. The page now passes the base58 string and shows the wallet's own words
    for a failure (`5f3f393`).
  - A second owner account was not connected to the site, and a page cannot request one more
    account; the error now says how to connect it in the wallet (`7488744`).

  `LINE_ID` is set on `scout` (3, tab limit 20 CCD) and `lapse` (4, tab limit 10 CCD): the defaults
  (500 and 200 CCD) exceed the lines' 25 CCD a seller. The sealed shared `ANTHROPIC_API_KEY` is
  committed and referenced on `scout`, `meter`, `notary`, `lapse` and `bureau` (`LLM_DRAFTS=on`,
  10 drafts an hour; the memo route stays off without `OPERATOR_TOKEN`). The CLI is published on npm
  as `@useopentab/cli` 0.1.0: npm refuses the unscoped `opentab` as too similar to `open-tab`.
- 25 Nov 2026 (afternoon, continued): the first hosted agent runs on the consent lines. The hosted
  agents have no shell, so `RUN_ON_START` now starts one command when the service starts: `run` on
  Scout (one paid report run; `RUN_EVERY_MS` stays set at 7 days so its settlement checks run),
  and `run`, `probe` or `cure` on Lapse (`6e84874`).
  - STAGED Lapse drill on line 4, tab 31 with Meter (2 min cycle; Meter chose a 12 s grace; the
    bureau's settle window is 10 min): `TabOpened` `28f10386…5b223c` (13:32 UTC); six paid calls
    planned by Claude, then the payment switch; `DefaultReported` `b537f007…7c34ee` (13:45 UTC) sent by
    Meter's tab-gate through the facilitator relay, proven by Lapse's own vouchers (5 CCD); a new tab
    refused with 403 `owner_defaulted` (13:46 UTC); the cure `82aeefd0…2bb33b` (13:48 UTC) settled
    6 CCD late to Meter's agentWallet and logged `TabSettled` and `DefaultCured`. `opentab verify tx`
    and `opentab verify settlement` pass both (bureau balance 0 after).
  - Scout run `20261125T133235Z-49e7d3` on line 3: `TabOpened` `84d2aa5a…21aac7f` (tab 32, 30 min
    cycle); 200 in-scope agents; report hash `754e2eca…470c0ae` anchored by `b80aee65…0d97387b`;
    published at `https://scout.useopentab.com/v1/report.md`. Meter charged 20 calls (the 20 CCD tab at
    1 CCD a call) and refused 180, which the report's headline counted as paid; the headline now
    counts charged calls (`ae54309`). The scope is the 200 lowest token ids, the oldest agents, and
    none of them has a valid badge (local recomputation agrees with the indexer on valid agents).
  - Scout settled tab 32 on its own at the end of the cycle: `settleTab` `5d6e4aa9…0920a1` (14:03 UTC),
    20 CCD on time to Meter's agentWallet, acked by Meter's CloseAck; `opentab verify settlement` passes.
- 25 Nov 2026 (evening): Meter's data calls cost 0.005 CCD (was 1 CCD) and Scout reports on every
  Active agent (`bb9455d`, `153c964`).
  - Meter's seller policy was registered again with the new `price_schedule_hash` (`registerSeller`
    `58bfb694…510c4065`; `register-agents.ts` re-runs it when a stored seller policy changes), and
    tab-gate's `PRICES` follows. Scout's planner then refused its held tab 32, whose agreement still
    charged 1 CCD a call ("200 times" the offer); tab 32 was closed from Meter's side (`closeTab`
    `8b031adb…692090be`, nothing owed) and Scout opened tab 33.
  - The first full run (1,222 agents, 1,298 paid calls) left 778 agents unknown: the public node
    rate-limited the evidence reads. It cost about $40 of Claude, $37 of it the planner resending its
    history uncached over 51 turns. Evidence reads now retry with backoff at concurrency 4, and the
    planner's history is cached.
  - Tab 33's first settlement (`263abb10…8bccf893`, 6.49 CCD) was 11 s past its 3 min grace: the
    facilitator's per-owner daily sponsorship budget (€0.50 by default) refused Scout's first two
    attempts. `OWNER_DAILY_BUDGET_EUR` is now 5 on the facilitator and Scout checks settlements every
    15 s (`SETTLE_EVERY_MS=15000`). Recorded on chain as late; paid in full; no default.
  - The re-run `20261125T163104Z-e35d9e`: 1,223 agents, 1,299 paid calls, planner 16 turns. Unknowns
    fell to almost none (badge valid: 230 pass, the indexer's count; 260 warn where the local and
    hosted verdicts disagree; 733 fail). Report hash `7cb15cfd…6fae0bfc` anchored by `3282eff6…c3203362`.
    About $13 of Claude: extraction $10.21 (898 agents with readable cards), planner $2.98 (2.46M
    tokens read from cache), synthesis $0.07. Tab 33 settled on time (`56fa5ab3…a38e4d1`, 6.495 CCD,
    acked). Open: the model's summary says every call "settled" before the settlement was sent;
    the wording check should catch that.
  - Both open items fixed (`4fe6eec`): a held tab whose per-call maximum differs from the seller's
    current offer is re-priced to the offer, within the price cap, instead of refused (the tab's
    terms fix no price; each voucher states its own `max_price`); closing and replacing it would leave
    Scout unable to buy from that seller for a report window, since the per-seller cap counts the
    closing tab. The synthesis prompt now says the report is written before its tab settles, and
    the wording check replaces prose that says the calls settled.
- 25 Nov 2026 (night): the Scout test run `20261125T201509Z-413275` (1,225 agents, 950 paid calls)
  settled on time inside the run (`settleTab` `78a9c726…19962e0ea0`, 4.75 CCD, acked; tab 33's cycle
  ended mid-run), so its report's "the tab has not yet settled" was wrong; the prose now makes no
  settlement-status claim either way (`d46075b`). Meter answered all 950 calls 200, but 50 were
  registry-only fallbacks after the indexer's per-client limit (300 a minute) answered 429; Meter
  now waits out a busy indexer before falling back (`c72ecc9`), and the report lists failed calls by
  cause (`d349d6c`). Push CI had been red since 20 Nov on one indexer timing test, and bailing there
  hid every later suite; CI now runs every package (`--no-bail`), which showed 24 of 26 passing.
- 25 Nov 2026: S4b goes to its T0 fallback (the owner's decision): a second STAGED agent under O3
  shows that a default follows the owner account. Lapse-3, token 1513 (badge
  `JyP9YHSdzEp59ysfKxdZy`), owner O3, agentWallet W_lapse3 (`4EZu1ALA…zi`, lapse / 4): register
  `834b25f1…632dcd5`, setAgentWallet `7bfca046…670eb5c`, session key `d04d2cdb…` bound
  `8da5d2ce…57a19`, card pinned `0211bfd8…98413` (`e987c1b4…`, served by `lapse`); badge_valid. It
  runs as its own Railway service `lapse-3` (no domain). Its line waits for the owner's consent. The scene
  does not claim that a fresh account of the same person is refused: under T0, standing is per
  account, so O3p would not be.
- 25 Nov 2026 (late): six workstreams merged into main (`c8983ac`, tests `ba114f5`).
  - **CI.** Push CI had failed only on two tests once `--no-bail` let every suite run: the CLI pipe
    test spawned `packages/cli/node_modules/.bin/tsx`, which a clean install does not have (tsx is a
    root devDependency; it now resolves `tsx/cli`), and Scout's world test did not expect `failedBy`.
    Scout's URL-removal pattern was quadratic on long runs of URL-scheme characters with no `://`
    (`a-b.c+` x 8000 took 1.4 s); it now starts a match only where such a run begins, and a 600,000-text
    fuzz shows it removes the same spans. Timing tests check growth, not wall-clock time; the CLI
    deadline test runs on a fake clock. Plan M1's card guard is `infra/test/cards.test.ts`: every
    committed card must hash to its name, parse, keep its URLs on its role's subdomain and load, and
    every `CARD_SHA256` must name a committed card or a register-agents placeholder; one changed byte
    fails CI.
  - **CLI 0.1.1 (not yet published).** `verify demo` with no `--bundle` reads `OPENTAB_EVIDENCE_URL`,
    else `<PUBLIC_BASE_URL>/evidence/latest.json`, else `https://app.useopentab.com/evidence/latest.json`.
    New `verify agents`: per agent in `docs/deployments/testnet.json` `agents`, agentOf finds it
    (registry module refs checked first), it is Active, its agentWallet is set and is not the owner
    or an alias, the card at its agent_uri hashes to the on-chain metadata_hash, and the hosted
    check-badge answers badge_valid. "checked in under N s" is now strict (elapsed < N).
  - **Metrics and evidence.** `/v1/metrics/summary` gains `settledCalls` (the sum of `TabSettled`
    calls, CI lines excluded; ours 3,573). `notaryRepairs` now counts completed repairs only (a paid
    repair, then a `URIUpdated` by an Active agent the payer controls, then a valid badge checked
    after it); the payment count moved to `notaryPaidRepairs`. A repair paid for another account's
    agent is never counted, so the figure errs low. First hosted evidence record
    [`e2e/runs/2026-11-25-hosted-203920Z`](../e2e/runs/2026-11-25-hosted-203920Z.json) (`run.ci = false`,
    labelled HOSTED): 21 transactions (lines 3 and 4 with their CCDVRA/CCDVAA anchors, the STAGED
    drill on tab 31, tabs 32 and 33, Meter's registerSeller, Scout's four report anchors), 3,573 paid
    calls in 5 settlements, 43.735 CCD; `verify demo` passes on it (26 of 26). It holds no receipt
    logs. `/evidence/latest.json` serves the newest hosted record, else the newest golden-path
    default record; we keep that, since the hosted record shows our agents' own traffic, and the CI
    record with its in-browser receipt checks stays one click away on `/verify`.
  - **Sellers and payments.** tab-gate's 402 names `PUBLIC_URL`'s origin as `resource.url`, not its
    private address. A paid route can answer `ccd-tab-charge: <microCCD>`; on a tab the call is
    charged that, clamped to the price, and the header never leaves. Meter's registry-only fallback
    answers (`GET /v1/agents/:token`, and an `ask` built on one) now state charge 0: on 25 Nov, 50
    of 950 paid calls were such answers and were charged. While the indexer is down, such an `ask` is
    therefore free (the model call is still made); the bound is the per-buyer ask rate limit at the
    edge. Spec §4 asks exact payments to be at least the EUR 0.05 equivalent; the testnet rate on
    25 Nov (`microGTUPerEuro`) is about 418.37 CCD per EUR, so the floor is 20.92 CCD, and tab-gate
    now warns at start when its exact price is under it. Meter's gate offers exact at 25 CCD
    (`EXACT_PRICE_MICROCCD`); Notary's repair rises from 20 to 25 CCD, since 20 CCD (EUR 0.0478) was
    under the floor. Both hold the floor up to 500 CCD per EUR and equal the buyer client's default
    exact cap. Notary's gate stays tabs-only: Notary serves its exact-paid repair itself. Scout gains
    Notary as a second seller (`SELLERS` entry with `api: "notary"`, its own 2 CCD per-call cap,
    tool `notary_bulk_lint`; the planner sees counts only); each seller has its own tab and
    settleTab. Nothing on chain changes: exact prices are not part of `price_schedule_hash`.
  - **Contract operations.** keyd's `signLimit` signs a seller's LimitV1 for raiseLimit (seller keys
    only; limit within `KEYD_MAX_TAB_LIMIT`; expiry at most 15 minutes ahead; the signing key must be
    the tab's seller key; refusal `not_tab_seller`; the spec's golden vector reproduced byte for
    byte). The seller SDK's `planLimitRaise` repeats the contract's raiseLimit checks and ceiling in
    the contract's order and by default also wants the last settlement on time and acked. The verify
    kit re-derives closeLine, raiseLimit, pruneExpired, clearFlag and resolveDefault. The admin's
    clearFlag and resolveDefault run through `scripts/ops/review.ts`: the `evidence_hash` is the
    SHA-256 of the operator's decision record, kept outside the repository
    ([`docs/runbooks/review.md`](runbooks/review.md)). `e2e/testnet/contract-ops.ts` (CI accounts
    only) dry-ran ready: line 2 closes (20 CCD released), CI_OWNER2's expired record is deleted,
    and a raise from 1 to 2 CCD on line 0 with seller 1 is under the 5 CCD ceiling.
  - **Operations and docs.** The threat model is updated to the deployed system (findings 10 to 14);
    [`docs/dpia.md`](dpia.md) (a draft for counsel), [`docs/path-to-production.md`](path-to-production.md),
    and runbooks for the freeze and a registry upgrade are added. The indexer now follows a registry
    upgrade to its pinned module; before, it halted again at the same block on every restart.
    `scripts/testnet/repin-registry.ts` dry-ran on 25 Nov: pins unchanged, the repinRegistry call
    as DEPLOYER succeeds without sending (1,102 NRG). The facilitator's `LOW_FLOAT_CCD` is 1,600 CCD,
    about three days of SPONSOR's spend (16,312 CCD left on 25 Nov after 20,000 on 18 Nov). The
    uptime workflow checks the public endpoints, each agent's committed card and both tab-gates
    every 15 minutes (every 30 from later that day, while the repository is private).
  - **Signers (S5).** Every server-side signer reads a sealed variable that `infra/entrypoint.mjs`
    writes to a 0600 file on tmpfs, through `KeyFileAccountSigner`: the facilitator's SPONSOR and
    SPONSOR2, W_scout, W_lapse1, W_lapse3, the Bureau's DRP-1 anchor account and the indexer's
    (opt-in) standing-root anchor account. `@ccd-agent-kit/ccd-signer@0.0.1` needs a native pcsclite
    build the workspace does not allow; `CcdSignerAccountSigner` stays in keyd, tested against fakes
    only. Before mainnet: KMS- or HSM-backed signing (threat model §5.2, §5.9).
  - **S6 and S7.** Owners sign only zero-amount calls in Browser Wallet (openLine, through
    `/sponsor/build`); every payable settleTab, an agent's or a cure, is signed server-side and
    sponsored through `/redeem`, as tabs 32 and 33 and Lapse's cure `82aeefd0…` were. S7 is dropped:
    team accounts come from `scripts/testnet/accounts.ts` under four IdP 0 identities.
  - **Scout's loop.** Scout runs on the Messages API's SDK tool runner
    (`client.beta.messages.toolRunner`, `agents/scout/src/llm/planner.ts`), the plan's named fallback,
    not on Claude Managed Agents. Every tool touches money, keys or untrusted input on our host;
    each turn's `stop_reason` is checked before its tools run; requests carry agent-kit's shared
    defaults (`claude-opus-5-5`, adaptive thinking, `fallbacks: "default"`, the cached system prompt
    with the untrusted-content policy); and the real loop runs offline in CI against a fake client.
    Managed Agents would add a hosted session and keep its history (quoted text from untrusted cards
    and payment decisions) without removing any host-side work.
  - **M9 gate met.** The nightly testnet run passed five times in a row (21 to 25 Nov), more than the
    three the plan asks before the extended tier. Next: JWS-signed cards (item 3), the MCP proxy
    (item 5) and the A2A JSON-RPC handshake (item 7), which need no contract change. Deferred past
    9 Dec, with reasons: the ERC-8004 export (item 1) needs an opt-in consent flow and an EVM key
    funded on Base Sepolia, and publishes permanently; EVM-key vouchers (item 2) and EUR limits
    (item 4) need contract changes, a new verifiable build and an upgrade before the freeze; PLT or
    EURQ settlement with a witness (item 6) waits for witness-free settlement under PLL Enhanced
    (Mar 2027). The devnet PLL Simple tab (item 8) moves to the roadmap (mid-Dec 2026, if Protocol 11
    reaches public testnet).
- 25 Nov 2026 (late): contract operations run on testnet, CI accounts only, in two records so the
  one-time legs keep their own record.
  [`e2e/runs/2026-11-25-contract-ops-223956Z`](../e2e/runs/2026-11-25-contract-ops-223956Z.json):
  closeLine 2 from CI_OWNER2 (`15ac27fa…faf4420a`, 20 CCD released) and pruneExpired of CI_OWNER2's
  expired record (`9cf69ac7…1c80d74ab`, flag ended 21 Nov).
  [`e2e/runs/2026-11-25-contract-ops-224031Z`](../e2e/runs/2026-11-25-contract-ops-224031Z.json):
  openTab 34 on CI line 0 with ci-seller-1 at 1 CCD (`bb8fcc92…16edf9f`), raiseLimit to 2 CCD with a
  LimitV1 signed by ci-seller-1's key in keyd and sent by its wallet, unsponsored
  (`ccdc0316…aba766740f`), and closeTab by the seller (`67d3457f…6e09abc`). `verify demo` passes on
  both. Every non-admin entrypoint of `tab_bureau` has now run on testnet; the admin's clearFlag and
  resolveDefault wait for a real review request. `docs/deployments/testnet-ci.json` still
  names line 2, now closed; the golden path treats a closed line as unusable and opens a new one.
- 26 Nov 2026: push CI on main is green in all three jobs for the first time since 20 Nov (run
  45717444982 on `44bbb60`). The secret scan had flagged ci-seller-1's ed25519 public key in the
  contract-ops test; `.gitleaks.toml` lets that one value through in that one file.
- 26 Nov 2026: five more workstreams merged into main (`68d8c91`).
  - **The handshake's P1 checks are on** (plan M6). Seller side, in tab-gate: the buyer's badge is
    recomputed locally (`403 badge_invalid` unless the seller's policy admits invalid badges: Meter
    refuses, Notary admits); every credential of the line owner must last through the line's
    `valid_until`; the gate's own pinned card must declare the URL dialled; a per-badge bucket
    (5, then 6 a minute) and a per-client bucket (30, then 60 a minute, keyed on the last
    `X-Forwarded-For` entry behind the agent's edge, `TRUST_PROXY=1`). The badge and credential reads
    start only once `lineOf` shows the line pins the presented key and badge, so an unauthenticated
    hello never makes the gate fetch a card. Buyer side, in Scout and Lapse: before dialling, the
    seller's badge must recompute valid and its card must hash to `metadata_hash` and declare the
    URL dialled. A card host that fails is reported as unavailable (503) and never cached as an
    invalid badge; verdicts are cached 5 minutes. A read-only preflight
    (`services/tab-gate/scripts/preflight.ts`) found every hosted agent passing, so no card was
    re-pinned. Latency, p50/p95 in ms: live reads from a laptop, cold: badge 812/954, the line
    owner's credentials 165/242, the gate's own card 794/891, all three in parallel 815/1013;
    cached, under 1 ms. Whole handshakes through tab-gate, LOCAL SIMULATION with fakes delayed to
    those live p50s (150 ms a node read, 650 ms a card), on one machine: the gate answers in 312/343 without P1 and 966/972 with P1
    cold, 311/318 warm; the buyer's whole handshake takes 628/695, 1785/1810 cold and 623/634 warm.
    On e2e/local, a LOCAL SIMULATION (real HTTP and keyd, no network delay), the buyer's handshake
    takes 32/35 without P1 and 36/43 with P1 cold. Hosted figures come from each gate's `/metrics`
    (`tabgate_handshake_duration_seconds`). Limits: a cold P1 handshake adds up to three node reads,
    and a 429 from the public node fails closed (503 `chain_unavailable`); the nightly golden path
    does not exercise P1, because the CI buyer 1307's card is a placeholder.
  - **CLI 0.1.1 hardened** (not yet published). `verify agents` checks seven agents (Lapse-3, token
    1513, added after a read-only check). Card fetches and the hosted check-badge are retried on
    timeouts, connection errors, 429 and 5xx (4 attempts of up to 15 s), and on a check-badge
    verdict that only says the service could not read the chain (seen live on 25 Nov for Notary:
    "chain RPC failed … 502"). One deadline bounds every request and wait of `verify demo` and
    `verify agents`. Three consecutive runs of the built CLI outside the repo at load 24-26 passed
    7 of 7 in 6.2, 10.6 and 7.1 s; `verify demo` with no arguments passed 26 of 26 in 7.7 s. An
    offline bundle download is now `bundle_unavailable` with its cause. `packages/cli/CHANGELOG.md`
    ships in the package.
  - **Review fix-ups.** The threat model's two factual errors (the €0.50 budget refused two
    attempts at one settlement; Meter's busy wait is about 7.75 s) and the service and agent counts
    (thirteen and seven) are corrected. Spec §4 (draft 0.5): `batch-settlement` is the one required
    `accepts` entry and `exact` is offered when the seller sets an exact price, so Notary's tabs-only
    gate conforms. contract-ops keeps a partial record on disk from the first signed transaction, so
    a failure can no longer lose a one-time leg's hash; `verify demo` and `/verify` fail a partial
    record as a whole. The review tool refuses a decision record that still says `FILL IN`. `/verify`
    expects `FlagCleared` and `DefaultCured` for the admin's review entrypoints.
  - **Privacy Guardian disclosure, LOCAL SIMULATION** (`sim/pg-offline`, plan M8). Rust on
    `concordium_base` 11.0.0, the crate Concordium's own `identity_disclosure` tool uses: three local
    guardians (threshold 2), a local identity provider, one synthetic person with two accounts and a
    control person. A DRP-1 pack is the Authority's request; two guardians decrypt their shares of
    `encIdCredPubShare`, which reveals the same idCredPub for both accounts, and the decrypted PRF
    key finds both credentials and not the control's. One guardian alone is refused, and a guardian
    listed twice is refused (the crate's interpolation would count it twice). Every printed line and
    file name says LOCAL SIMULATION. No real credential is decrypted: testnet shares are encrypted
    to Concordium's own guardians. Its own cargo workspace, so the contract's verifiable build is
    untouched; not in CI (a cold build takes over 2 minutes), while `services/drp`'s tests keep its
    DRP-1 fixture in step.
  - **x402 upstream contribution, prepared locally** (plan M6). The canonical repository is
    x402-foundation/x402; its CONTRIBUTING asks for a binding's spec as its own pull request first,
    and for commits that GitHub shows as Verified. PR 1 is a self-contained
    `specs/schemes/batch-settlement/scheme_batch_settlement_concordium.md` plus a three-line
    amendment adding a seller-underwritten credit model to the generic scheme's requirement 7. PR 2,
    `@x402/concordium/batch-settlement/{client,server,facilitator}`, passes upstream's build, lint,
    format and tests (50 new tests) and waits for the spec. Nothing is forked, pushed or posted yet.
    Our binding spec is at draft 0.2 with the port's fixes, and our facilitator scheme now refuses a
    redemption that names a sponsor other than its own signers, failing closed when none is set.
- 26 Nov 2026: wave 2 deployed (`2773371`): tab-gate-meter and tab-gate-notary with `TRUST_PROXY=1`
  start with every P1 check on and confirm their own pinned card declares their handshake URL;
  scout, lapse, lapse-3 and web follow. The read-only preflight passes for every hosted agent.
- 26 Nov 2026 (00:00 UTC): Scout run `20261125T235215Z-e97322`, the first with Notary as a second
  seller and the P1 checks on. 1,231 agents (210 owners), 1,313 paid calls to Meter, all on tab 33,
  none failed; report hash `f409edb5…0b5e7f`, anchored `515b2fb1…bb48fb5`; tab 33 settled cycle 17
  (`d225c10b…dcf085`, 4.71 CCD) and cycle 18 15 s after it ended (`968aec63…027a560`, 1.855 CCD),
  both on time and acked; one earlier settlement attempt met a node `UNAVAILABLE` and was retried.
  About $13.16 of Claude (extraction $10.15 over 881 cards, planner $2.95, synthesis $0.06).
  Scout's handshake with Notary passed the P1 checks on both sides, but the openTab dry run was
  rejected: `tab_bureau` counts a seller's exposure on a line by seller owner or token, Meter and
  Notary have the same owner, and line 3's per-seller maximum is 25 CCD with Meter's tab 33 holding
  20, so a 20 CCD Notary tab was over the limit (5 CCD of room). The contract is right; the wave-1
  note that both tabs fit was wrong. The buyer client now computes that room before the handshake
  and opens at no more than it (next entry); Scout logged only `dry_run_failed`, without the
  contract's error name, which it now logs too.
- 26 Nov 2026: tabs open at the room the line leaves. `codec`'s `tabLimitBounds` mirrors the bound
  of openTab and raiseLimit (the smallest of the seller's `max_tab_limit`, the line's
  `per_seller_max`, its headroom, and `per_seller_max` less the exposure to tabs with the same
  seller owner or token, saturating at zero); the seller SDK's raise ceiling uses the same code.
  `OpenTabClient.openTab` reads lineOf, sellerOf, standingOf and each open tab before it contacts
  the seller, treats the requested limit as a maximum, and refuses with `no_room` (naming every
  bound and every tab counted) when the room is under one call. Scout budgets, plans and reports
  with each tab's actual limit and logs the contract's error name when a dry run fails. e2e/local's
  fake bureau now counts same-owner tabs like the contract; it matched the token only, which is how
  the local worlds missed this. On line 3 today Scout's Notary tab opens at 5 CCD (two lints a
  cycle) beside Meter's 20 CCD tab 33; more room for Notary needs a line with a higher per-seller
  maximum or a smaller Meter tab.
- 26 Nov 2026: wave 3 merged (plan M9 items 3, 5 and 7, a paid Notary repair, builder
  onboarding; spec draft 0.6). Five branches, each reviewed and fixed before the merge; the full
  suite and every typecheck pass. Nothing was sent to the chain by the merge.
  - **Signed agent cards** (spec §2.12, `spec/cis8-namespace-ccdtab.md` §9). A card carries an A2A
    `AgentCardSignature`: EdDSA over the card as the A2A SDKs canonicalize it (a2a-js 1.3.0 and
    a2a-python 1.3.1; a codec test verifies signatures both SDKs made), `kid`
    `urn:ccd-tab:cis8:<CAIP-2>:12801.0:<hex ExternalKeyId>`, the key `ownerOfKey` takes. We follow
    the SDKs rather than the literal text of A2A §8.4.1 (A2A issue #2122): members outside the A2A
    v1.0 schema (`services`, `registrations`) are not signed, and the on-chain `metadata_hash` pins
    them wherever a card is read through its pin. keyd's typed `signCard` signs only a complete card,
    and the daemon refuses it unless `KEYD_SIGN_CARDS=1`; the re-pin scripts sign in process with a
    durable audit log. Verifiers read at most 4 keys, report signatures by keys outside CIS-8 as
    foreign (a card with only those is `unverifiable`, never `invalid`), and refuse only an invalid
    OpenTab signature: buyer `seller_card_signature_invalid`, seller `503 card_signature_invalid`.
    `verify agents` gains a sixth check and Notary the rule `card.signature`. The Bureau's card is
    signed by the allow-listed attestor key, its only CIS-8 binding under O4.
  - **MCP tools on tabs** (§4.1). tab-gate serves `POST /mcp` (`MCP_TOOLS`) through its own exact
    and tab pipeline; a call's voucher binds `POST /mcp/tools/<name>` over JCS of its arguments, and
    payment and receipt travel in `_meta` as the x402 MCP transport has them. The payment must be a
    JSON object and one JSON-RPC message goes per POST; Meter's edge applies the per-buyer `ask`
    limit to `meter_ask` and fails closed on a body it cannot read as one call. `@opentab/mcp`
    (`opentab mcp`) is a local stdio proxy that pays from the buyer's tab at each tool's price. The
    review found three ways around the ask limit (a payment sent as a JSON string, an invalid UTF-8
    byte, a batch with a repeated id) and a proxy that kept paying on a Closed tab after a restart;
    all are fixed with tests. Open: no exact fallback in the proxy for buyers without a line, and the
    threat model does not cover the MCP surface yet.
  - **The handshake's A2A JSON-RPC binding** (§5.1). The same signed hello and accept as the one data
    part of an A2A `SendMessage` with `urn:ccd-tab:v1` activated, answered with a Message, never a
    Task. The agent serves A2A and relays the envelope to its tab-gate, which keeps the only
    responder and nonce store and answers at both URLs once `HANDSHAKE_A2A_URL` is set. Buyers choose
    `auto` (HTTP unless the card states the A2A binding alone), `http` or `a2a`, and dial A2A only on
    the origin of the seller URL they were given. With no delays the A2A answer is within about a
    millisecond of the HTTP one, which is within run-to-run noise.
  - **Paid Notary repair, built and dry-run** (`e2e/testnet/notary-repair.ts`, CI accounts only). Phase
    1 pays Notary 25 CCD exact from CI_WALLET and keeps the repaired card under `e2e/testnet/cards`
    (served by web at `/ci/cards/…`); phase 2 pins it with setAgentURI from CI_OWNER and waits for the
    badge and the indexer's repair count. The signed payment is written to the run's state before it
    is sent and Notary's answer as soon as it is read, so a resumed run never pays twice: the review
    found four ways it could, all fixed. The verify kit gains `expect.payeeAgent`, `agentToken`,
    `agentUri`, `metadataHash` and `badgeValid`.
  - **Builder onboarding.** `/build` and `/guides/agent-wallet` on the web app; every command on them
    is parsed in a test against the CLI and against npm 0.1.0. `gate up` wrote `PRICES` in single
    quotes, which `docker run --env-file` keeps, so tab-gate refused to start: fixed in 0.1.1, and
    the page tells 0.1.0 users to delete them. A read-only agentWallet census at block 51,304,991:
    1,514 agents, 1,232 Active, 37 Active with an agentWallet other than the owner (13 ours, 24 of 20
    other owners), 1,018 paying to their owner, 177 with none. This replaces the plan's "about 2 of
    1,015". The registry gives a new agent its owner as wallet at `register`.
  - **Node's fetch lost https headers after undici loaded** (found by the repair runner). Importing
    undici 8.12.4, as `@opentab/registry`'s safeFetch does, installs its Agent as the process-wide
    dispatcher when none is set, and Node 26.0.0's fetch (bundled undici 8.0.2) then answers every
    https request with no headers (measured: 0 instead of 16). safeFetch now imports
    `nodeFetchFirst.ts` first, so Node's fetch owns the dispatcher wherever registry is imported; a
    test checks the dispatcher in a fresh process and fails without the guard. No hosted service was
    seen to lose a header, but each one imports registry.
  - **Card fields for the re-pin.** Meter's card lists its MCP endpoint (`services`, MCP 2025-11-25),
    and Meter's and Notary's state `handshakeBindings: ["http", "a2a"]`, so buyers in `auto` keep
    dialling HTTP. The seven signed cards are rendered and committed (scout `103aed47…`, meter
    `69a4119c…`, notary `b33cba6b…`, bureau `62b8636a…`, lapse-1 `0be22bcb…`, lapse-2 `87162519…`,
    lapse-3 `1972b0bd…`); each is the pinned card plus one signature, and Meter's and Notary's also
    have the new fields.
- 26 Nov 2026 (06:30–07:15 UTC): wave 3 deployed (`c897e9d`) and every agent card re-pinned signed.
  - Deployed: tab-gate-meter (`MCP_TOOLS`, 8 tools; `HANDSHAKE_A2A_URL`), tab-gate-notary
    (`HANDSHAKE_A2A_URL`), meter, notary, scout, lapse, lapse-3, bureau, web, facilitator, verifier
    and indexer. Both gates log that their own card declares both handshake URLs and that the A2A
    binding is relayed from the agent. Live, read-only: Meter's `POST /mcp` lists its 8 tools and
    refuses a batch with 400 (-32600); an A2A `SendMessage` hello with no envelope gets the HTTP
    binding's `invalid_hello` (400) in-band from Meter and Notary, with `A2A-Extensions` echoed;
    `/build` and `/guides/agent-wallet` answer 200.
  - Re-pinned with setAgentURI from each owner's key file, Lapse-2 first, because the hosted
    check-badge had never read a card that carries `signatures`: it answered `badge_valid: true`
    with no issues. Then the other six. Every badge is valid, hosted and local:
    lapse-2 `6d87b51f…a02f4`, scout `f1022ae6…09b6`, meter `d9398239…78e5`, notary `a9658080…9aff`,
    bureau `3365bec4…aa3c`, lapse-1 `ebc85286…df88`, lapse-3 `063198fc…ad9c`. `CARD_SHA256` is set
    on the six services that serve them, and `docs/deployments/testnet.json` lists all seven with
    `cardSigned: true`, so `verify agents` now fails an unsigned card. It passes 7 of 7: six
    signatures by `ccdtab:session-v1` keys and the Bureau's by its `ccdtab:attestor-v1` key, each
    Active for the agent's owner in CIS-8.
- 26 Nov 2026 (07:17–07:21 UTC): Notary's first paid badge repair, end to end on testnet, CI accounts
  only ([`e2e/runs/2026-11-26-notary-repair-071734Z`](../e2e/runs/2026-11-26-notary-repair-071734Z.json)).
  Agent 1307, the golden path's CI buyer, had a placeholder `agent_uri` and no badge. The free
  lint failed `card.fetched` and the inline draft `badge.present`. CI_WALLET, the agent's own wallet,
  paid 25 CCD by x402 exact to Notary's registry agentWallet, the fee paid by our sponsor
  (`215db144…89c8ae`). The run re-checked Notary's answer (hash, hosting URL, setAgentURI parameter,
  local badge), committed the card, the web app served it at `/ci/cards/agent-1307-2026-11-26-071734Z.json`,
  and CI_OWNER pinned it (`0b79c9f7…b0a4a8`). The badge is valid locally and at the hosted
  check-badge, the indexer counted the repair (`notaryPaidRepairs` and `notaryRepairs`, ours, 0 → 1)
  a minute after the pin, and `verify demo` passes on the record. The dry run had asked the hosted
  facilitator's `/verify` about the real payment with a placeholder signature; it passed every policy
  rule and refused only the signature.
- 26 Nov 2026 (07:21–07:58 UTC): Scout run `20261126T072147Z-7caa0c`, the first with signed cards on
  both sides and Scout's `HANDSHAKE_BINDING=a2a`. 1,231 agents, 1,315 paid calls, none failed;
  report hash `240c0d60…de54`, anchored `186e92ed…4fa05`. Meter's tab 33 settled cycle 32 on time
  (`1332b9c1…d52e`, 5.5 CCD, acked). Scout opened its Notary tab, **tab 35, over the handshake's A2A
  binding**: a `SendMessage` to `https://notary.useopentab.com/a2a/v1` (200 in 562 ms), relayed by
  Notary to its tab-gate, then openTab from Scout's wallet at the room the line leaves (5 CCD of the
  20 asked; `fbc9ff55…7e37`). Its first cycle settled on time 10 s after it ended (`1f7edcbb…a99d`,
  2 bulk lints, 4 CCD, acked). About $13.94 of Claude (planner $3.68, extraction $10.19 over 883
  cards, synthesis $0.07). Scout's binding is back to the default `auto`, which dials HTTP while
  the sellers' cards state both bindings.
- 26 Nov 2026: wave 4 merged: the nightly covers wave 3, the web app shows it, and wave 3's
  surfaces are hardened and documented. Three branches, each reviewed and fixed; the full suite and
  every typecheck pass.
  - **The nightly opens tab B over the A2A binding and pays MCP calls.** CI seller 1's local gate
    gets a TEST ONLY agent front (agent-kit's app, JSON-RPC at `/a2a/v1`, `handshakeBindings
    ["a2a"]`, the A2A extension relaying to the gate) and an MCP tool `quote` over `GET /v1/quote`;
    its price table and `price_schedule_hash` are unchanged. Tab B opens over A2A (the front's
    origin refuses an HTTP hello with `wrong_audience_url`), pays 4 calls over HTTP through the edge
    and 4 over MCP through `@opentab/mcp`'s buyer proxy in process, and settles on time and acked
    for exactly those 8 calls before seller 1 closes it. It runs inside tab D's ten-minute report
    wait, so a run takes no longer, and adds about 100 CCD of SPONSOR's testnet fees. The binding is
    an off-chain fact, so it appears in labels and the companion; the MCP calls are in the receipt
    log as `POST /mcp/tools/quote` over JCS of their arguments, which `verify demo` recomputes. The
    run uses `a2a` rather than `auto` because a client reads a seller's card from the registry, and
    the CI sellers' cards are placeholders; it checks that `auto` would pick A2A from the front's card.
    The dry run on the merged code says P1 checks will be on (1307's badge is valid since its
    repair) and that A2A and MCP will run.
  - **`/agents` and `/verify` run `verify agents`' six checks in the browser** with the CLI's own
    `verifyAgent` (exported for the browser through `@opentab/registry/browser`, which carries no
    safeFetch, gRPC or MCP SDK; a test walks its imports). The browser reads `agentOf` itself over
    gRPC-web at one finalized block, hashes each card against it and verifies the JWS. The server
    (`GET /agents.json`) reads what a browser cannot: the cards (no CORS), CIS-8 and the hosted
    check-badge, with the CLI's reads, 3 agents at a time, a 45 s deadline, one refresh at a time,
    cached for 2 minutes (15 s after a failed read). The page says which values it takes on the
    server's word: a lying server could make a signature by a key the owner never bound pass the
    binding rules, but cannot pass off other card bytes. Which tokens are OpenTab's, with their names,
    roles, staged labels and `cardSigned` flags, come from `docs/deployments/testnet.json`.
  - **Hardening.** Meter's HTTP ask limit now fails closed like the MCP path: a `PAYMENT-SIGNATURE`
    that names no buyer gets 400 `malformed_payment` ("nothing was charged") without reaching the
    model, and `payerOf` reads a header as tab-gate's decoders do (it wanted padded base64, so an
    unpadded exact payment had escaped the limit). The CLI bundle needed its own fetch guard: esbuild
    put registry's guard after the external undici import, so `init`, `line`, `notary`, `tab settle`
    and `mcp` would have lost https headers on Node 26; `bin.ts` now imports
    `@opentab/registry/nodeFetchFirst` first, and the bundle test probes the dispatcher. 0.1.1 must
    be built from this commit or later.
  - **Uptime** also checks Meter's and Notary's A2A endpoints (an empty hello answered in-band with
    `invalid_hello`), Meter's MCP `tools/list`, the `/build` and agentWallet guide pages, and that each
    served card carries exactly one `urn:ccd-tab:cis8:` signature (shape only; `verify agents`
    verifies it on chain).
  - **Threat model**: the MCP surface (§5.13), the buyer's MCP proxy (§5.14), the A2A binding (§5.4)
    and card signatures (§5.15); findings 15 (fetch dispatcher, fixed), 16 (HTTP ask limit, fixed),
    17 (MCP host configs run `npx -y` unpinned with the buyer's wallet key, open until 0.1.1 is on
    npm) and 18 (card members outside the A2A schema are not signed, by design, open). The root
    README says what runs on testnet today.
  - Deployed 26 Nov 2026 08:50 UTC (`6640eb7`): meter and web. Live: a `POST /v1/ask` with an
    unreadable `PAYMENT-SIGNATURE` gets 400 `malformed_payment`, an unpaid one still gets the 402;
    `/agents.json` reads all seven agents with every check passing; `/agents` and `/verify` answer
    200; the uptime script passes on all nine hosts with the new checks.
- 26 Nov 2026 (12:51 UTC): the first nightly with wave 3 on its default path passed (GitHub run
  45823431404 on `7783a19`, record `2026-11-26-golden-path-125152Z`, uploaded as the `e2e-runs`
  artifact). The handshake P1 checks were on at the CI gates, since agent 1307's badge is valid
  after its repair. Tab B, **tab 38, opened over the A2A binding** through seller 1's local agent
  front (`62a3aaa9…1f52`), paid 4 calls over HTTP and 4 over MCP, settled on time and acked for
  exactly 0.008 CCD (`206b21d1…62c2`, "8 calls, 4 over MCP") and was closed by the seller
  (`9ead66b0…68e3`). Tab A paid 400 calls on 16 lanes in 4.5 s with CI_WALLET's nonce unchanged,
  and seller 2 refused the defaulted owner with 403 `owner_defaulted` 2.0 s after `DefaultReported`
  (`7bc28d06…b056`); the cure followed.
- 26 Nov 2026 (18:03 UTC): the owner opened **line 5 for Lapse-3** (STAGED, token 1513) on the
  consent page as O3, in Browser Wallet: a Verify & Access V1 eligibility proof bound to the line's
  terms (request anchor `ca0dceef…a9765f29`, audit anchor `6843c3b2…85b1c133`), the Bureau
  attestor's T0 attestation (key `4caeea7e…`), then openLine signed by O3 and sponsored
  (`a6f34107…8319fa`, block 51,328,788). T0, 100 CCD with 25 CCD per seller, valid to 25 Dec 2026,
  not CI. O3 now owns two lines (4 for Lapse-1 and 5 for Lapse-3), which the refusal drill needs: a
  default by Lapse-1 flags O3, and Lapse-3 must then be refused.
- 26 Nov 2026 (18:30 UTC): the x402 binding's spec is proposed upstream, as a **draft pull request**:
  [x402-foundation/x402#4456](https://github.com/x402-foundation/x402/pull/4456), "docs(specs): add
  batch-settlement binding for Concordium", from the fork `OoJae/x402`. Two commits, rebased onto
  upstream `main` (`4f3c7851`; upstream's batch-settlement specs had not changed since the port) and
  SSH-signed with a key the owner added to the account as a signing key; GitHub shows both as
  verified, as upstream's contribution rules require. They are authored with the account's GitHub
  no-reply address. It is a draft because upstream asks that AI-assisted work be reviewed by its
  author before review starts; its text says so and that the reference implementation's repository
  becomes public by 9 Dec. The mechanism (pull request 2) is rebased and signed locally and waits for
  the spec, as upstream's process asks.
- 26 Nov 2026 (18:30 UTC): **`@useopentab/cli` 0.1.1 published to npm** by the owner, with their
  security key, from the tarball packed and tested here (`pnpm pack` at `d502040` with the changelog
  dated; the published `dist.shasum` `a9728d5d…c336` and `integrity` `sha512-DPKtwF7w…7BQ==` are
  those of the tested tarball). Before publishing: the CLI suite passed (256 tests), the tarball
  installed into an empty folder and ran `verify agents` 7 of 7, and its contents passed the secret
  scan. After: from an empty folder, `npx @useopentab/cli@0.1.1 verify demo` (no `--bundle`) passed
  26 of 26 and `verify agents` 7 of 7. 0.1.1 brings `verify agents`, `verify demo` without a bundle,
  `opentab mcp`, init's companion links and checked `--step/--tx` hashes, unquoted `PRICES` from
  `gate up`, and the CLI's own fetch guard. The web app's /build and agentWallet guide now mark no
  command as unreleased, and every documented MCP host config pins `@useopentab/cli@0.1.1`, which
  closes threat-model finding 17 apart from npm provenance.
- 26 Nov 2026: wave 5 merged and deployed (`49a73f2`; lapse, lapse-3, indexer, web): what the
  fact checks of the user-facing material found in the repo, fixed.
  - **`verify demo` and `verify agents` get a hard deadline** (CLI 0.1.2, unreleased). The 13:02 UTC
    runs that took about 1,060 s were this laptop sleeping with its lid closed (the power log shows
    a 1,054 s sleep from 13:02:10 UTC), not the node: Node's timers count time asleep, so every read
    expired at once on wake. The review of the fix still found real gaps, now closed: a read given up
    at the deadline left its gRPC call open until the client's own 30 s deadline (registry now
    cancels it at the transport through a call-signal interceptor that only the CLI's reads use), an
    HTTP request that ignored its own limit could hold the command, and a pinned badge's card fetch
    had its own 60 s budget. The commands now end by `--timeout` plus one second against a node that
    never answers, stalls, resets or answers late (tested against local HTTP/2 servers); items whose
    reads ran out of time are "not checked", never failed; and a run interrupted by sleep says so
    (`process paused: …`).
  - **The web app says only what it checks.** The landing page claimed every voucher, receipt and
    attestation signature is re-checked in the browser; for the hosted record, which carries no
    receipt log, none is, and attestations are checked only by `verify demo`. The landing, /verify
    and the docs now say exactly what each record kind gets, with the 2,000-signature browser limit.
    The dashboard's "one settlement per N paid calls" was paid calls per sponsored transaction (all
    kinds), now labelled so; its "first cycle all-in" row left out the identity-proof anchors and is
    renamed. The indexer's summary now reports CI's share (`ci`) of the figures that count by sender
    or sponsor, and the dashboard shows it, since the nightly's sponsored transactions are included.
  - **The STAGED refusal drill is runnable** (`docs/runbooks/lapse-drill.md`, a read-only
    `pnpm --dir agents/lapse preflight`): a `DRILL_ID` retires a cured drill and opens a fresh tab
    (Lapse-1 had kept re-attaching to cured tab 31), a cure counts as tripped so a cured drill never
    pays again under its id, Lapse-3's probe opens at most 1 CCD and no longer needs a model key,
    and the services log at start whether a drill's settings are complete.
- 26 Nov 2026 (19:13–19:29 UTC): **the STAGED refusal drill, end to end on testnet** (team agents,
  everything labelled STAGED; `docs/runbooks/lapse-drill.md`, drill id `2026-11-26`). Lapse-1
  (1497, line 4) opened tab 39 with Meter (`0da44bc9…fa7e59`, 10 CCD), paid 6 calls by voucher and
  stopped paying. Meter's tab-gate reported the default 12 min 42 s later from Lapse-1's own vouchers
  (`294b7b9e…19a1f1`, cycle 0, 0.025 CCD, evidence hash `db838b3a…52e479`), which flagged the owner,
  O3, until 27 Nov 19:25 UTC. **Lapse-3 (1513), O3's second agent on its own line 5, was then
  refused by Meter at 19:27:15 UTC with `403 owner_defaulted`** ("the line owner has an unpaid tab
  reported on chain"), 1 min 23 s after the report: a different agent and a different line, refused
  for its owner's default. Lapse-1 then cured with one sponsored settleTab (`9d6abae7…e216ca`, 0.03
  CCD, acked; `TabSettled` and `DefaultCured`), and O3's flag ended (open defaults 0, defaults 2,
  cures 2). `opentab verify tx` passes on all three transactions, and the preflight passed at each
  phase. The first `run`, at 19:07, was refused 503 before any transaction: `lapse` had started 1.5 s
  earlier, and Meter's gate could not fetch Lapse-1's card from a domain that did not route to the
  new container yet. `serve` now waits until its own card answers at its public URL before a drill
  command (`550a2f5`; it waited 11 s on the next start). Both services are back to
  `RUN_ON_START=off`.
- 26 Nov 2026 (20:31 UTC): **`tab_bureau` <13064,0> upgraded to its verifiable build with a source
  link**, so CCDExplorer and `cargo concordium verify-build --module <module>` can find the source
  (the owner's decision). The 20 Nov module `0e9c4127…1229` embedded no link because the repository
  and its release were private. `cargo concordium edit-build-info --source-link` added
  `https://github.com/OoJae/opentab/releases/download/tab_bureau-v1/tab_bureau.wasm.v1.tar`, the
  release asset that already holds the source archive (hash `ace1ed25…9723`, unchanged), to a copy:
  module `1d75944d…0ab0`. A parse of both modules shows the same sections in the same order, and only
  the custom section `concordium-build-info` differs; code, data, exports and schema are
  byte-identical. `scripts/testnet/upgrade-bureau.ts --execute` deployed it from DEPLOYER
  (`d556391d…dd504`, 1,249.20 CCD) and sent the admin `upgrade` (`0bb87cb3…aa85`, 13.00 CCD): it
  logged `Upgraded 0e9c4127… → 1d75944d…` and `ParamsChanged { what: 4 }`, moved no CCD, all 110
  views returned the same bytes after it as before, the entrypoints are the same 23, and
  `getModuleSource` equals the local file. The indexer's `EXPECTED_BUREAU_MODULE` is updated and its
  health check matches again; the release carries the new module and a `SHA256SUMS` covering all
  three files, and the web app's /verify marks the old module as the same build without its link.
  The link resolves only once the repository is public, so CCDExplorer can show the module as
  verified from then on. `cargo concordium verify-build --module tab_bureau-sourcelink.wasm.v1 --source
  tab_bureau.wasm.v1.tar` printed "Source and module match." (exit 0) for the new module too.
- 27 Nov 2026 (17:29 UTC): **`@useopentab/cli` 0.1.2 published to npm** by the owner, with their
  security key, from the tarball packed and tested here (`pnpm pack` at `2759b92` with the changelog
  dated; the published `dist.shasum` `d953ee8e…a0fd0` and `integrity` `sha512-NAKQub+d…4wEmg==` are
  those of the tested tarball). Before publishing: the CLI suite passed (281 tests), the tarball's
  contents passed the secret scan and hold no local path, its manifest equals 0.1.1's apart from the
  version, its `--help` is the same as 0.1.1's, and installed into an empty folder it ran `verify
  agents` 7 of 7 (5.8 s) and `verify demo` 22 of 22 (5.1 s); `verify demo --timeout 3` ended after
  3.3 s. After: from an empty folder, `npx @useopentab/cli@0.1.2 verify demo` passed 22 of 22 (11.0 s)
  and `verify agents` 7 of 7 (9.1 s). 0.1.2 brings the hard deadline of `verify demo` and `verify
  agents` (the wave 5 entry above) and says which metrics leave a CI line out. The first attempt
  failed with `E404` on the upload: the npm web login had expired, and npm answers a scoped publish
  with an expired login 404 rather than 401, without asking for the security key; logging in again
  fixed it. The web app's /build and guides, the README, the verify kit and the threat model now
  name 0.1.2, and every documented MCP host config pins `@useopentab/cli@0.1.2` (the `mcp` command
  is unchanged from 0.1.1; the pin is raised so one version is documented).
- 27 Nov 2026: the nightly (GitHub run 46001002548, 12:43 UTC) **failed before the golden path**, in
  the indexer's live suite: when `upgrade-bureau.ts` recorded the 26 Nov source-link upgrade, it
  replaced the 20 Nov upgrade's transactions in `docs/deployments/testnet.json`, so the test rebuilt
  the module history from the init and the newest upgrade only and expected two rows where the chain
  has three. The chain was right. `testnet.json` now lists every upgrade under `upgrades` (20 Nov
  `e2ddc385…`, `cca64e76…` to `0e9c4127…`; 26 Nov `0bb87cb3…`, to `1d75944d…`), `upgrade-bureau.ts`
  appends to that list instead of overwriting it, and the live suite reads every entry (5 of 5 on
  testnet). No golden-path run happened on 27 Nov until the nightly was started again.
- 28 Nov 2026: the x402 spec pull request
  [x402-foundation/x402#4456](https://github.com/x402-foundation/x402/pull/4456) was **marked ready
  for review**, after the owner reviewed it end to end; its AI disclosure now says so in the past
  tense, as upstream's CONTRIBUTING.md asks of AI-assisted work.
- 28 Nov 2026 (18:37–18:59 UTC): **hosted evidence for the video**, in one record,
  [`e2e/runs/2026-11-28-hosted-185829Z`](../e2e/runs/2026-11-28-hosted-185829Z.md) (spec
  `scripts/evidence/hosted-2026-11-28.json`); `npx @useopentab/cli@0.1.2 verify demo --bundle` passes
  it 22 of 22. It becomes `/evidence/latest.json`.
  - **Scout's burst** (`e2e/testnet/scout-burst.ts`): Scout's identity, line 3 (production
    attestor) and wallet W_scout, against Meter's public gate and the hosted facilitator, from the
    operator's machine with a local keyd on Scout's key and a fresh state (the hosted Scout and its
    keyd never saw the tab). Notary's tab 35 was closed by W_notary first (`ef488a9b…`) to free room
    on line 3 (Meter and Notary share owner O1, so their tabs share the 25 CCD a seller); tab 46
    opened (`521e0218…`), 400 paid calls on 16 lanes in 64.5 s with W_scout's next nonce 20 before and
    after, one settleTab (`91a26f10…`, 1.6 CCD, Meter's CloseAck), closeTab by W_meter (`7fb782ae…`)
    so no later settlement leaves the log behind. The record carries the receipt log, so `verify demo`
    re-checks every voucher and receipt against line 3's pinned key and the tab. 320 calls were
    charged 0.005 CCD; 80 were Meter's registry-fallback answers (its indexer read did not answer in
    time under the burst), receipted at 0 as Meter's pricing says. Until now only the CI buyer had
    this evidence.
  - **A second seller refuses**: the STAGED drill 2026-11-28, armed this time. Lapse-3's probe was
    pointed at Notary (`METER_URL`, a POST offer query, since Notary prices only `POST
    /v1/lint/bulk`) and set to wait for the flag (`PROBE_WAIT_MS`). Lapse-1 opened tab 47 with Meter
    (`cf8ae148…`), paid 6 calls and stopped; Meter's gate reported the default (`fc24fa47…`, block
    18:56:57.8 UTC); Lapse-3 saw the flag at 18:57:00.9 and Notary's public gate,
    `https://notary.useopentab.com/.well-known/ccd-tab/handshake`, answered 403 owner_defaulted at
    18:57:02.452, 4.6 s after the report's block. The record holds the hello as sent and a curl of
    it (a replay is refused as such; the bytes show the signature under line 5's pinned key, the
    seller and URL named, and the time). Lapse-1 cured (`7486c59f…`); O3 is unflagged (3 staged
    defaults, 3 cures in total). Meter and Notary have the same owner: a second seller agent, gate
    and session key, not a second operator. Both services are back to `off`, Lapse-3 on Meter.
    Tab 47 stays Active on line 4 (5 CCD), so the next drill closes a tab first.
  - The runbook (`docs/runbooks/lapse-drill.md`) has the Notary variant. The hosted spec format
    takes receipt logs, a burst measurement and refusals; the last two are in the label and the
    Markdown only (the bundle has no field for them, and a seller's refusal is not signed).
- 28 Nov 2026: **the dashboard's € figures reconciled with the chain**, the build plan's ±1% check:
  `scripts/ops/reconcile-euro.ts` reads every transaction behind each € per paid call line from the
  node, converts each fee at its own block's `microGTUPerEuro`, recomputes the calls from the decoded
  close vouchers, and compares. Record
  [`e2e/runs/2026-11-28-euro-reconcile-190458Z`](../e2e/runs/2026-11-28-euro-reconcile-190458Z.md):
  exact 12,700 µEUR (18 of 18 transactions, 0.000% apart), steady-state tab 104 µEUR (0.083%),
  first cycle 946 µEUR (0.042%), the "N× lower" ratio 122.1× (0.070%); every fee equals ⌈energy ×
  euroPerEnergy × microGTUPerEuro⌉ at its block. For it the indexer's ledger now lists every
  transaction of a line (up to 100) with `txCount`, read in one snapshot; before, it listed the
  newest 10. Which exact payments exist still rests on the indexer's count (the node has no index of
  a sponsor's transactions); each is checked on chain.
- 28 Nov 2026: the uptime workflow, scheduled every 30 minutes, ran about three times a day on
  26–28 Nov (5.8 to 10.2 h apart): GitHub delays or drops scheduled runs, so they are spot checks.
  The docs now say so; a 99% figure for 9–11 Dec needs a monitor outside GitHub Actions. Also seen:
  Scout's hosted settlement check logged `settlement failed ... UNAVAILABLE` 7 times since 26 Nov
  (node reads; nothing was owed, tab 33 last settled on time on 26 Nov).
- 28 Nov 2026 (owner approved): **an uptime monitor on Railway**, because the GitHub workflow cannot
  back an availability figure. `services/uptime` runs `scripts/ops/uptime.ts`'s `checkEndpoint` (the
  workflow's checks, so "up" means the same) on the nine public endpoints at every minute boundary,
  appends each round to a daily JSONL file on its volume, and serves the time-weighted availability
  of a window at `https://uptime-production-ed3c518e.up.railway.app/v1/uptime(.md)?from=&to=`, with
  the raw rounds at `/v1/samples/<day>.jsonl`. A round's state holds until the next round, for at
  most two minutes; time no round covers is a gap, reported apart and counted neither up nor down,
  and the report gives the coverage. First round 28 Nov 20:47:21 UTC, all nine up. Limits, in its
  README: it runs on Railway like the services (a Railway-wide outage shows as a gap), probes from
  Railway's network, misses outages shorter than a minute and sends no alerts (it logs
  `endpoint down` / `endpoint up again`). It is served at its Railway domain, not at a role on
  `useopentab.com`: a role would make the GitHub check probe it before DNS records exist for it.
- 28 Nov 2026 (owner approved the restart): **Scout restarted** at 20:36 UTC so its service drops
  Notary tab 35 (closed for the burst's room; `tabs restored attached=1 dropped=1`). The restart
  reused the 26 Nov deployment, whose variables still had `RUN_ON_START=run` (set to `off` since
  without a redeploy), so it started a paid report run that was not planned: run
  `20261128T203609Z-6ed20e`, 1,365 paid calls with none failed (1,363 to Meter on the held tab 33,
  2 to Notary on a new tab 48, line 3, opened by Scout's own wallet), 1,273 Active agents, report
  hash `66fa0e1b…8915`, anchored by `10b5324f…` (RegisterData from W_scout). Both cycles settled on
  time: tab 33 cycle 155, 6.815 CCD (`c0b1c063…`), and tab 48 cycle 0, 4 CCD (`d942c65b…`, 26 s
  after the cycle ended), each with the seller's CloseAck. The settlement check logged
  `UNAVAILABLE` twice per seller before that (node reads). At 21:15 UTC Scout was redeployed with
  the same image so the running deployment has `RUN_ON_START=off` (a restart on failure would
  otherwise start another paid run): `runOnStart=false`, tabs 33 and 48 attached. The next
  scheduled run is 7 days after that start, 5 Dec 2026 about 21:16 UTC.
- 28 Nov 2026 (owner asked): **a hosted record of Scout's report run**,
  [`e2e/runs/2026-11-28-hosted-211449Z`](../e2e/runs/2026-11-28-hosted-211449Z.md) (spec
  `scripts/evidence/hosted-2026-11-28-run.json`). It now becomes `/evidence/latest.json`, so it is a
  superset of the 18:58 record: the burst with its receipt log, the STAGED drill and Notary's
  refusal, plus run `20261128T203609Z-6ed20e`. That run comprises tab 48's openTab, the settlements of
  tab 33 cycle 155 and of tab 48 cycle 0, and the report anchor. The record also carries tab 33's
  openTab and all its earlier settlements (25–26 Nov, labelled with the record each first appeared
  in), because the bundle counts a tab's calls only when its settlements chain from the first. The
  totals: 28 transactions; 7,944 paid calls settled in 11 settlements (43.31 CCD). The label is
  "Scout burst and run; STAGED refusal", the longest title that fits the 256-character label.
  `npx @useopentab/cli@0.1.2 verify demo --bundle` passes all 36 items in 40.3 to 50.7 s. The 18:58
  record took 33.6 s at the same time (15.6 s earlier in the day). The margin under the 60 s budget
  is thinner: tab 33's 9 settlements are checked one after another. The 18:58 record stays as it
  was.
- 28 Nov 2026 22:13 UTC: **@useopentab/cli 0.1.3 published** by the owner (security key; shasum
  `980d5a20…`, the tarball tested before). `verify demo` makes each read that cannot change once per
  run and checks a tab's settlements four at a time, so it is faster on records with long tabs and
  no check changed. Run from an empty folder, `npx @useopentab/cli@latest verify demo` passed the
  default record (2026-11-28-hosted-211449Z) 36 of 36 in 12.9 s. Its `--help` is the same as
  0.1.2's. The web app, the README, the verify kit, the threat model and the documented MCP host
  configs now name 0.1.3. The owner's second `npm publish` was refused with "cannot publish over"
  0.1.3, which showed that the first one had gone through.
- 29 Nov 2026: **hardening round after an adversarial review of 28 Nov.** The review read the
  code, the docs and the live services (read-only) and found three kinds of problem. First, the
  buyer side of the money path: in several ways an honest buyer could end up reported in default,
  the one outcome OpenTab must never cause. Second, cheap anonymous ways to use up shared budgets
  and limits. Third, docs that claimed more than the code did. This round fixed in code and docs
  what needed no transaction, no Railway change and no new `tab_bureau` module; the contract's
  source stays byte-identical to the deployed module `1d75944d…`. Nothing here is deployed yet: the
  hosted services get it when they are redeployed, followed by `opentab verify demo` and
  `opentab verify agents`. The threat model (a new §5.16 on the buyer SDK, §6 findings 19 to 36),
  the DPIA, the trust notes, the path to production and the specs (ccd-tab/v1 draft 0.7, the
  batch-settlement binding draft 0.3, the CIS-8 namespace draft 0.3) describe the result.
  - **Honest buyers.** `Tab.settle()` treats any bad, missing or slow close answer as "no ack" and
    settles anyway, and every seller exchange has a deadline over its whole body. A `settleTab` the
    facilitator refuses is sent self-paid from the buyer wallet with the same nonce (on by default).
    After a keyd restore, a lane moves only on a seller receipt sent with the buyer-signed voucher
    it answers, keyd and the client refuse any close above `settled_total + limit`, and a restarted
    buyer rebuilds a cycle's end from `GET /tab/:id?cycle=n`. keyd treats a missing state as a
    restore unless started with `--init`, applies `KEYD_RESTORED` once, and exits when it cannot
    persist; its clients wait 60 s. Scout keeps a held tab through transient errors and cures a
    Defaulted one; the MCP proxy records every tab per seller, buyer and line under a lock and
    settles all of them; the buyer SDK also survives a seller's key rotation, a lost `openTab`
    answer and a broken call between voucher and receipt. A golden-path run that stops after its
    default now cures it in `finally`.
  - **Shared budgets and limits.** The relay sends only prunes that can prune now, under a cap of
    their own, and checks a report's seller signature before it queues. `/redeem` keeps €8 of the
    sponsor's €20 a day, budgets count every alias of an account as one, and sender signatures are
    checked before a request takes a lane or budget. The verifier, tab-gate, the facilitator, the
    indexer, Notary and the Bureau key their per-client limits on the client address Railway's edge
    sets (`X-Real-IP`, then the leftmost `X-Forwarded-For` entry; IPv6 by /64); the verifier adds
    per-terms and per-owner quotas. tab-gate refuses tab limits under 1 CCD and a fourth new tab per
    line owner per day, bounds the charges no voucher acknowledges yet (6.08 CCD on Meter), counts
    refused requests per client before any chain read, and refuses tab ids far above the highest it
    knows. The agents' A2A route reads a body within 10 s before it takes one of 4 slots per client.
    Notary reserves a payer's nonce and limits unsettled model calls; Meter's MCP edge counts the
    ask API's refusals; the indexer checks the client before the key on review requests and gives
    a live lookup a budget of its own.
  - **Protocol and verification.** Vouchers are taken at most 120 s behind and 15 s ahead of the
    seller's clock and never at or after a close request or the line's expiry, and `issued_at`
    strictly increases per lane. The buyer names its own price ceiling and cycle budget
    (`price_above_cap`) and a grace floor. `opentab verify tx` checks `reportDefault` by the
    contract's rules and every bureau transaction against the three modules the instance has run;
    the codec verifies ed25519 strictly by default; `spec/vectors/rules.json` pins the contract's
    rules, and the Rust vector test now fails on drift instead of rewriting the files.
  - **Operations.** `/healthz` of the verifier, the indexer and Scout reports a failing dependency
    as `degraded`; the uptime monitor can push alerts; every service declares restart policy
    `ALWAYS`, and Scout's and Lapse's live variables are declared in the topology; images are pinned
    by digest on Node 26.13.1; the nightly runs its tests in a job without secrets and skips its
    scheduled runs on 8–11 Dec; `scripts/ops/backup.ts` exists; `upgrade-bureau.ts` probes the live
    state before an upgrade (`docs/runbooks/bureau-upgrade.md`), and `deploy-bureau.ts` is a dry run
    by default.
  - **Privacy.** The hosted attestor offers T0 only; the verifier deletes with `secure_delete`; the
    review form says what the contact is for; Scout's output lives outside the repository by
    default; Meter's question cache is swept at expiry; the DRP-1 fixtures name only synthetic ids;
    the secret scan's rules now cover every path.
  - **Deferred: needs a new `tab_bureau` module and a live upgrade** (a decision for the owner, then
    transactions, following `docs/runbooks/bureau-upgrade.md`): evidence for a cycle only before its
    end; reports dated before a cure counted as the same default, and refused after a resolve;
    restoring the ladder on `resolveDefault`; reading the seller key's registration wherever the
    seller side signs; version tags with a migration entrypoint; a mechanism for which sellers can
    step the cap ladder; a refusal that lasts while a default is open (spec §3.12, threat model §8).
  - **Deferred: needs a transaction.** Raising Meter's and Notary's `maxNewTabsPerDay`. Resolving
    tab 50: the 29 Nov nightly (run 46260863001) stopped at "tab D: cure" on a keyd read timeout and
    left it Defaulted under CI_OWNER, so the next nightlies fail at cleanup until the admin resolves
    it after review (`scripts/ops/review.ts resolve-default`). Renewing CI line 0 before it runs out
    on 19 Dec 2026 (`golden-path.ts --execute --renew-line`), which refuses while tab 50 is open.
    Funding CI-only sponsor and relay accounts. One buyer onboarding through `/init` in a real
    Browser Wallet, to lift the "untested" note on `/build`. Running Scout's paid report again, so
    the published report drops the false `recent_changes` warnings, and the 400-call burst, to
    measure Meter's fallbacks. Publishing CLI 0.1.4 with its shrinkwrap.
  - **Deferred: needs the owner's decision.** A bound on Notary's unproven lints; the per-owner
    new-tab cap on days with planned reruns; whether `opentab mcp --settle-on-exit` becomes the
    default (settling the current cycle stops the tab taking vouchers until it ends); owner-signed
    verification requests against the per-owner quota; anchoring the production standing roots
    (one `RegisterData` fee a day); hosting the batch-settlement scheme on the facilitator; a stated
    response time for reviews; whether the 26 Nov nightly record stays without a companion.
  - **Deferred: needs a Railway or GitHub change.** Redeploying every changed service; setting
    restart policy `ALWAYS` per service; `ALERT_WEBHOOK` and a monitor outside Railway;
    `REVIEW_WEBHOOK_URL`; a Claude API key of Scout's own; running `check-edge-keying` after the
    indexer deploy, since the keying above assumes Railway's edge replaces a client's `X-Real-IP`; a
    first backup and a rehearsed restore; a required reviewer on `testnet-nightly` and Dependabot
    alerts; starting `images.yml` once.
  - **Still open in code at the time of writing:** the root `packageManager` is pnpm 11.1.2, whose
    `allowBuilds` can be bypassed (the nightly's key-holding job installs with `--ignore-scripts`);
    the A2A relay does not pass `X-Real-IP` to the gate; the x402 binding package's client drops
    the vouchers of a corrective (`correctiveOf`), which the binding now requires for a resync;
    `railway-secrets.ts` has no dry run by default;
    `e2e/testnet/canary.ts` does not exist, so `canary.yml` stops before it starts.
  - **Closed later the same day, in the integration pass:** `packageManager` is pnpm 11.29.0, pinned
    by its SHA-512 (the lockfile is unchanged); the A2A relay passes `X-Real-IP` on; `correctiveOf`
    keeps each lane's voucher and the x402 client resyncs only on it; `railway-secrets.ts` is a dry
    run unless given `--execute`, and in production needs `--service`. `e2e/testnet/canary.ts` is
    still missing.
- 6 Dec 2026 (owner approved): **review `ci-tab-50`: `resolve_default` on tab 50** (CI_OWNER, line 0,
  Defaulted since a stopped nightly on 29 Nov 2026 left no run state to cure it by payment).
  Transaction `5872cc2ec15c0bb7a6e7685b4f9f36f22dc13d7d1580ac3dbbd35622344a2bf6`; evidence hash
  `03d5ca833f9c0ee3d2fbd3616e78ad19d2c898d97245b472ec3cab7805740097`. The next nightly's cleanup
  closes the tab from the seller side.
- 6 Dec 2026 (owner approved): **`tab_bureau` `<13064,0>` upgraded to `ab406c91…d96d`**, the
  verifiable build that accepts EVM (secp256k1) buyer session keys (spec draft 0.8) and reads only
  the `Config` prefix in `upgrade`. No stored layout changed (`migrate: None`). Run with
  `scripts/testnet/upgrade-bureau.ts --build-record docs/deployments/verifiable-build-v2.json
  --execute` (that record is now `verifiable-build.json`; the 26 Nov build's is
  `verifiable-build-v1.json`). The state test from the saved on-chain module `1d75944d…0ab0` to the
  new one passed (2 of 2). deployModule `799c2627fff742c6d04aab6d4090779c42102d053365a99b292de8464afc48bc`
  (156167 NRG, 1641.31 CCD); the migrate probes read the live state in 134 of 134 views; upgrade
  `e6da637e4bfa63af83b72df05e49c77fffcdf76bd3aa074273cfa3b0537a46df` at 04:17:08 UTC (block
  51735732, 1615 NRG). All 134 views returned the same bytes after the upgrade as before it; config
  unchanged, balance 0, 23 entrypoints, on-chain module bytes equal to the local file. The indexer's
  `EXPECTED_BUREAU_MODULE` was set at about 04:18 and `/healthz` reported `ok` with the new module by
  04:22 UTC (about 5 minutes from the upgrade). The source archive and modules are attached to the
  release `tab_bureau-v2` (private until the repository is public). The way back is an upgrade to
  `1d75944d…0ab0`, still deployed, which would refuse EVM lines (`KeyNotBound`) until moved forward.
- 6 Dec 2026 (owner approved): **Meter's and Notary's `max_new_tabs_per_day` raised from 20 to 200**
  (audit SEC-5). The bureau counts new tabs per seller and UTC day, not per buyer, so at 20 a handful
  of owner accounts (tab-gate admits 3 new tabs per owner a day) could use up a seller's day for every
  other buyer; at 200 that takes about 67. Each tab's credit stays bounded by its line, so the
  exposure does not grow with the count. `registerSeller` from O1: Meter
  `9c2098342938a10d17c8158ba5cfbd9b3458dc0c295c8c6a280581c913193ce6`, Notary
  `588eeea7a4272ed6dcfea44b9118d2ff9fa34b028f357c0946130ea03f400d4d`; existing tabs keep their
  snapshots (spec §3, `registerSeller`).
- 6 Dec 2026 (owner asked for the recommended options): **the audit's open policy items, decided for
  the testnet submission.** Each can be revisited; none needs a transaction.
  - SEC-2: no owner-signed create of terms yet. The verifier's per-client limits (40 creates per
    client a day) and the 100-anchor reserve for new owners stay the defence; the residual (about
    ten addresses can spend the 500-a-day anchor budget with unsigned terms) is accepted on testnet
    and listed for mainnet.
  - COR-6: Notary keeps the default bound on unprovable charges (twice the highest price plus 16
    times the lowest: 36 CCD at its one price of 2 CCD). With one price it never binds: 16 lanes of
    one unacknowledged 2 CCD call each (32 CCD) is the most a tab can leave unproven, which is
    accepted; `MAX_UNPROVEN_MICROCCD` is left unset.
  - DOC-7: `opentab mcp --settle-on-exit` stays opt-in. Settling the current cycle stops the tab
    taking vouchers until the cycle ends, which would surprise a default user; the exit and
    near-deadline warnings print the exact settle command.
  - MIS-1: the facilitator does not host the x402 batch-settlement scheme for the submission; the
    binding's spec says no deployed facilitator serves it.
  - MIS-3: no promised response time for human reviews; the web form already says so.
  - OPS-18: Scout keeps the shared sealed Claude key; its per-run call budget bounds its use.
  - PRV-15: CLI 0.1.4 is published by the owner from a tested tarball, without npm provenance; a
    tag-triggered OIDC publish comes after the submission.
  - COR-35 was fixed in code the same day (repeated fields, a future `decidedAt` and the template
    reviewer are refused).
- 6 Dec 2026: **exact prices and the buyer client's default exact cap rise from 25 to 30 CCD.** The
  testnet chain's `microGTUPerEuro` on 6 Dec is about 525.74 CCD per EUR, so spec §4's EUR 0.05
  floor is 26.29 CCD, and the 25 CCD set on 25 Nov (which held the floor only up to 500 CCD per EUR)
  is under it; tab-gate warns at start about such a price. Meter's exact price
  (`METER_EXACT_PRICE_MICROCCD`, tab-gate-meter's `EXACT_PRICE_MICROCCD`), Notary's repair
  (`REPAIR_PRICE_MICROCCD`), `@opentab/client`'s `DEFAULT_MAX_EXACT_AMOUNT` and Scout's default
  `MAX_EXACT_MICROCCD` are now 30 CCD, which holds the floor up to 600 CCD per EUR and lets default
  buyers still pay both prices. The badge repair run (`e2e/testnet/notary-repair.ts`) now expects
  30 CCD. Nothing on chain changes: exact prices are not part of `price_schedule_hash`.
- 6 Dec 2026: **an EVM line can be opened from the web app and from `opentab init`** (it took a
  script before). `opentab init --role buyer --key-type secp256k1 [--namespace eip155:<chain id>]`
  binds a keyd secp256k1 key with an `ethereum-personal-sign` proof that names only that key, and
  the consent page lists and checks EVM keys beside ed25519 ones. The hosted registry MCP builds the
  same CIS-8 canonical bytes (217 bytes) and `registerExternalKey` parameter (176 bytes) for an EVM
  key as our codec, byte for byte (probed 6 Dec with a throwaway key), so `init` cross-checks them
  as for ed25519. A seller's session key stays ed25519. The scripted EVM line passed on testnet in
  `e2e/runs/2026-12-06-evm-line-052118Z` (15 of 15 in `verify demo`; tabs 59 and 60, a default
  proven by an EIP-191 voucher and cured; the run's uncommitted edits were this entry and the
  README's EVM line, text only). Two earlier runs the same morning stopped at the cure step (next
  entry); their cleanups cured tabs 56 and 58, and later runs closed them.
- 6 Dec 2026: **every service redeployed from `bb6ba27`** (the bureau upgrade, the EVM line from the
  web app, 30 CCD exact prices); the Postgres password was rotated the same morning. keyd, the facilitator and the indexer now keep their node connection alive
  (`TESTNET_CHANNEL_OPTIONS`, as the verifier has since 25 Nov): the EVM line run twice failed its
  cure step because keyd's first read after a 10-minute wait hung to its 15 s deadline for about
  90 s, on a connection the node's load balancer had dropped while idle. The same would have hit
  Scout, the Lapse agents and the facilitator after any quiet spell. After the deploy: uptime 9 of
  9, and Meter's catalog and Notary's 402 ask 30 CCD.
- 6 Dec 2026: **the Bureau's and Lapse-2's cards re-pinned** with the descriptions the audit asked
  for (DOC-3, DOC-4): the Bureau's names the attestor key it is, Lapse-2's says it shows the T0 limit
  (standing is per owner account). setAgentURI from O4 (Bureau, token 1496)
  `9244be75bf72947dfc90252f6ed2c41d69618e13f634d9375981c46f2c56ad4b` and from O3p (Lapse-2, token
  1498) `45140c15b10f09e00d5f30dfd1908d19ce1dafce6fa0a09d0b93673cb983b364`; both badge_valid; the
  Bureau's `CARD_SHA256` names card `2992985d…d8a1`. `opentab verify agents` passes 7 of 7.
- 6 Dec 2026 (owner approved): **the repository is public**, with its history as it was, following
  [`docs/runbooks/go-public.md`](runbooks/go-public.md). Before the switch, CI's gitleaks scan of
  the whole history passed (job `secrets` on `9b4bfe4`, once the run-record exception also took the
  EVM line record's 33-byte compressed `buyerKey`; `infra/test/gitleaks.test.ts`). After it:
  - protections: a ruleset on `main` (no deletion, no force push, the checks `typescript`,
    `contract` and `secrets` required; the admin role may bypass), secret scanning with push
    protection, private vulnerability reporting (`SECURITY.md` now points to it), read-only default
    workflow permissions and approval for every outside contributor's workflow runs. The
    `testnet-nightly` environment keeps its branch policy and has no required reviewer, so the
    scheduled nightlies still run;
  - `uptime.yml` is scheduled every 15 minutes (it was every 30 while each run billed a minute);
  - `cargo concordium verify-build --module` with no `--source`, so from the source link in the build
    info, printed "Source and module match." for `ab406c91…d96d` (the module of the release
    `tab_bureau-v2`) and for `1d75944d…0ab0` (its bytes fetched from the node). CCDExplorer shows both
    modules as "Unverifiable": it fetched the link while the repository was private and got a 404.
    The links answer 200 now; refreshing that status is up to CCDExplorer;
  - opened without a sign-in: both releases and their archives, the CLI's CHANGELOG (npm's link) and
    the 22 repository file links of the web app's guides and `/build` (which now says where the clone
    comes from);
  - uptime 9 of 9; `npx -y @useopentab/cli@0.1.3 verify demo` in an empty directory with a cold
    cache: 66 PASS, 0 FAIL, checked in 27.8 s.
  The same day the uptime monitor's `ALERT_WEBHOOK` was set to a private ntfy.sh topic (a test
  message was sent to it; the topic is a credential and stays out of the repository), and Postgres was
  backed up with `pg_dump` through a temporary TCP proxy that was removed afterwards (the dump holds
  review contacts, so it is kept off the repository and off Railway).
- 6 Dec 2026 (the owner published it): **`@useopentab/cli` 0.1.4 is on npm** (shasum
  `d577c81a7e932107d1e5663ffb9b873296f855c1`, the tarball packed from `bf584bf` and tested before;
  the CLI source has not changed since). `npx -y @useopentab/cli@0.1.4 verify demo` in an empty
  directory with a cold npm cache: 66 PASS, 0 FAIL, checked in 7.1 s, about 38 s with the install on
  a laptop. The documented pins (the MCP host configs, `verify-demo.yml`, the docs) move from 0.1.3 to
  0.1.4. 0.1.4 reads only the `OPENTAB_` variables, so the web app's guide commands now set
  `OPENTAB_PUBLIC_BASE_URL` and `OPENTAB_FACILITATOR_URL` (they set the 0.1.3 names, which 0.1.4
  ignores, and for `gate up` refuses); a test keeps the old names out of them.
- 6 Dec 2026: **owner alerts and the close-line page.** An owner can now learn that an agent is
  spending and stop it, without OpenTab holding any contact detail:
  - **keyd's spend alerts** (`packages/keyd/src/alerts.ts`). With `KEYD_ALERT_URL` set (https: an
    ntfy topic, or any webhook, which gets a small JSON body), keyd sends one notification per tab,
    cycle and threshold (`KEYD_ALERT_AT`, default 50, 80 and 100%) when a voucher it signs crosses
    that share of the tab's limit or of the key's `cycleBudget`. The tab-limit share is the
    committed amount not settled yet over what the limit still allows beyond `settled_total`, and
    keyd reads the tab again from the node before sending, so a settlement its cache has not seen
    yet does not raise a false alert. What was sent is kept in `alerts.json` in keyd's state
    directory, so a restart does not send it again. ntfy notifications carry a "Freeze this agent"
    button to the web app's close page (`KEYD_ALERT_WEB_URL`, default `https://app.useopentab.com`).
    Sending never holds up a signature: it starts after the voucher is signed, times out after 5 s,
    keeps at most 8 in flight and logs only the host. infra's entrypoint passes the three variables
    to keyd only, so the service beside it does not see the URL.
  - **`opentab watch --owner <account> [--notify <url>] [--json]`** (CLI 0.1.5, not on npm yet)
    follows the indexer's event stream for the owner's lines and tabs, prints one line per event
    with its CCDExplorer link, and can push the same ntfy or JSON notifications.
  - **`/close/<lineId>`** on the web app: the line, its open tabs and what closing does; the owner
    signs a sponsored `closeLine` in Browser Wallet, then the page waits for `LineClosed`. The
    facilitator's `/sponsor/build` already allowed `closeLine` from the line's owner, so its policy
    did not change.

  Limits: the alerts come from the buyer's own keyd, so they cover only the vouchers that keyd signs,
  and only while it runs; nothing is sent from OpenTab's services, and OpenTab stores no contact data
  (the URL lives in the buyer's environment). A delivery that fails is logged and not retried. An
  ntfy.sh topic can be read by anyone who knows its name, so the topic is a credential. `opentab
  watch` reads the public indexer and notifies only while it runs. Closing needs the owner's account
  in Browser Wallet, a desktop browser extension, so a phone notification's button opens a page the
  owner finishes on a computer (`opentab line close` with the owner's key file is the other way).
  Closing stops new spending; it does not cancel what open tabs already owe.
- 6 Dec 2026: **Watch it live**: a visitor of `/verify` can start a short paid run of Scout's and
  watch it. With `LIVE_RUN=on`, `POST /v1/live-run` makes `LIVE_RUN_CALLS` (20) paid calls to Meter
  (`GET /v1/agents/<Scout's token>`, 0.005 CCD each) on the tab Scout already holds, through the same
  payments port, keyd key and lanes as a report run, so keyd's tab limit and cycle budget apply to
  every voucher. `GET /v1/live-run/:id/events` streams one server-sent event per call (lane, seq,
  charge, voucher hash, the receipt's bytes and the seller's signature) and then a summary. The page
  checks each receipt in the browser against the seller key the indexer decodes from the tab, reads
  the line's buyer wallet's next nonce from the node before and after the run, says "N paid calls,
  0 chain transactions" only when it did not move, and links the tab's latest settleTab. Limits, all
  checked before the first call:
  - one run at a time, under a lock shared with the scheduled report and the report-anchor retry: a
    run is refused (409) while either holds it, and a scheduled report waits for a live run to end
    (about a minute) instead of skipping;
  - no run while a settlement check runs, a settlement is in flight or a held tab is due (409), so
    the nonce shows the run alone;
  - at least `LIVE_RUN_MIN_INTERVAL_MS` (3 minutes) between runs and `LIVE_RUN_DAILY_CAP` (30) per
    UTC day (429 with `Retry-After`); both counters are in memory and start again on a restart;
  - the tab's credit (limit minus what is owed) must cover the run plus a reserve for the scheduled
    report (409 `low_headroom` otherwise): `MAX_PAID_CALLS` times the tab's per-call maximum, at
    most three quarters of the tab's limit, unless `LIVE_RUN_RESERVE_MICROCCD` sets it. Scout's
    deployment (4000 calls at 0.005 CCD, a 20 CCD tab) reserves 15 CCD, so live runs use at most
    the first 5 CCD of a cycle and a full report (about 2,650 calls, 13.25 CCD) keeps its room. A
    live run never opens, reprices or settles a tab;
  - a run stops after 3 failed calls; CORS answers only `LIVE_RUN_CORS_ORIGINS`
    (`https://app.useopentab.com`); responses carry no key, file path or internal URL.
  Off by default. The web app shows the card only when `SCOUT_URL` is set.
- 6 Dec 2026 (recorded late): **Scout's payment record is on ERC-8004.** With the consent Scout's
  owner gave on agent 1492, Meter and Notary each posted Scout's settlement record as feedback for
  agent 11072 (Scout's ERC-8004 identity) to the Reputation Registry `0x8004B663…8713` on Base
  Sepolia:
  - Meter (seller 1494, poster `0xf626614b101CA28a5F1B6f909939edc8BAdC6598`), 5 Dec 20:15 UTC, 10
    settled cycles up to 5 Dec 20:11 UTC:
    `0xd165f80aa0ca0f8bf7042db77e7d4f351df7954a2208a48ed24d444b5ddc9e81`;
  - Notary (seller 1495, poster `0x73fCabfC9824979F4b71EABC372361b3940C3D78`), 6 Dec 00:12 UTC, 3
    settled cycles up to 6 Dec 00:00 UTC:
    `0xba11e99ad8f93c19d9ab77e751f5c04a6482afe330b993d9d49efb332ff39c78`.

  `npx -y @useopentab/cli@0.1.5 verify erc8004 <tx>` re-derives each from both chains: 0 FAIL for
  both (6 Dec, about 14:25 UTC).
- 6 Dec 2026 (owner approved): **Scout bought a check from another team's agent**: one x402 exact
  payment of 1 testnet CCD, at 06:58:10 UTC, from Scout's buyer wallet, for a check of Meter
  (seller 1494); the other team's sponsor paid the fee:
  `d3116afd51b0829db262209f40b7b62fe3dcc364fb5351db09d035061764af86`. Scout is the buyer here, and
  the payment is not a tab: it is not another team using OpenTab.
- 6 Dec 2026: **Watch it live on the hosted Scout, and a fix.** After the deploy, a run could be
  refused (409) only because Scout's settlement check, which runs every 15 s, or the report-anchor
  check after it, held the wallet for a moment. `POST /v1/live-run` now waits up to 8 s for those
  routine checks to end before it answers (8f07bb2, 0ba8613), and then refuses with `Retry-After`
  5 or 10 s; a settlement in flight still refuses with 60 s. Checked in a browser on
  `https://app.useopentab.com/verify` the same morning: 20 paid calls on tab 33, 20 of 20 receipts
  verified in the page, the buyer wallet's next nonce 29 before and after the run. The tab's cycle
  514 then settled on time at 08:27:26 UTC (80 calls, 0.4 CCD):
  `86b4877a6b290c115ca847e49b44caa441b2271d246ba05b6a112360f1bff33e`.
- 6 Dec 2026: **an owner alert, end to end.** Scout's `KEYD_ALERT_URL` is a private ntfy topic.
  With `KEYD_ALERT_AT=1` set for one cycle (about 08:33 UTC), keyd sent exactly one notification,
  "agent at 1% of its tab limit", whose button opened `/close/3`. The variable was then removed and
  Scout redeployed, so it is back on the default 50, 80 and 100%. (Removing a Railway variable
  does not redeploy the service: run `railway redeploy`.)
- 6 Dec 2026: **cross-spawn moves to 7.1.2** (417fe6e, an override in `pnpm-workspace.yaml`), inside
  the `^7.0.5` range that `@modelcontextprotocol/sdk` declares, so the CLI's shrinkwrap stays valid;
  the diff from 7.0.6 was read first. Its advisories concern Windows only. The two other Dependabot
  alerts stay open until after the freeze: `ws` (viem pins 8.21.0 exactly) and `uuid`
  (`@concordium/web-sdk` declares it and never imports it); an override of either breaks the CLI's
  shrinkwrap check, and neither is reachable from our code.
- 6 Dec 2026 (the owner published it): **`@useopentab/cli` 0.1.5 is on npm** (14:20 UTC, shasum
  `d75fa8d8871c49e9f053c2d0133b365152e6a67e`, the tarball packed from d77cc60 and tested before:
  `verify demo` 66 PASS, 0 FAIL, 36 items in 27.4 s). From an empty directory,
  `npx -y @useopentab/cli@0.1.5` installs in about 8 s and `verify attacks` answers 35 of 35 in
  3.6 s. The documented pins (the MCP host configs, `verify-demo.yml`, the docs) move from 0.1.4 to
  0.1.5, and the web app no longer labels `verify attacks` "not on npm yet".
- 6 Dec 2026: **the freeze deploy: every service from `3a2ab4e`** (CI green), two days before the
  8 Dec cutoff so it runs overnight before the freeze. The deployment ids are in
  [`docs/runbooks/freeze.md`](runbooks/freeze.md), "Pinned commits". Two uploads failed on
  Railway's side and were sent again: cvs's first deployment failed at Railway's code snapshot,
  before any build, and lapse-3's first upload never created a deployment. Checked after the
  deploy (6 Dec, 14:25–15:40 UTC):
  - `node scripts/ops/uptime.ts`: the nine public endpoints up; Meter's paid route answers 402 to an
    unpaid call; every service that reports a commit on `/healthz` reports `3a2ab4e`; Scout's runner
    is ready;
  - `npx -y @useopentab/cli@0.1.5 verify agents`: 7 of 7; `scripts/ops/railway-drift.ts`: no drift
    in 14 services; `render-cards.ts` and `repin-registry.ts`: nothing to re-pin;
  - a Watch it live run on the new build: 20 of 20 calls receipted in 6.3 s; a second run within
    3 minutes is refused (429, `too_soon`);
  - the alert path: the uptime monitor run locally against `example.com`, with the `ALERT_WEBHOOK`
    the hosted monitor uses, sent one ntfy message ("DOWN app.example.com …") and nothing more;
  - float: SPONSOR 12,576 CCD and SPONSOR2 19,272 CCD, against `LOW_FLOAT_CCD` 1,600;
  - the scheduled `verify-demo.yml` on 0.1.5 passed on GitHub, and the nightly of 12:11 UTC passed.

  Still the owner's, from the checklist: the Claude workspace spend limit, and the backup of
  6 Dec 05:42 UTC moved off the laptop.
- 6 Dec 2026: **the statement page checked against the indexer's own figures, and one fix.** The
  logic of `/statement/<lineId>` (`apps/web/src/lib/statement.ts`, with the web app's indexer client
  and schemas) was run against `https://index.useopentab.com` for every line, 0 to 6 (16:28–16:51
  UTC), and `https://app.useopentab.com/statement/3` and `/statement/1` were read in a browser:
  - line 3 (Scout, agent 1492): 5 tabs (32, 33, 35, 46, 48), 17 settlements (16 on time, 1 late:
    tab 33's cycle 0), 79.925 CCD listed, the sum of the tabs' `settledTotal` (20 + 46.325 + 4 +
    1.6 + 8 CCD), each tab matching on its own. The `TabSettled` feed (`/v1/bureau/events`, 73
    events in all) holds the same 17 transactions, 79,925,000 microCCD and 9,691 calls; the
    owner's standing record says 17 settlements, 16 on-time cycles, 1 late, 5 tabs, 0 defaults.
    All 17 are in `/v1/metrics/ledger`'s lists: the 5 first settlements in `firstCycleAllIn`
    (1,722 of its 1,740 calls), the other 12 are all 12 of `steadyStateTab` (its 7,969 calls);
  - line 4 (Lapse-1, agent 1497, STAGED): 3 tabs (31, 39, 47), 3 settlements, all late, 3 defaults,
    6.06 CCD = the settled totals (6 + 0.03 + 0.03); the feed, the owner's standing record (its
    other line, 5, has no tab: 3 settlements, 3 late cycles, 3 defaults, 3 cures) and
    `firstCycleAllIn` (the other 18 calls) agree;
  - lines 3, 4 and 5 (Lapse-3, no tab yet), the lines that are not CI, add up to 8 tabs, 20
    settlements, 85,985,000 microCCD and 9,709 calls: `/v1/metrics/summary`'s `ours` exactly
    (`tabs`, `settledCycles`, `settledMicroCcd`, `settledCalls`), and the ledger's 1,740 + 7,969
    calls. `firstCycleAllIn`'s 18 transactions are 2 openLine (line 5 has no tab), 8 openTab and 8
    first settleTab. The CI lines 0, 1, 2 and 6 reconcile too (44, 2, 1 and 6 settlements; 8.192,
    200, 0.008 and 0.018 CCD);
  - every line's CSV opens in Python's `csv` reader in strict mode: the header and one row per
    settlement (17 for line 3, 3 for line 4, none but the header for line 5), every row the same
    width, CRLF only, no field that needs quoting (each is a decimal, hex or an ISO time), amounts
    in CCD with up to six decimals that add up to the page's total exactly.

  One count disagreed. Line 1 (CI's probe, agent 1318) read "2 (2 on time, 0 late)", but tab 13's
  cycle 0 settled on time without the seller's CloseAck (`9bd2d856…`, the cap-step leg's unacked
  settlement): the row said so, the CSV said only `on_time=true`, and the standing record counts
  it in `onTimeUnackedCycles`, not `onTimeCycles`. The totals now count such a settlement apart,
  "2 (1 on time, 1 on time without the seller's acknowledgement, 0 late)", so the CI owner's lines
  0, 1 and 6 give 30, 1 and 21, its standing counters exactly; the CSV gains `acked` and `calls`
  at the end, so a reader of the first eight columns keeps them (5e945ad, with tests; the web app
  was deployed from b1911cb the same afternoon). The same day `/sellers` gained each seller's catalog (c37b74b): the
  terms document its card's `urn:ccd-tab:v1` extension names, checked against the policy's price
  schedule hash (`apps/web/README.md`, `GET /catalogs.json`).

- 6 Dec 2026: **the kill switch, end to end on testnet** (`e2e/testnet/kill-switch.ts --execute`,
  record `e2e/runs/2026-12-06-kill-switch-165316Z`, CI accounts only, CI-labelled). The run used
  line 7, a fresh CI line, and its tab 64 with CI seller 1. The close went through the facilitator's
  `/sponsor/build` and the web app's own `closeLine`, as the `/close/<lineId>` page sends it:
  - openLine 7 by CI_OWNER (2 CCD, valid 3 hours):
    `dc873faf5e7f68c0723a4a0a3ca559d6496a79e0131450db00555962f1eda9c9`;
  - openTab 64, sponsored, then 3 paid calls (0.003 CCD receipted):
    `3e6b01395e93f6fe394b3be469e86b007994beaa7323b2b240baa63b48a0eae5`;
  - closeLine 7, sent by CI_OWNER and sponsored by SPONSOR, block 51758435 at 16:54:03 UTC:
    `924f4d1d27e423d21d98aa09b9cb4acea4b8ad3a45f62b65d7e13e4ce71c80c7`. It logged `LineClosed` and no
    `TabClosed`. Tab 64 stayed Active with a close request at the block's time, and the run read
    `check_spend` for it as NoGo `TabNotActive` (1). The close released 1 CCD of CI_OWNER's open
    limits, the unused part of the line: 2 CCD less the 1 CCD tab.
  - the next paid call, 6.1 s after the block's time (the gate's watcher had applied the block 1.0 s
    after the runner saw it finalized), was refused before the upstream API saw it:
    `HTTP 403 {"error":"tab_not_active","message":"check_spend refused this tab: TabNotActive","reason":"TabNotActive","reasonCode":1}`;
  - settleTab 64 cycle 0 after the close, 0.003 CCD to seller 1's wallet, OnTime, acked:
    `a244eeaf6639c820026e50beafdf863a8f7c9ed5532ad18d0dd9cc171f360484`;
  - closeTab 64 by seller 1's wallet:
    `4f95ccc864c871b6919f24971f03573653128ea09f2eef3c59a8162823a14163`. CI_OWNER's open limits
    are back at 125 CCD, the same as before the line.

  The refusal is `tab_not_active`, not `line_not_active` as `apps/web/src/lib/closeLine.ts` said
  (the comment is corrected): closeLine puts a close request on every tab it leaves open, and
  `check_spend` checks the tab before the line. `line_not_active` is what a new tab on the closed
  line gets: the buyer SDK refuses it before dialling, and a hello sent anyway gets
  `403 {"error":"line_not_active","message":"the line is closed"}` from the gate.

  `opentab watch --owner <CI_OWNER>` ran from the start of the run and printed all five events,
  among them `2026-12-06T16:54:03Z  line 7 closed: no new spending on it; its open tabs still settle
  what was used` with the closeLine's link. Verify, with the CLI of this commit:
  - `opentab verify tx 924f4d1d…` passed 10 checks, 0 failed, and names tab 64 as left open with a
    close request;
  - `opentab verify settlement a244eeaf…` passed 16 checks, 0 failed;
  - `opentab verify demo --bundle` on the record passed 143 checks, 0 failed (8 items, 6.9 s).

  Fees came to 205.3 CCD: 48.9 paid by CI_OWNER and 156.4 sponsored. The run was local, at
  79e86a5 with the run's own code still uncommitted; the nightly was not running.

- 6 Dec 2026: **AAuth agent tokens for buyer session keys, opt-in and off** (on `feat/aauth`, not
  deployed). Concordium's AAuth agent provider (AAuth Protocol draft -11; hosted on testnet at
  `https://aauth-testnet.agentcards.site`) gives an agent token to an ed25519 key that is Active in
  CIS-8 and linked by a live CIS-8004 badge of the same owner, and only to whoever signs with that
  key. An OpenTab buyer session key is such a key, so a buyer can carry a standard identity that any
  AAuth resource checks without Concordium code.
  - **Chosen.** The buyer presents the token to its sellers: Scout (`AAUTH_PROVIDER`) and
    `opentab mcp --aauth-provider`. tab-gate (`AAUTH_ISSUERS`) verifies it: the JWKS signature,
    issuer, expiry and request signature. It checks the token against the tab's buyer (the line's
    pinned key, and its buyer agent and owner) and names the agent to the upstream (`x-aauth-*`,
    `tabgate_aauth_requests_total{result}`, one log line per token). It never refuses a call for it.
  - **Not chosen.** A gate that requires AAuth: it would refuse buyers whose line and voucher are
    valid, for nothing the voucher does not prove already. AAuth as the key to the sellers' free
    routes: the agents serve those, not the gate, and they need no identity.
  - **keyd.** The session key signs AAuth's RFC 9421 requests only through a new buyer-only,
    ed25519-only method, `signAAuthRequest`, which builds the signature base itself. The base starts
    with `"@method": `, which no ccd-tab, CIS-8 or card message does. The method is refused unless
    `KEYD_AAUTH_AUTHORITIES` lists the host. `spec/cis8-namespace-ccdtab.md` §4 gains an additive
    note that allows this one signature. `spec/ccd-tab-v1.md` and the contract are unchanged.
  - **Live.** The hosted provider accepted keyd's enrolment signature for the CI probe key and then
    refused on chain grounds: 403 `hint_mismatch`, because badge 1307 links no key (a bad signature
    is answered 401).
  - **Waiting on the owner.** A token needs one transaction from the badge owner,
    `setExternalReference(1307 → the probe key)` (`scripts/testnet/aauth-link.ts`; its dry run
    passes at 2,636 NRG). It was not sent: it is an on-chain change to a CI agent, so it is the
    owner's call. Scout's badge 1492 links its ERC-8004 EVM key, and linking its session key would
    end that link.
- 6 Dec 2026 (owner approved): **AAuth live on testnet.** CI_OWNER sent the badge link at 19:05 UTC,
  `setExternalReference(1307 → the CI probe's session key)` (2,636 NRG):
  `2f7e7039eedbcbbc8120137bcc6ebbefa2de7ed1ade922e789f4c046f21b6a7f`.
  - The hosted provider then issued the key an agent token: `sub`
    `aauth:badge-1307@aauth-testnet.agentcards.site`, valid one hour, `cnf` the probe key, and a
    `concordium` claim naming badge 1307, CI_OWNER and `ccdtab:session-v1` / ed25519. The token
    verifies under the provider's JWKS, and `https://whoami.aauth.dev` answered 200 with that `sub`
    (`scripts/testnet/aauth-check.ts --key ci-probe --badge 1307 --whoami`).
  - babd826 is deployed to tab-gate-meter and tab-gate-notary with
    `AAUTH_ISSUERS=https://aauth-testnet.agentcards.site`. `aauth-check.ts --seller` (new) sent
    each gate one unpaid request presenting the token: Meter `GET /v1/meter` (402, 19:12:19 UTC) and
    Notary `POST /v1/lint/bulk` (402, 19:15:53 UTC; its content-digest signed too). Each gate
    logged `AAuth agent` with `agent="aauth:badge-1307@aauth-testnet.agentcards.site"`,
    `badge="1307"`, `result="verified"`.
  - The paid-call binding (`match`: the token's key is the line's pinned key, and its badge the
    line's buyer) is covered by `services/tab-gate/test/aauth.test.ts`, not yet seen live. Line 0
    has no open tab, and Scout's badge 1492 keeps its ERC-8004 link.
  - Only the gate verifies AAuth. A request the agent's edge does not forward (a GET of a POST-only
    route, say) is answered 404 by the edge and is not counted.
- 6 Dec 2026: **`io.github.OoJae/opentab` 0.1.6 is in the official MCP Registry**, published
  19:05:25 UTC by `mcp-registry.yml` (run 47689204065) after npm served `@useopentab/cli@0.1.6`
  with the same `mcpName`. Registry status `active`, `isLatest` true. The owner published 0.1.6
  from the tarball packed from babd826 (shasum `553cbcdb0d5bb283d17f5f3b204a645869bdc13c`, as npm
  reports it); its `--help` lists the same commands and options as 0.1.5. The documented pins
  moved from 0.1.5 to 0.1.6 (8120229).
- 6 Dec 2026 (owner approved): **Scout bought from three more agents** (one x402 exact payment
  each, from Scout's buyer wallet; each offer's `payTo` checked equal to the seller agent's registry
  `agent_wallet` before signing, and the seller's sponsor paid the fee). Scout is the buyer here:
  these are not other teams using OpenTab.
  - Agent 1597: a security-header and TLS audit of `https://meter.useopentab.com`, 0.788 CCD, at
    19:19 UTC: `635809e7114138ca574fa01f93040491b1e30ec171de3009cfee86e4dd66282a`. The report
    scored the origin 40 of 100. HTTPS, HSTS and nosniff were present, and Content-Security-Policy,
    X-Frame-Options, Referrer-Policy and Permissions-Policy were missing. The seller anchored the
    report's hash (`ed29de62…1c9775`) on chain:
    `6355723a89f6989599722b2f0e83bd1fa3e8fb015a05c0556bd1e09d0f43f3c9`. Fixed the same evening:
    `createAgentApp` (`BROWSER_SECURITY_HEADERS`) and tab-gate (`API_SECURITY_HEADERS`) send the
    four on every answer, and keep a value a forwarded answer set itself.
  - Agent 993: a demo paid answer, 0.001 CCD:
    `2b97fac37ae77ed2b9d9e447aaa6ca9e780ec7907bbc206bbee85e9ca02afe96`.
  - Agent 1482 refused before settling, and nothing was paid: 403 `buyer badge not verified`. It
    looks for a badge that the paying account owns. Scout's wallet owns none: it is badge 1492's
    `agent_wallet`, and the badge's owner is a separate account, as CIS-8004 intends. Agent 993's
    identity extension said the same (`the paying account owns no agent in the registry`), but it
    served the call anyway.
- 6 Dec 2026: **`ws` moves to 8.23.1** (GHSA-37g9-w4hg-h9qr: memory exhaustion through unbounded
  automatic pong responses, fixed in 8.23.0) by moving viem from 2.58.0 to 2.58.10, which pins
  it. `@opentab/erc8004-export` pins viem 2.58.10, and the lockfile holds one viem and one `ws`,
  inside every declared range: no override, and the CLI's shrinkwrap check (`npm ls`) passes.
  viem's notes from 2.58.1 to 2.58.10 were read first: patch fixes (stricter transaction and
  signature parsing, transports, chain data), none to `personal_sign` or message recovery. No code
  in the repository uses viem's WebSocket transport or `ws`, so the running services were not
  exposed; each takes the new tree at its next deploy, and the published CLI 0.1.6 at the next
  release. `uuid` (GHSA-w5hq-g745-h8pq, every version below 11.1.1) stays open:
  `@concordium/web-sdk` 12.1.0, the latest, still declares `^8.3.2` and never imports it, and an
  override outside that range fails the shrinkwrap check.
- 6 Dec 2026: **the pre-freeze checklist run again after the evening deploys**
  (`docs/runbooks/freeze.md`, 22:30–23:45 UTC). "Pinned commits" now has the five services the
  `headers` deploys moved to `8120229` (web, meter, notary and both gates, 19:34–19:47 UTC) and the
  nine still at `3a2ab4e`; each service's newest deployment is the one listed, with status SUCCESS.
  - 1: CI is green on `main` (`a30585b`), and the nightly of 12:11 UTC passed.
  - 3: `railway-drift.ts` finds no drift in 14 services (names only; the two gates' `AAUTH_ISSUERS`
    and Lapse-1's `DRILL_ID` were set by hand, as recorded). Every literal value `services.json`
    declares equals Railway's, compared inside a script that prints names only, except ids the file
    leaves as placeholders (`CARD_SHA256`, `LINE_ID`, the agent and seller token ids); each live
    `CARD_SHA256` is the card the registry pins (`render-cards.ts`). Restart policy `ALWAYS` on all
    14, with nothing staged (the Railway MCP server's `get-service-config`).
  - 4: the facilitator's `/healthz` says `ok` with no alarm; SPONSOR 12,347 CCD (229 CCD spent since
    the freeze deploy's check) and SPONSOR2 19,272 CCD, against `LOW_FLOAT_CCD` 1,600.
  - 5: `node scripts/ops/uptime.ts`: 9 of 9 up; the monitor's `/healthz` `ok`, and the scheduled
    uptime workflow passed at 22:28 UTC. `/v1/uptime.md` still shows three outages in its 24 hours,
    all before the freeze deploys and none since: verify 1 min at 23:52 on 5 Dec, index 2 min at
    04:18 and app 1 min at 08:09 on 6 Dec. The window is clear from 08:10 UTC on 7 Dec.
  - 6: the alert path was tested at the freeze deploy (entry above); the uptime service has not
    been redeployed since.
  - 7: `verify-demo.yml` on 0.1.6 passed, scheduled (20:54 UTC) and started by hand (23:14 UTC).
  - 8, 9: `repin-registry.ts` (dry run) and `render-cards.ts`: nothing to re-pin; `verify agents`:
    7 of 7.
  - 10: `verify demo` passes on the newest bundle (`2026-11-28-hosted-211449Z`, 36 of 36
    items). The `tab_bureau-v2` release files pass `shasum -a 256 -c SHA256SUMS`, and
    `cargo concordium verify-build --module tab_bureau-sourcelink.wasm.v1 --source
    tab_bureau.wasm.v1.tar` (cargo-concordium 5.0.0, in the build image the module names) printed
    "Source and module match." at 23:27 UTC. The module's SHA-256 is `ab406c91…d96d`, the module
    `getInstanceInfo` returns for `<13064,0>`. This ran on the maintainer's laptop, not a clean
    machine; the build itself runs in the pinned image.
  - 11, 12: still the owner's: the Claude workspace spend limit, and a backup
    (`backup.ts --execute` opens `railway ssh`) stored off the laptop, with the one of 6 Dec
    05:42 UTC.

  Also: no Dependabot alert is open. After the `ws` move above, the `uuid` alert was dismissed on
  GitHub as code that is not used, for the reason given there. Scout, Bureau, Lapse and Lapse-3,
  still at `3a2ab4e`, send none of f23824b's four browser headers (checked on `/healthz`); Meter
  and Notary send all four, and the web app sends its own.
- 6 Dec 2026 (owner approved): **Scout, Bureau, Lapse and Lapse-3 deployed from `8120229`**
  (23:39–23:49 UTC, message `headers <service> <commit>`), so every agent sends f23824b's browser
  headers, not only Meter and Notary. The upload is a `git archive` of the commit, byte-identical to
  the evening's. Lapse-3's first upload failed at Railway's code snapshot, before any build, and the
  second went through. What changes for them up to `8120229`: the headers, the entrypoint's list of
  keyd-only variables (`KEYD_AAUTH_AUTHORITIES`), and Scout's AAuth support, off while
  `AAUTH_PROVIDER` is unset (it is). No card file changed, so the uptime monitor stays at `3a2ab4e`
  with the facilitator, cvs, verifier and indexer. Checked after the deploy:
  - `node scripts/ops/uptime.ts`: 9 of 9 up;
  - `/healthz` of Scout, Bureau, Lapse, Meter and Notary: `ok`, commit `8120229`, and all four
    headers (Content-Security-Policy, X-Frame-Options, Referrer-Policy, Permissions-Policy);
  - `npx -y @useopentab/cli@0.1.6 verify agents`: 7 of 7;
  - the logs since the restart hold no warning or error: keyd ready with its one key on each, Scout
    listening with `runOnStart=false` (so the restart sent no paid call), Lapse-1 and Lapse-3
    STAGED and listening.

  The deployment ids are in `docs/runbooks/freeze.md`, "Pinned commits".
- 6 Dec 2026 (found 7 Dec): **the hosted facilitator's first payments between two accounts outside the
  team.** `GET /v1/metrics/summary` counts 4 sponsored transactions under `external` (26.838221 CCD of
  sponsor fees). On chain, each is a 1 CCD transfer from one account outside the team to the
  `agentWallet` of agent 1783 (another team's agent; owner and wallet
  `318D53C2iF9ycmzK3QuTBZUjPw8hBLMYdRwAhBQXjiqipPGJV7`), with SPONSOR
  (`3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE`) as the transaction's sponsor, which is
  what the facilitator's x402 exact payments look like (`payTo` must be the payee agent's registry
  `agentWallet`):
  - 20:49:37 UTC, fee 6.693309 CCD:
    `f696cb71d8f218a34c4dcd4c75cdbfe802ddb9f210d825ab8f267227057043ba`;
  - 20:52:07 UTC, fee 6.693309 CCD:
    `c4e72b7f63e7167e6b6c3b99d48928fd4066dc4636bc8fa170f8e256efff3baf`;
  - 21:08:33 UTC, fee 6.698324 CCD:
    `2f127c7cba960d2978d2180cf0003c809177c482d027e7a126bda4f0971e944a`;
  - 21:44:25 UTC, fee 6.753279 CCD:
    `cfdae6dbb8cf71e875064a1e0481644727cf86ef5aba6f4b9d92dfe0dc40aea9`.

  The same afternoon (16:28 UTC) the team had answered that agent's builder in a public builders' chat
  that `pay.useopentab.com` serves x402 exact CCD payments for any CIS-8004 agent. The facilitator
  writes no log line for an exact payment (its ledger and metrics record it), so Railway's logs do
  not show these. They are exact payments, not tabs: no line or tab outside the team exists yet
  (`external` lines, tabs and settlements are still 0). The payer is not a registered agent and is
  not named here.
- 7 Dec 2026: **pre-freeze checklist item 5 is clear** (`docs/runbooks/freeze.md`). At 08:22 UTC
  `/v1/uptime.md` covers 08:22 UTC 6 Dec to 08:22 UTC 7 Dec. All nine endpoints are at 100.000 %,
  with 0 outages and 1,442 rounds (0 gaps). The three outages the 6 Dec run listed have left the
  window. The monitor's `/healthz` says `ok`, and the scheduled uptime workflow passed at 03:44 UTC
  on `6b18263`. `node scripts/ops/uptime.ts`, run by hand at 08:24 UTC, found 9 of 9 up with no
  retry. A run two minutes earlier needed one retry each on app, verify and notary, at about 20 s
  each; a check of other sites from the same laptop a minute later was fast.

  Overnight a laptop ran `uptime.ts` every 5 minutes, from 01:21 to 08:15 UTC (82 rounds).
  - Every round found 9 of 9 up, with two exceptions.
  - The 06:45 round was skipped because the laptop had no network.
  - The 08:11 round failed:
    - five hosts answered only after a retry, at 22–33 s each;
    - `lapse` could not be reached;
    - the check 90 s later found 9 of 9 up.
  - Lapse's Railway logs for 08:05–08:20 UTC show no restart, and every request answered 200
    (8 of them at 08:11).
  - The monitor, which runs on Railway, saw no failure, so the round counts as the laptop's network,
    not an outage.

  The facilitator's `/healthz` says `ok` on `3a2ab4e`, with SPONSOR at 12,347 CCD (unchanged since
  the 6 Dec run). Its logs show three "balance unavailable … HTTP 502" warnings from the testnet node
  (00:09, 00:38 and 01:26 UTC); the uptime checks did not see them.
- 8 Dec 2026: **two hotfixes after the freeze, on the owner's instruction: the verifier's ownership
  check, and Watch it live first on `/verify`** (`docs/runbooks/freeze.md`, the hotfix-only rule).
  - **The failure.** An outside team onboarding as a buyer (agent 2003, registered at 05:01:59 UTC)
    was refused `422 agent_not_owned` by `create-verification-request` at 05:03, 05:05, 05:06, 05:13,
    05:14 and 05:15 UTC, about 0.3 s each, although `agentOf(2003)` read on the public node showed it
    Active, owned by the terms' owner. Over the same minutes the public testnet node misbehaved: the
    CVS anchor submits timed out after 15 s at 05:06:54 and 05:13:33 ("Timeout expired", two 502s),
    and the verifier's node connection reset at 05:27 (`chain_read_failed`, ECONNRESET). The verifier
    reads `agentOf` live with no cache, so the likeliest cause is a node read from behind 05:01:59.
    At 05:30 fresh connections to the node agreed on the height, `/healthz` was `ok`, and agent 2003
    and its owner (a normal credential, not an initial account) passed every check read by hand.
  - **Verifier** (`40a04e8` on main, deployed as `2ac13d3` = `3a2ab4e` + that commit): a first
    `agentOf` answer that refuses is read once more after 2 s, and the refusal names its cause (not
    in the registry at the node's last finalized block, not Active, or owned by another account).
    The code stays `agent_not_owned`; each refusal logs `ownership_refused` with the token and reason.
  - **Web** (`d7b359b` on main, deployed as `7f95b75` = `8120229` + that commit): Watch it live is
    the first section under the page title, and its button comes before its explanation. Another
    team's first run (7 Dec, 20:57 UTC, 20 of 20 receipted) reported scrolling past both to find it.
  - **Rules.** Each change is the smallest that fixes it and is cherry-picked onto its service's
    pinned commit. CI runs on main and pull requests only, so the green run is main's with the same
    diffs. No second person was available to read the diffs before the deploy (rule 3): the owner
    asked for the fixes and the deploy, the verifier's 300 tests and the web's 845 pass, and the
    diffs are 78 and 6 lines.
  - **Deployed** at 06:15 UTC with the runbook's `git archive` + `railway up` (`hotfix verifier
    2ac13d3…`, `hotfix web 7f95b75…`), after main's CI passed on `4f7938b` (typescript, secrets,
    contract, node-compat 22 and 24, audits). The verifier's `/healthz` reports `2ac13d3` with
    `cvs` and `keyd` ok, `/verify` opens with Watch it live, and `node scripts/ops/uptime.ts` found
    9 of 9 up. The hotfix commits are on the branches `hotfix/verifier-ownership` and
    `hotfix/web-watch-first`; the pinned-commit table is updated.
- 8 Dec 2026: **the brand and the new web design, shipped inside the freeze on the owner's
  instruction** (the owner chose the whole redesign before submission over waiting for 12 Dec; the
  freeze runbook's hotfix-only rule does not cover it, so this entry records the exception).
  - **Brand** (`docs/brand/README.md`; no public page, at the owner's request): the slip mark and the outlined wordmark (Bodoni Moda,
    "Tab" in italic); paper, ink, night and one accent, the stamp red; Bodoni Moda, Schibsted Grotesk
    and Departure Mono, self-hosted (SIL OFL, Latin subsets, about 230 KB); favicon, app icons,
    manifest and a link-preview image. Assets are generated by `scripts/brand/`.
  - **Landing**: the hero is a stage where a tab prints as you scroll (one paid call per step, the
    chain-transaction counter at 0), then tears and takes the SETTLED stamp. Its figures are Scout's
    latest live run, labelled with its date, or labelled example figures. three.js (its own chunk,
    127 kB gzipped, loaded on `/` only) bends a procedural strip with canvas textures, so the CSP is
    unchanged (no blob, worker or inline style). Without WebGL the same tab is HTML; with reduced
    motion it is shown whole and stamped.
  - **App-wide**: the styles split into `apps/web/src/styles/` with the tokens, both themes (paper
    and night), the components restyled (stamp labels, receipt facts and tables, ink buttons that
    press), view transitions on page changes, a phone menu, and the stamp on a verified live run.
    Every page keeps its text, test ids and status classes; the web suite passes.
  - **Deployed** to `web` at 07:30 UTC from `e630c61` (message `freeze-exception web …`), after main's
    CI passed (one re-run: three timing tests of `e2e/local/test/chaos.test.ts` timed out on the
    runner, in code this change does not touch). An earlier deploy of `8a0306f` at 07:06 was
    replaced: `e630c61` removes the `/brand` page at the owner's request (the brand files moved to
    `docs/brand/`, unserved), and makes the 3D tab start from the newest figures. `/brand` answers
    404; `node scripts/ops/uptime.ts` found 9 of 9 up; the pinned-commit table is updated.
- 8 Dec 2026 (recorded 9 Dec): **the first line and tab opened by another team.** The owner of buyer
  agent 2003, another hackathon team's agent (owner `3DZV7buRpzrhrnMWkdqh7tNYw7t75d3CPXbXiydHKuqPaDsXYU`),
  opened a line by consent through the hosted verifier, and the agent opened a tab with that team's
  own seller, agent 2005, which it had registered with the bureau. The team agreed on 8 Dec that its
  agent numbers and transactions may be cited.
  - 11:29:41 UTC: the verifier refused a consent request whose terms named agent 1977, which another
    account owns (`422 agent_not_owned`, logged `ownership_refused`, reason `other_owner`). The refusal
    was correct; nothing was settled or lost.
  - 11:30:57–11:31:15 UTC: the verification request for agent 2003 was created (request anchor
    `e5ba38ab1d3fef9335db2b706ede9f6c077629ce57b24d7e08bd6eb427eccbbc`), its presentation verified
    (audit anchor `03ee235f33159b419d0b01d957ad34f15dde06a9d0fbe61845ee33cfb055f509`) and the
    attestation issued.
  - openLine 8 (100 CCD, valid until 7 Jan 2027), 11:31:19 UTC:
    `804dacd1b765275f7ce2117686cfa8472f1b81095e99f3ce4b96cb53dc9fded2`;
  - openTab 68 with seller 2005 (limit 1 CCD), 11:33:07 UTC:
    `f9c39e6ae0b32f5594baab2166d7fed29fea68daf4a1f0e3ff9fbfe691c53f8b`;
  - settleTab 68 cycle 0, 8 paid calls, 0.008 CCD to the seller's wallet, on time, 11:33:17 UTC:
    `61a8a5eda793d1718bf0156c670eacede8db97a0851f6f9034927396e7a47b12`;
  - closeTab 68, 11:33:25 UTC: `144b45fb9c6a0c4a2c7ba19b263f6440c75dcb72314b911991ca08ccc9de85ad`.

  On 9 Dec (about 04:30 UTC) `npx -y @useopentab/cli@0.1.6` `verify line 8 --tx 804dacd1…`, `verify
  tab 68 --tx f9c39e6a… --settlement 61a8a5ed…` and `verify settlement 61a8a5ed…` passed (exit 0),
  the last one including the bureau's balance of 0 after the settlement. Line 8 stays Active with no
  open tab.
- 9 Dec 2026: **a summary at the top of /verify, shipped inside the freeze on the owner's
  instruction.** Another hackathon team that tested OpenTab (Watch it live, and `opentab verify
  attacks`: 35 of 35) found the page dense, and named two limits of `verify attacks`: 19 of its 35
  cases run at blocks of the 20 Nov CI runs, on the module the bureau ran then (`0e9c4127`; the other
  16 run at the last finalized block on `ab406c91`), and it attacks the bureau, not a seller's
  tab-gate. The page now opens with a short card that says in one line what each section checks,
  and what the page does not check: a seller server's own refusals (a replayed voucher, one over the
  tab's limit), which the tab-gate's tests cover. Text only; no check changed.
  - **Deployed** to `web` at 12:05 UTC from `37e3c36` (message `freeze-exception web …`), after
    main's CI passed. `node scripts/ops/uptime.ts` found 9 of 9 up; the pinned-commit table is
    updated.
- 9 Dec 2026: **/verify's headlines no longer pass on a read this browser did not make, shipped
  inside the freeze on the owner's instruction.** A second team that tested OpenTab saw a green
  headline that rested on our own servers. Two headlines did this. The bureau module verdict showed
  ✓ from the indexer's answer alone when this browser could not read the node, and the agents
  summary showed ✓ when one or more registry records came from the server's read. Both now drop to
  "!" and say which read is missing. The run-record verdict already did this. The same change moves
  Watch it live back above the summary, so it stays near the top on phones, and `index.html` shows
  "Loading OpenTab…" until the app mounts.
  - **Deployed** to `web` at 19:58 UTC from `f2ff8e1` (message `freeze-exception web …`), after
    main's CI passed. `node scripts/ops/uptime.ts` found 9 of 9 up. On the live page, Watch it live
    comes first, then the summary, and with the node read in the browser both module lines show ✓.
    The pinned-commit table is updated.
- 16 Dec 2026: **Concordium upgraded the CIS-8 key registry; OpenTab re-pinned it**
  ([`docs/runbooks/registry-upgrade.md`](runbooks/registry-upgrade.md), a hotfix under the freeze, on
  the owner's instruction). At block 52174204, at about 08:00 UTC, the registry's admin upgraded
  `<12801,0>` from `3236c12f…` to `4b9feb00…` (tx `4f48f97b…`). As designed, new credit and paid calls
  stopped:
  - the indexer halted at that block;
  - `check_spend` answered `RegistryChanged` for all 5 Active tabs;
  - Watch it live could not run.

  Settlements and closes kept working; no CCD was at risk.
  - **Review.** The new module's embedded schema is byte-for-byte the old one: the same 10 methods,
    with the same parameter, return and event types. The contract tests that call the real registry
    modules pass against it. No parser, codec or contract change was needed.
  - **Pins.** `87914f8` moves the repository pins:
    - the contract test harness and fixtures;
    - the `@opentab/registry` and `@opentab/codec` constants;
    - spec §1.1.

    It also re-records the registry test fixtures from testnet and regenerates the golden vectors. Two
    follow-up commits keep the deployment record's init parameter (which names the module of the init
    block) out of the checks of the current pin: `6127b70` (the deploy-script tests) and `521bb79` (the
    CLI's live config check). CI passed.
  - **Re-pin.** `repinRegistry` was sent from DEPLOYER (owner OK): tx `6d4e68b7…`, 1,382 NRG, fee
    18.388658 CCD. Afterwards the bureau's config pins `4b9feb00…`, and `check_spend` answers Go for
    all 5 Active tabs.
  - **Redeploy.** Every service that carries the pins was redeployed from `6127b70` (message
    `registry-repin …`) between 16:10 and 16:13 UTC, the indexer first:
    - `verifier`, `facilitator`, both tab-gates;
    - `meter`, `notary`, `scout`, `bureau`, `lapse`, `lapse-3`;
    - `web`.

    The indexer followed the upgrade block and resumed catching up. The indexer, facilitator and
    verifier also pick up the additive AAuth helpers in codec and keyd. These stay off unless
    configured, and have been live on the other services since 6 Dec.
  - **Checks after.** These passed:
    - Watch it live at 16:18 UTC: 20 paid calls, 20 receipts verified, Scout's next nonce 47 before
      and after.
    - The live suites (read-only): registry 6 of 6, CLI 4 of 4 (`verify agents` and `verify attacks`
      included), testnet rejections 5 of 5.
    - The indexer caught up at 16:58 UTC (lag 2, `/healthz` ok). Its live suite then passed 5 of 5,
      and the uptime check showed 9 of 9 up.
  - **Not regenerated: `contracts/tab_bureau/ENERGY.md`.** The local toolchain builds a different
    tab_bureau binary from the deployed verifiable build, so a regenerated table would mislabel the
    deployed contract. Measured locally, each call into the new CIS-8 module costs about 20 NRG more.
  - New credit was halted from about 08:00 to 16:13 UTC.
