# tab_bureau_props

Test-only crate for [`tab_bureau`](../tab_bureau). It holds tests that do not belong in the contract crate, because
every file of `contracts/tab_bureau` is part of the verifiable build's source archive
([`docs/deployments/verifiable-build.json`](../../docs/deployments/verifiable-build.json)). Any change there would
break the reproduction of the module that `<13064,0>` runs.

- `tests/props.rs`: properties over seeded random call sequences (below). Its oracle computes the
  rules (cycle ends, caps, proven totals) on its own, not through `tab_bureau::rules`;
  `oracle_agrees_with_the_contract_rules` checks the two agree.
- `tests/branches.rs`: pinned branches the other suites leave open (every refusal of `raiseLimit`
  before its signature check), and today's behaviour at the edges the spec documents: a voucher
  dated exactly end(c) counts as evidence for cycle c, evidence above `reported_total` after
  `resolveDefault` is a new default, `resolveDefault` restores neither the ladder nor
  `defaults_total`, and a seller key revoked in CIS-8 still signs `raiseLimit` and `ReportV1`.
- `tests/upgrade_state.rs`: an upgrade against filled state, before it is sent on chain (the check
  `docs/runbooks/bureau-upgrade.md` requires). `TAB_BUREAU_UPGRADE_FROM` names the module the
  instance runs and `TAB_BUREAU_UPGRADE_TO` the candidate (each a `.wasm.v1` or raw `.wasm`; by
  default this source's build, so the module upgrades to itself). Its step 4 is the only check of
  `steppers`, `used_terms` and `used_agreements` before an upgrade.
- `tests/transfer_failed.rs`: reject code -7331 `TransferFailed`.
- `src/lib.rs`: the deterministic generator the tests draw from (SplitMix64). There is no random-testing crate, so every
  case can be replayed from its seed.

The test files compile the contract crate's harness, `contracts/tab_bureau/tests/common/mod.rs`, as is (`#[path]`).
That harness deploys the live testnet CIS-8004 and CIS-8 modules from its fixtures, and `tests/fixtures` here is a
symlink to them. All keys are TEST-ONLY, derived from public labels.

## Its own workspace

The crate has a `[workspace]` table of its own and its own `Cargo.lock`. It is not a member of the root workspace.
`contracts/tab_bureau/Cargo.lock` is a symlink to the root `Cargo.lock`, and the archive holds that file's contents.
Adding a root member would add it to the root lock file and change the archive. The lock file here pins the same
versions as the root one and adds no crate, so `cargo test --offline` works with the root workspace's crate cache.

## Run

```sh
cd contracts/tab_bureau_props
cargo test --locked                 # lib, props (8 shards), branches, upgrade_state and transfer_failed
PROPS_CASES=16 cargo test --test props
PROPS_SEED=0x2 PROPS_CASE=37 PROPS_VERBOSE=1 cargo test --test props props_5 -- --nocapture
```

| Variable | Default | Meaning |
|---|---|---|
| `PROPS_CASES` | 96 | cases in all; case `i` runs in shard `props_<i % 8>` |
| `PROPS_STEPS` | 100 | random calls per case |
| `PROPS_SEED` | `0x07abb0e520261120` | base seed; case `i` uses `Rng::case_seed(seed, i)` |
| `PROPS_CASE` | none | run only this case |
| `PROPS_VERBOSE` | unset | print every call of every case |
| `TAB_BUREAU_WASM` | the overflow-checked build | test another `tab_bureau.wasm` |

A failing case prints its index, the base seed and its last 40 calls.

The props test builds `tab_bureau.wasm` once with `overflow-checks = true`
(`cargo build --target wasm32v1-none --release -p tab_bureau --config profile.release.overflow-checks=true`, into
`target/overflow-checks` at the repository root). An unchecked arithmetic overflow then traps instead of wrapping, and
the test reports the trap. The source is the same as the deployed module's; only that build flag differs.
`transfer_failed` uses the harness's regular release build.

The dependencies that do the work (the testing library's Wasm interpreter, ed25519, SHA-256, serialization) are
compiled with `opt-level = 2` (see `Cargo.toml`). That made one 70-call case about five times faster (LOCAL: 2.4 s
to 0.44 s). The 8 shards run in parallel. LOCAL, on a 10-core developer machine, the default 96 cases × 100 calls
took 47 s of wall time and 362 s of CPU. With 160 cases it took 79 s, or 127–142 s while other work kept the load
average near 100.

## What the property tests do

Each case starts a fresh test chain with a bureau whose configuration is random (tier bases, ladder steps, `min_step`,
`max_lanes`, settle window, flag TTL). It sets up three buyer agents of two owners, three seller agents (one owned by a
buyer owner, so some of its tabs are self-dealing), a stranger and the admin. Then it runs random `registerSeller`,
`openLine` (tiers 0–2, two shared subject keys), `openTab`, buyer vouchers signed off chain, `settleTab`,
`reportDefault`, `closeTab`, `closeLine`, `raiseLimit`, the admin's `resolveDefault` and `clearFlag`, and block-time
advances. Amounts (0, 1, typical values, values next to `u64::MAX / 2` and `u64::MAX`), lanes, cycles, grace periods,
expiries and senders are random. Some calls are malformed on purpose (regressed or repeated lanes, wrong totals or
amounts, wrong cycles, wrong signers, wrong domain, forged or foreign vouchers), replayed or unauthorized. A third of the
tabs belong to a buyer that rarely settles, so defaults, flags and cures happen.

Some paths are rare under uniform choices, so the generator is biased toward them. The bias is drawn from the same
seeded stream, so every case still replays from its seed:

- **resolveDefault.** While a tab is Defaulted, the admin acts five times as often and mostly resolves a default,
  usually one of a buyer that rarely settles (other defaults are still cured by settlements). In the default
  run (96 cases), `resolveDefault` succeeded twice before this bias and 24 times with it. Cures by settlement fell from
  35 to 18, because the admin now resolves some defaults first.
- **raiseLimit at the per-seller cap.** `openTab` sometimes opens a second tab with a seller that already has an open
  tab on the line: half of the time with at most half of what the seller's tabs leave of `per_seller_max` (a raise
  can then still pass), otherwise with most of it (raising the seller's other tab then meets the per-seller sum
  before its own bounds). While such a line exists, `raiseLimit` is chosen four times as often, and half of the raises
  aim at the cap: exactly at what the seller's other tabs leave, one microCCD past it, or as high as the tab's own
  bounds allow (seller policy, `per_seller_max`, line headroom). Most of them target a tab whose own bounds reach past
  what the other tabs leave, so only the sum over the seller's tabs can refuse the raise. In the default run, 60 raises
  at the cap are accepted and 57 are refused for that reason alone. Before the bias no raise aimed at the cap, and 28
  raises succeeded in all.

After every call, successful or not, the test checks:

- **No value held.** The instance balance is 0, and a settlement forwards exactly the attached amount to the tab's
  snapshot seller wallet.
- **Clean rejections.** A failed call is a bureau rejection (-7300..=-7335), never a trap or running out of energy.
  `Overflow` (-7334) occurs only when the stated lanes or the proven lanes really sum past `u64::MAX`.
- **Settled never exceeds acknowledged.** Each lane's settled cumulative is at most what the buyer's session key
  signed for that lane in a close voucher. `settled_total` is the sum of the lanes and equals the CCD forwarded for the
  tab. `reported_total` is at most what the buyer's key signed (closes and vouchers) and at most
  `settled_total + limit`. A Defaulted tab has `settled_total < reported_total`.
- **Counters only go up.** Line and tab ids count up by one. These never decrease: tab limits, settled and reported
  totals, each lane's seq and cumulative, `last_settled_cycle`, `last_settled_at`, `cured_at`, `defaults_total`,
  `on_time_cycles`, `stepped_by`, and a seller's `tabs_today` within one day. Fields fixed at `openLine` and `openTab`
  never change. A Closed line or tab stays Closed.
- **Line limits hold.** A line's `open_tabs` are exactly its tabs that are not Closed, at most 32. The sum of their
  limits equals `open_total` and never exceeds `line_limit`. Per seller token and per seller owner, the sum never exceeds
  `per_seller_max`.
- **Standing is consistent.** `open_defaults` of a standing key equals the number of Defaulted tabs that the key
  answers for (as the line's key or as its linked owner key). `open_limits` equals the line limits the key reserves.
  After a default report, both keys have `k = 0` and are flagged for at least `flag_ttl_ms`.
- **check_spend.** It never answers Go for a tab whose standing key or linked key is flagged. A Defaulted tab gets
  `NoGo(TabNotActive)`. Go only for an Active tab without a close request, on an Active, unexpired line, within its
  limit.
- **Oracles.** An honest settlement (lanes from the buyer's own usage, exact amount, current cycle, tab not Closed) is
  accepted. It cures exactly when it covers the reported total. A valid default report is accepted when it proves new
  debt and is refused with `NoDebt` otherwise. A replayed settlement, tab agreement, set of line terms or `LimitV1` is
  never accepted. A limit raise aimed at the per-seller cap (above) is accepted exactly when it is within every bound
  and is otherwise refused with `OverLimit`. `resolveDefault` succeeds exactly when the admin sends it for a Defaulted
  tab (`Unauthorized` for anyone else, `TabNotActive` for any other tab).

Each shard also checks that its cases reached every interesting state: a successful registerSeller, openLine,
openTab, settleTab, reportDefault and closeTab, a check_spend Go, and a flagged tab. With the default seed (the CI run),
each shard must also reach a cure, a successful resolveDefault, a raise accepted at the per-seller cap and one refused
by the per-seller sum alone. Other seeds count these four without requiring them, because they come only a few times
per shard (cures more rarely since the resolveDefault bias): with `PROPS_SEED=0x2`, shard 3 had no cure and shard 5 no
raise refused by the per-seller sum. Before this change a cure was required in every shard of every seed.

LOCAL check that the properties catch bugs: seven mutants of the contract, each built from a copy of the source outside
the repository, were run with `PROPS_CASES=48`. All seven failed: `check_spend` ignoring the flag, no per-seller cap,
headroom ignoring open tabs, a cure that keeps the default, an unchecked lane sum, an uncapped default report, and a
settlement that keeps 1 µCCD.

LOCAL, 20 Nov 2026, two more mutants, each built with `overflow-checks = true` from a copy of `contracts/tab_bureau`
outside the repository and run with 96 cases through `TAB_BUREAU_WASM`, with the test binaries of the suite before
and after the bias. Shards that failed, out of 8:

| Mutant | Default seed | `PROPS_SEED=0x1` | `PROPS_SEED=0x2` |
|---|---|---|---|
| `raiseLimit` without the per-seller sum check | 1 before, 8 after (7 by the raise oracle, 1 by the per-seller property) | 0 before, 8 after | 1 before, 7 after |
| `resolveDefault` that keeps the default record (no `release_default`) | 2 before, 8 after (the `open_defaults` property) | 1 before, 8 after | 6 before, 8 after |

Every failure counted here is a property or oracle failure. The one shard of seed 0x2 that passed the `raiseLimit`
mutant is the shard without a raise refused by the per-seller sum (above).

The default run (96 cases × 100 calls, 8 shards in parallel) on the 10-core developer machine while other work ran:
50 s before the bias (load average 8–18) and 50 s after it (load average 11–15). Other runs of either, with the three
seeds above, took 47–56 s.

## TransferFailed (-7331)

`settleTab` maps a failed `invoke_transfer` to `TransferFailed`. On chain the transfer cannot fail. CIS-8004 only
accepts a wallet whose account signed the wallet proof, accounts are never deleted, and the bureau forwards exactly
the amount it was just given. The testing library fails an account transfer only when the account does not exist. So
`tests/transfer_failed.rs` removes the seller wallet's account from the test chain (TEST-ONLY state) between `openTab`
and `settleTab`. A fully valid settlement is then rejected with -7331 and rolled back: the tab and the standing record
are unchanged, and the payer paid only the fee. A cure that cannot be paid out leaves the tab Defaulted. Once the
account exists again, the same parameter settles. The test also checks that both `TransferError` variants map to
-7331.
