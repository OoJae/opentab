# Runbook: a `tab_bureau` upgrade

`tab_bureau` `<13064,0>` on testnet runs module `ab406c91…`, the verifiable build recorded in
[`docs/deployments/verifiable-build.json`](../deployments/verifiable-build.json). A contract fix
reaches the live instance through the admin entrypoint `upgrade`, sent from DEPLOYER by
[`scripts/testnet/upgrade-bureau.ts`](../../scripts/testnet/upgrade-bureau.ts). The address, the
state and every line, tab and standing record stay; only the code changes. This runbook is the
order of work around that one call.

Who: the lead. Step 6 needs DEPLOYER's key, which is only on the owner's machine
(`~/opentab-keys`). Every other step reads no key. During the deploy freeze
([`freeze.md`](freeze.md)) an upgrade is allowed only as a hotfix, when nothing else fixes a failure
that the freeze's hotfix rule names, and every hotfix rule applies to it.

Written 29 Nov 2026. The upgrade of 6 Dec 2026 to `ab406c91…` (EVM buyer keys) followed it, with
`--build-record` naming that build's record (now `verifiable-build.json`; the previous build's is
`verifiable-build-v1.json`); see the decisions log. The 20 Nov and 26 Nov upgrades
(`docs/deployments/testnet.json`, `upgrades`) were made with earlier versions of the script.

## The one rule: the new module must read the state as it is stored

`upgrade` sends `migrate: None`: the new module starts on the bytes the old one wrote. The stored
records (`State`, `Config` and every type in `src/types.rs` that a map holds) carry no version
tag, and `upgrade` itself reads the state root before it checks the admin. So a module that cannot
parse the state rejects every call, `upgrade` included, and there is no way back: the instance is
lost. Therefore:

- keep `State`, `Config` and every stored type byte-identical. A fix that changes one of them needs
  a migration design first (a versioned layout and a `migrate` entrypoint), which this runbook
  does not cover;
- run the state test (step 4) and the migrate probes (steps 5 and 6) for every upgrade, even when
  the source diff looks harmless.

## Steps

### 1. Hold everything else

No other admin call on `tab_bureau` (`setParams`, `setAllowLists`, `repinRegistry`) until this
runbook is done. Post a short status note for the owners and sellers you are in touch with.

### 2. The change and its tests

```sh
cargo test -p tab_bureau
cd contracts/tab_bureau_props && cargo test --locked
pnpm --dir packages/codec test
```

`cargo test -p tab_bureau --test vectors` fails when `spec/vectors` no longer matches the
contract. Regenerate with `UPDATE_VECTORS=1` only when the byte change is intended, and review the
diff of `spec/vectors/*.json`, `rules.json` included. A change to contract behaviour also changes
`spec/ccd-tab-v1.md` (and its §7) in the same commit.

### 3. The verifiable build

Build from a clean, committed tree: the source archive holds every file of `contracts/tab_bureau`
that git does not ignore (`README.md`, `ENERGY.md` and `tests/` included), so an uncommitted edit
there changes the archive hash and the module.

1. Run the build command of `verifiable-build.json` (`reproduce`). It writes the module and
   `tab_bureau.wasm.v1.tar`.
2. Add the source link: `cargo concordium edit-build-info --module <module> --source-link <URL of
   the archive as a release asset>`. This changes the module bytes, so it comes before every
   later step.
3. Run `cargo concordium verify-build --module <module> --source <archive>`. It must print
   `Source and module match.` and exit 0.
4. Update `verifiable-build.json`: `module` (`path`, `moduleRef` = SHA-256 of the `.wasm.v1` file,
   `bytes`), `sourceArchive` (`path`, `sha256`) and the verify-build run under `verifyBuild` (the
   exact `command`, `exitCode: 0`, `ranAt`). Keep the previous module's entry in the history
   fields. The script refuses a module unless:
   - the record's `module.moduleRef` is the file's SHA-256 and its build info names the recorded
     image and archive hash;
   - the archive on disk (`sourceArchive.path`, or `--source`) hashes to `sourceArchive.sha256`;
   - `verifyBuild` holds a run with exit code 0 whose `--module` is the record's path for this
     module and whose `--source` is `sourceArchive.path`.

### 4. The state test against the on-chain module

Save the module the instance runs now, then upgrade a filled test instance from it to the new
module:

