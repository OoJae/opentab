# tab_bureau

The on-chain half of ccd-tab/v1: a payment-standing bureau for identity-backed credit lines and
tabs that settle metered x402 agent payments on Concordium testnet. The wire formats and the
contract interface are fixed by [`spec/ccd-tab-v1.md`](../../spec/ccd-tab-v1.md); this crate
implements them byte for byte.

- Rust, `concordium-std` 11.0.0, `#![no_std]`, target `wasm32v1-none`, contract name `tab_bureau`.
- Reads the CIS-8004 agent registry (`agentOf`) and the CIS-8 key registry (`ownerOfKey`) with
  read-only cross-contract calls, after checking both module references against pinned values.
- Holds no CCD between transactions. Every entrypoint rejects attached CCD except `settleTab`,
  which forwards exactly the attached amount to the tab's snapshot seller wallet in the same
  transaction.

## Layout

```
src/
  lib.rs        crate root (#![no_std])
  types.rs      every wire type: §2 message bodies, §3 parameters, state records, events
  messages.rs   domain tags and the exact signing bytes of each §2 message
  errors.rs     reject codes -7300..-7335
  registry.rs   strict parsers for agentOf / ownerOfKey, the displacement check, module refs
  rules.rs      pure rules: credential policies, cap ladder, cycle maths, lane rules
  sig.rs        session signatures: ed25519, or an EVM key's EIP-191 personal_sign (spec §2.0)
  contract.rs   state, init, entrypoints, views
tests/
  common/       harness: live registries, real keys, agents, wallets, CIS-8 bindings
                (common/evm.rs: EVM session keys with ethereum-personal-sign bindings)
  flows.rs      success paths of every entrypoint, ladder, default and cure, close, admin
  evm.rs        EVM buyer session keys: the full flow and every negative (key forms, unbound,
                displaced, revoked, high S, 65-byte, cross-scheme signatures)
  cis8_evm.rs   the live CIS-8 module accepts the codec-built EVM proof and answers the
                compressed key id
  upgrade.rs    upgrade from the live module 1d75944d with migrate None: every view unchanged,
                old flows work, EVM lines work, rollback and forward again
  review_fixes.rs  regression tests that replay each finding of the second review round
  errors.rs     every reject code that can be triggered
  registry_changes.rs  displacement, revoke / transfer / re-key, revoked seller, module refs
  lanes.rs      16-lane edge cases
  energy.rs     energy measurements (regenerates ENERGY.md)
  vectors.rs    golden vectors (regenerates spec/vectors/*.json)
  smoke.rs      the live registries answer in the layouts the parsers expect
  fixtures/     live testnet CIS-8004 and CIS-8 modules (.wasm.v1) and their schemas, and the
                module the live tab_bureau instance runs (tab_bureau-1d75944d.wasm.v1,
                scripts/fetch-bureau-module.ts)
```

## Build

```sh
cargo build --target wasm32v1-none --release -p tab_bureau
# -> target/wasm32v1-none/release/tab_bureau.wasm (raw Wasm, no version prefix)
```

The raw output still carries custom sections (`name`, `producers`, `target_features`), about a
quarter of its size. For deployment, build with `cargo concordium build` (cargo-concordium 5.x,
the release line for `concordium-std` 11), which strips them, prefixes the module version and
can embed the schema (`--schema-embed`). The crate forwards the `build-schema` feature to
`concordium-std`, and every parameter, return value and event derives `SchemaType`. The error
type is deliberately not in the schema: its codes are fixed by the spec (-7300..-7335) rather than
derived from variant order, so schema tooling would decode them wrongly.

## Test

```sh
cargo test -p tab_bureau
```

The integration tests build the contract for `wasm32v1-none` themselves (once per test binary,
through the same `cargo build` command) and load the raw module with
`concordium_smart_contract_testing::module_load_v1_raw`. Set `TAB_BUREAU_WASM=/path/to/file.wasm`
to test a prebuilt module instead.

The harness (`tests/common/mod.rs`):

- deploys the live testnet modules from `tests/fixtures` and checks that their module references
  are `0e5747…d3eb` (CIS-8004) and `3236c1…9afd` (CIS-8);
- initializes them (`init_CIS-8 { admin, genesis_hash }`,
  `init_CIS-8004 { admin, cis8_contract, genesis_hash }`, as their embedded schemas describe) with
  the testnet genesis hash;
- creates accounts with real ed25519 account keys and identity policies;
- registers agents, sets `agentWallet` with real 162-byte `setAgentWallet` proofs signed by the
  wallet account's key, and binds `ccdtab:session-v1` session keys in CIS-8 with
  `solana-ed25519` proofs;
- asserts after every call to the bureau, successful or not, that its balance is 0.

All keys in the tests are TEST-ONLY. They are derived from fixed public labels
(`sha256("opentab test-only seed: <label>")`).

