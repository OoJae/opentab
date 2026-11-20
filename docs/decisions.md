# Decisions and spike log

Each spike must end in a testnet transaction hash, or its feature moves to the documented fallback.

| Spike | What it proves | Result | Tx / evidence | Fallback if it fails |
|---|---|---|---|---|
| S1 | Raw ed25519 signature over the 162-byte `setAgentWallet` message | proven 19 Nov 2026 | register `827be21c…dd2b9` (token 1307), setAgentWallet `682dee3f…d75729` ([`docs/deployments/testnet-spikes.json`](deployments/testnet-spikes.json)) | none needed (proven by others on testnet) |
| S2 | CIS-8 `registerExternalKey` under `ccdtab:session-v1` with a `solana-ed25519` proof | proven 19 Nov 2026 | `9916e07d…48fe33`, `ownerOfKey` Active for CI_OWNER ([`docs/deployments/testnet-spikes.json`](deployments/testnet-spikes.json)) | a different namespace convention |
| S3 | Toy contract: cross-contract `agentOf`/`ownerOfKey`, `contract_module_reference`, `ctx.policies()` in a sponsored tx, payable pass-through with `invoke_transfer` | proven 19 Nov 2026 on `tab_bureau` itself (no toy contract), CI run | sponsored openTab `1df9cdc6…2f899a` (live cross-contract `agentOf` and `ownerOfKey` with the module-ref check); sponsored registerSeller `0ace9c2d…823682` through `/sponsor/build` (`ctx.policies()` in a sponsored tx); sponsored settleTab `7ccc00ad…46a59b` (payable pass-through with `invoke_transfer`, bureau holds 0 after); [`e2e/runs/2026-11-19-golden-path-222502Z.json`](../e2e/runs/2026-11-19-golden-path-222502Z.json) | witnessed exact-transfer settlement (not needed) |
| S4 | V1 proof from Browser Wallet through self-hosted verifier 0.3.1 with a `contextString` (VRA + VAA) | pending | | pre-recorded labelled fallback for the video only |
| S4b | `RevealAttribute` (idDocNo + idDocIssuer; businessNumber + registrationAuth with IdP 4) | pending | | T0 standing only |
| S5 | x402 exact CCD payment through the self-hosted facilitator 2.31.0 with ccd-signer adapters | proven 19 Nov 2026 with key-file signers (CI run); the ccd-signer adapters are not exercised live | `3d191c87…deadee`: 0.05 CCD from CI_WALLET to seller 2's registry agentWallet (= `payTo`), sponsored by SPONSOR through the local facilitator ([`e2e/runs/2026-11-19-golden-path-222502Z.json`](../e2e/runs/2026-11-19-golden-path-222502Z.json)) | encrypted-file signer process (key-file signers in use) |
| S6 | Browser Wallet `sendSponsoredTransaction` for an `UpdateContract` with a non-zero amount | pending | | agent wallets settle through ccd-signer only |
| S7 | (optional) `id-app-sdk` `create_account` on testnet | pending | | second Browser Wallet account |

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
- Open: hosting is a Railway project `opentab` with Postgres; services are not deployed yet. The
  custom domain is pending.