```sh
pnpm exec tsx scripts/testnet/upgrade-bureau.ts --save-onchain-module /tmp/bureau-onchain.wasm.v1
cd contracts/tab_bureau_props
TAB_BUREAU_UPGRADE_FROM=/tmp/bureau-onchain.wasm.v1 \
TAB_BUREAU_UPGRADE_TO=../tab_bureau/target/verifiable/<new module>.wasm.v1 \
  cargo test --locked --test upgrade_state -- --nocapture
```

The first command is the dry run of step 5 as well (no key). The test
([`tests/upgrade_state.rs`](../../contracts/tab_bureau_props/tests/upgrade_state.rs)) fills an
instance of the old module with every kind of record, runs one migrate probe per view, upgrades,
and requires every view to return the same bytes afterwards. Then it uses the stored data that no
view returns: an old `openLine`, `openTab` and `raiseLimit` message must still be refused as a
`Replay` (`used_terms`, `used_agreements`), and a seller owner that already stepped a standing key
must not step it again while a new one does (`steppers`). This is the only check of those three
maps before the upgrade. It prints the two module refs; check that they are the on-chain module and
the new one.

### 5. Dry run (no key)

```sh
pnpm exec tsx scripts/testnet/upgrade-bureau.ts
```

It checks the testnet genesis, the instance and its recorded module, `config` against the recorded
init bytes, and the build evidence of step 3, and it reads every view. Once the new module is on
chain, it also dry-runs `upgrade` and one migrate probe per view: an `upgrade` whose migrate call is
that view, so the new module reads every live line, tab, seller and standing key. A module that
cannot read them fails its probes (the bureau answers -7333 `NotFound`). Before the module is
deployed, the probes run in step 6, after the deployment and before the upgrade is sent.

### 6. The upgrade

```sh
pnpm exec tsx scripts/testnet/upgrade-bureau.ts --execute
```

It reads DEPLOYER's key and checks that it is the recorded admin, deploys the module (skipped when
it is already on chain), reads every view again at the last finalized block (so lines, tabs and
standing keys created meanwhile are probed too), runs the dry run and one probe per view there, and
stops before the upgrade if any fails. Then it sends `upgrade`, and writes
`docs/deployments/testnet.json` as soon as the instance runs the new module. After that it compares
every view at the upgrade's block with the block before it, and checks `config`, the balance (0),
the entrypoints and the on-chain module bytes. It exits 1 if a check failed.

If it stops after the upgrade was sent (a crash or a lost connection), run the same command again.
When the instance already runs the new module but the record still names the old one, the script
finds the upgrade on chain (a binary search over `getInstanceInfo` for the block, then the
`Upgraded` event in that block) and the module's deployment the same way, writes the record, and
sends nothing. Both searches start at the newest recorded upgrade (`upgradeTx`), so this also works
for a rollback to a module the instance ran before; a module deployed before that upgrade is
recorded with no deploy transaction.

### 7. Follow-ups

The script prints these at the end:

1. Commit `docs/deployments/testnet.json` and `docs/deployments/verifiable-build.json`.
2. Pin the module in [`infra/railway/topology.ts`](../../infra/railway/topology.ts)
   (`BUREAU_MODULE`, served as `EXPECTED_BUREAU_MODULE`) and redeploy the indexer. Until then the
   indexer reports `degraded` and the uptime check fails on `index`, so do this right away.
3. Publish the source archive at the module's source link (a release asset). Until it is reachable,
   CCDExplorer shows the module as unverifiable.
4. Run the nightly testnet workflow once by hand, then `node scripts/ops/uptime.ts`.
5. Write the decisions-log entry: the reason, the module refs, the deploy and upgrade transactions,
   the state-test and probe results, and the time from step 6 to the indexer redeploy.

## The way back

While the new module can read the state, the old module is still on chain and can be installed the
same way: restore the previous `verifiable-build.json` from git and run the script with the old
module file. If the new module cannot read the state, there is no way back (see the rule above),
which is why steps 4 to 6 must not be skipped.

## Known gaps

- This module has no migration path: stored records are unversioned, and a failing migrate call
  is reported as -7333 `NotFound`. A later module should tag its stored layouts with a version.
- The probes show that the new module can run every view on the live state; that the values stay
  the same is shown by the state test (step 4) before the upgrade and by the script's view
  comparison after it.
- `steppers`, `used_terms` and `used_agreements` have no view, so neither the probes nor the
  script's comparison read them on the live state. Only the state test (step 4) checks them, on a
  filled test instance. A change to one of their layouts would show up live only after the upgrade:
  a settlement that should step a key traps, or an old message is taken again instead of being a
  `Replay`.