Two reject codes cannot be produced against the live registries, so unit tests cover them:
`RegistryParse` (the strict parsers in `src/registry.rs` reject trailing bytes, unknown tags and
wrong token ids) and `TransferFailed` (CIS-8004 only accepts a wallet whose account signed the
wallet proof, so the payee always exists). The testing library gives each account a single
credential, so the "every credential" policy rule is unit-tested in `src/rules.rs`.

## Golden vectors

`cargo test -p tab_bureau --test vectors` writes `spec/vectors/<Message>.json` for the nine
signed messages of spec §2 (two cases each, from fixed TEST-ONLY seeds) and
`spec/vectors/contract-types.json` for the `init` parameter, every entrypoint parameter, the
view return values and every event. The encodings are described in
[`spec/vectors/README.md`](../../spec/vectors/README.md). The output is deterministic, and the test
fails if two runs would produce different files.

## Energy

See [`ENERGY.md`](ENERGY.md), regenerated by `cargo test -p tab_bureau --test energy`, which also
fails if a figure exceeds its ceiling.

## Interface notes

Entrypoints (receive names `tab_bureau.<name>`): `registerSeller`, `openLine`, `openTab`,
`settleTab` (payable), `reportDefault`, `closeTab`, `closeLine`, `clearFlag`, `resolveDefault`,
`pruneExpired`, `raiseLimit`, `setParams`, `acceptAdmin`, `setAllowLists`, `repinRegistry`,
`upgrade`. Views: `check_spend`, `lineOf`, `tabOf`, `sellerOf`, `standingOf`, `capOf`, `config`.
`init_tab_bureau` takes the `Config` of spec §3.2; spec §3.8 covers every entrypoint, including
`resolveDefault` and `acceptAdmin`.

The rules below are now all in spec draft 0.2 (§3); this summary is kept for readers of the crate:

- **CloseAck timestamp.** `SettleTabParams` carries only the seller's signature, so `settleTab`
  rebuilds the `CloseAckV1` with `close_hash = H(CloseVoucherV1)` and
  `issued_at = close.issued_at`. A seller acknowledges a close by echoing its `issued_at`. An
  invalid or missing ack never blocks the payment; the settlement is then recorded with
  `acked = 0` and earns no ladder step.
- **Report timestamp.** `ReportDefaultParams` carries only the seller's signature, so
  `reportDefault` rebuilds the `ReportV1` with `issued_at` = the end of the reported cycle
  (`opened_at + (cycle + 1) * cycle_ms`). `vouchers_hash` is SHA-256 of the vouchers exactly as
  serialized in the parameter (u16 count, then each voucher body and signature).
- **Agent view layout.** On the pinned CIS-8004 module, `agentOf` returns `Option<AgentView>`,
  and `AgentView` ends with `on_chain_metadata: u32 count ‖ (String ‖ Bytestring)*` after the
  fields that CIS-8004 §AgentView lists. The parser accepts exactly that layout. An unknown token
  (`None`) counts as an inactive agent.
- **Session keys.** Pinned keys must be exact CIS-8 `ExternalKeyId`s with namespace
  `ccdtab:session-v1`, key type `ed25519` and a 32-byte key, or, for a buyer only (spec draft
  0.7), namespace `eip155:<chain id>`, key type `secp256k1-compressed` and a 33-byte key starting
  `02` or `03`. Any other key is `KeyNotBound`. The signature scheme follows the pinned key
  (`src/sig.rs`): an EVM key's signatures are EIP-191 `personal_sign` over the exact message
  bytes, 64 bytes `r‖s` with a low S, in the same parameter slots.
  `openTab` runs the displacement check on both pinned keys (the line's buyer key for the line
  owner, the seller's key for the registered seller owner), so a revoked or displaced key opens
  no new tab (`KeyNotBound`).
- **Tab terms.** `openTab` also requires `1 min <= cycle_ms <= 366 days`, `grace_ms <= cycle_ms`
  (`CycleOutOfRange`) and a limit above zero; `openLine` requires a line limit above zero
  (`OverLimit`). A line holds at most 32 open tabs (`OverLimit`). `per_seller_max` bounds the
  sum of the limits of all open tabs with one seller (the same seller owner or seller token) on
  the line, in `openTab` and in `raiseLimit`. A seller agent whose wallet is the line owner or the
  buyer agent wallet is refused (`SameOwner`), and so is one that changed hands since it
  registered (`NotAgentOwner`; the new owner registers it again).
- **Seller side of a tab.** Each tab snapshots the seller owner, wallet and session key at
  `openTab`. Only that owner or wallet acts directly for the seller (`closeTab`,
  `reportDefault`). `CloseAckV1`, `ReportV1` and `LimitV1` signatures are checked against the
  seller's current pinned key while the seller record still belongs to the tab's seller owner
  (so a seller can rotate keys), and against the snapshot key once the agent has changed hands.
  `raiseLimit` then refuses (`UnknownSeller`).
- **Settlement cycles and OnTime.** A close names the current cycle or the one before it, and no
  cycle before the last settlement's (`CycleOutOfRange`). OnTime is decided from block time,
  not from the named cycle: a settlement is OnTime in cycle 0, inside the grace period that
  follows each cycle boundary, or later in a cycle that already had an OnTime settlement. The
  first settlement after a missed grace period is Late, and so is the rest of that cycle. The
  contract cannot see when usage happened, so a first settlement after an idle cycle is also
  recorded Late. `on_time_cycles` counts each (tab, block-time cycle) once, from its first
  settlement, when that one is OnTime and carries a valid CloseAck.
- **Ladder.** A step (`k += 1`, `CapStepped`) needs an OnTime settlement with a valid CloseAck,
  of at least `min_step` and at most the tab limit, while neither the standing key nor its linked
  key has an open default or flag,
  from a seller owner that is not the line owner, is not paid into the line owner's or buyer
  agent's account, and has not yet stepped this standing key on any of its lines. The seller
  owners that stepped a key are kept per standing key and cleared when a default resets `k`.
  `Line.stepped_by` keeps up to 8 of them per line for display.
- **Debt and cure.** For `reportDefault`, the proven total is the sum over all lanes of the
  larger of the recorded `charged_cumulative` and the voucher's `acked_cumulative`, so a lane
  without a voucher counts at its settled value. It is capped at `settled_total + limit` (an
  honest tab-gate never lets the outstanding amount pass the limit), and vouchers must be issued
  between the tab's `opened_at` and the end of the reported cycle. A report must prove more than
  is settled and more than earlier reports proved (`NoDebt`). A Defaulted tab still takes
  reports: later evidence (for example a later cycle) raises `reported_total` and renews the
  flag without counting another default. A Defaulted tab returns to Active once
  `settled_total` reaches `reported_total`; smaller settlements are forwarded but do not cure
  it. A cure sets `cured_at`.
- **Closing.** The seller owner or seller wallet can close an Active tab at once, which gives
  up any further claim on it. The buyer owner or buyer wallet closes in two steps, so that a
  close cannot shed a debt the seller can still prove. The first `closeTab` sets
  `close_requested_at`. From then on the tab takes no new credit (`check_spend` answers
  `NoGo(TabNotActive)`), but it can still be settled and reported, and its limit stays reserved.
  Credit stops at the earlier of `close_requested_at` and the line's `valid_until`. tab-gate may
  serve calls for one more minute (its `check_spend` cache), and a later cure restarts the
  count, so the last reportable cycle is the one containing the later of `stop + 1 min` and
  `cured_at`. A later `closeTab` completes the close once that cycle's report has been open for
  one cycle (and at least one settle window). A call before then is `TooEarly`. A Defaulted tab
  cannot be closed until it is cured or resolved. `closeLine` (owner only) marks the line
  Closed, closes the tabs whose close is already due, records a close request on every other
  tab, and releases the rest of the line's cap. The limits of the remaining tabs stay reserved
  until those tabs close.
- **Timing snapshots.** Each tab keeps the `settle_window_ms` it was opened with; `setParams`
  changes the window for new tabs only. `init` and `setParams` require `settle_window_ms` in 1
  minute to 7 days and `flag_ttl_ms` in 1 minute to 366 days (`CycleOutOfRange`).
- **Admin.** `setParams` with an `admin` other than the current one only proposes it; the
  proposed account completes the transfer with `acceptAdmin` (no parameter, `ParamsChanged`
  with `what = 5`). Naming the current admin withdraws a proposal. `clearFlag` expires the flag
  at once (`flag_until = now`). `resolveDefault(tab_id, evidence_hash)` returns a reviewed
  Defaulted tab to Active without payment, lowers `open_defaults`, keeps `reported_total` (the
  same evidence cannot be reported again), restarts the buyer-side close window, and logs
  `DefaultCured` and `FlagCleared`.
- **Pruning.** `pruneExpired` acts on standing records with nothing open and an expired flag.
  A record that holds ladder steps or on-time cycles keeps them; only its default fields
  (`flag_until`, `defaults_total`) are zeroed. Other such records are deleted.
- **Cross-tier standing.** A T1/T2 line is keyed to its subject key and also linked to its
  owner's account key. A default on it is recorded on both keys; a cure or `resolveDefault`
  releases both; `openLine`, `openTab`, `raiseLimit`, `check_spend` and the ladder check both. So a
  T0 defaulter cannot escape by opening a T1 line, and a T1 default also blocks the owner's T0
  lines. T0 lines have no linked key. Tests: `tests/cross_tier.rs`.
- **No PastDue in `check_spend`.** Reason 10 is reserved and never returned. Whether a finished
  cycle still has unsettled receipts depends on when each call was served, which only the
  seller's receipts show; a time-only rule froze every tab that sat idle for a cycle (its next
  call looked overdue, and `settleTab` cannot clear a zero amount due). tab-gate applies PastDue
  from its receipts (spec §4).
