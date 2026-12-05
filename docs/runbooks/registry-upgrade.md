# Runbook: a CIS-8004 or CIS-8 registry upgrade

`tab_bureau` reads the Agent Registry (CIS-8004, `<12802,0>`) and the key registry (CIS-8,
`<12801,0>`) on every `registerSeller`, `openLine`, `openTab` and `check_spend`, and only after
checking that each runs the module the bureau pins. The off-chain code pins the same modules. When
Concordium upgrades either registry, new credit and paid calls stop everywhere, by design, until a
person has reviewed the new module and moved every pin to it. This runbook is that review and the
way back. CCD and standing records are safe throughout: nothing that moves money reads a registry.

Who: the lead runs steps 1 to 4 and 6 to 8. Step 5 is the admin call, sent from DEPLOYER, whose
key is only on the owner's machine (`~/opentab-keys`). Expect half a day if the byte layouts are
unchanged.

## How it shows

- `https://index.useopentab.com/healthz` is `degraded` with `follower.halted: "cis8004 was upgraded
  from <old> to <new> at height <h>"` (or `cis8`), and the uptime workflow fails on `index`.
- The tab-gates refuse every paid call: `check_spend` answers NoGo 11 `RegistryChanged` for every
  tab, old tabs included.
- `openLine`, `openTab` and `registerSeller` dry runs fail with -7305 `RegistryChanged`, so the
  facilitator refuses to sponsor them and the consent page cannot open a line.
- Off-chain registry reads throw `RegistryChangedError` within a minute (the module check is cached
  for 60 s, `packages/registry/src/chain.ts`): the verifier refuses consent, handshakes fail with
  `RegistryChanged`, and Scout, Meter and Notary cannot read agents.

Confirm it, read-only (no key needed):

```sh
pnpm exec tsx scripts/testnet/repin-registry.ts
```

It prints, per registry, the module the bureau pins and the module the registry runs, and counts the
`check_spend` answers of the Active tabs (`RegistryChanged ×N` during an upgrade).

## What halts and what keeps working

| | During the upgrade |
|---|---|
| `registerSeller`, `openLine`, `openTab` | Rejected on chain, -7305 `RegistryChanged` |
| Paid calls on every tab | Refused by the tab-gates: `check_spend` answers NoGo 11 |
| `settleTab`, `reportDefault`, `closeTab`, `closeLine` | **Work.** They read no registry, so buyers can still settle, sellers can still report a default, and anyone can close |
| Sponsored settlements (`/redeem`) and relayed reports | Work (they read `tabOf`, not the registries) |
| keyd | Still signs vouchers (it reads `tabOf` only), but no seller accepts them |
| Verifier, handshake, Scout, Meter, Notary, the CLI's registry reads | Fail closed (`RegistryChangedError`) |
| Indexer | The follower halts at the upgrade block; the API serves what it stored, and nothing after that block is indexed |

## Steps

### 1. Hold everything else

No other admin call on `tab_bureau` (`setParams`, `setAllowLists`, `upgrade`) until this runbook is
done. During the deploy freeze ([`freeze.md`](freeze.md)) this whole runbook counts as a hotfix.
Post a short status note for the owners and sellers you are in touch with: new credit is paused,
settlements and closes still work.

Find the upgrade transaction: the indexer's halt message names the height. Open that block on
`https://ccdexplorer.io/testnet/` and note the transaction hash and the new module ref.

### 2. Review the new module

1. Fetch it into the contract's fixtures (read-only):

   ```sh
   pnpm registry:fetch
   git diff --stat contracts/tab_bureau/tests/fixtures
   ```

   This rewrites `contracts/tab_bureau/tests/fixtures/{cis8004,cis8}.wasm.v1`, their `.schema.bin`
   and `registry-modules.json`.
2. Compare the embedded schemas with the previous ones for everything OpenTab reads: CIS-8004
   `agentOf` (the live return type is `Option<AgentView>` with `on_chain_metadata`) and
   `getAgentWalletNonce`, CIS-8 `ownerOfKey`, and the events of both, which the indexer decodes
   (`packages/codec/src/registry-events.ts`).
3. Update the test harness's refs (`CIS8004_REF_HEX`, `CIS8_REF_HEX` in
   `contracts/tab_bureau/tests/common/mod.rs`) and run the contract tests against the new modules:

   ```sh
   cargo test -p tab_bureau
   ```

   The `smoke`, `registry_changes` and `flows` tests call the real registry modules.

If a layout OpenTab reads has changed, stop here: the contract's parsers (`src/registry.rs`), the
codec and the services need changes, and a contract change goes through a verifiable build and
`scripts/testnet/upgrade-bureau.ts`, in the order of [`bureau-upgrade.md`](bureau-upgrade.md)
(verifiable build, state test, migrate probes, the upgrade, the follow-ups). That is a separate
piece of work. New credit stays halted until it is done.

### 3. Move the repository pins (one pull request)

| File | What changes |
|---|---|
| `contracts/tab_bureau/tests/fixtures/*` | step 2 (`pnpm registry:fetch`) |
| `contracts/tab_bureau/tests/common/mod.rs` | `CIS8004_REF_HEX`, `CIS8_REF_HEX` |
| `packages/registry/src/constants.ts` | `CIS8004.moduleRef`, `CIS8.moduleRef` (`test/moduleRefs.test.ts` checks them against the manifest) |
| `packages/codec/src/constants.ts` | `TESTNET_CIS8004_MODULE_HEX`, `TESTNET_CIS8_MODULE_HEX` (the indexer's pins) |
| `spec/ccd-tab-v1.md` | the registry table of §1.1 |

CI must be green. The deployed `tab_bureau` module and its verifiable build do not change: the
pins the contract checks are state (its `config`), changed by `repinRegistry` in step 5.

### 4. Dry-run the re-pin

From the pull request's commit, read-only:

```sh
pnpm exec tsx scripts/testnet/repin-registry.ts
```

It must end with `dry run: all checks passed (would re-pin cis8004)` (or `cis8`, or both). It refuses
when any repository pin still names the old module, or when the target is not the module the
registry runs. It invokes `repinRegistry` with the admin as invoker and checks that the call
succeeds with ParamsChanged `{ what: 3 }` and moves no CCD (the call on 25 Nov used 1,102 NRG).

### 5. The admin call (owner)

On the machine that holds `~/opentab-keys/DEPLOYER.export`, at the same commit:

```sh
pnpm exec tsx scripts/testnet/repin-registry.ts --execute
```

It repeats every check of the dry run, sends `repinRegistry` from DEPLOYER and waits for
finalization. Then it checks the event, that `config` now pins the new modules, and that no Active
tab still answers `RegistryChanged`. It prints the transaction hash and its CCDExplorer link.
`docs/deployments/testnet.json` is not rewritten, because its `config` records the init parameter.

From this block on, new credit works on chain again. The off-chain services still refuse until
step 6.

### 6. Redeploy every service

The services carry the pins in their code, so each one needs the new commit. Deploy it with the
pinned-commit procedure of [`freeze.md`](freeze.md#deploy-one-service-from-a-pinned-commit), the
indexer first, then `verifier`, `facilitator`, the two tab-gates, `meter`, `notary`, `scout`,
`bureau`, `lapse`, `lapse-3` and `web`. `cvs` does not use the pins. Use the deployment message
`registry-repin <service> <commit>`.

### 7. Un-halt the indexer follower

Nothing to do by hand once the indexer runs the new commit. At start it reads the block it stopped
at again. The upgrade there is now to the module it pins, so it applies the block and logs
`registry upgrade to its pinned module followed`, then catches up. `/healthz` returns to `ok` once
the lag is under 120 blocks. Watch:

```sh
curl -s https://index.useopentab.com/healthz | jq '{status, follower}'
```

An indexer built before the follower learned this (`haltingRegistryUpgrade` in
`services/indexer/src/ingest/apply.ts`, 25 Nov 2026) cannot get past a registry upgrade: it halts
again at the same block on every restart. If it halts again with an `undecodable` event, the new module logs an
event layout the codec does not know. Fix the codec, then deploy again.

### 8. Re-run the live tests and record it

```sh
LIVE=1 pnpm --dir packages/registry exec vitest run test/live.test.ts
LIVE=1 pnpm --dir services/indexer exec vitest run test/live.test.ts
LIVE=1 pnpm --dir packages/cli exec vitest run test/live.test.ts
LIVE=1 pnpm --dir e2e/testnet exec vitest run test/rejections.live.test.ts
node scripts/ops/uptime.ts
```

All read-only. Then check one handshake end to end: Scout's next run, or a tab opened by the CLI.

Write the decisions-log entry: the upgrade transaction and module, the review result, the pin
commit, the `repinRegistry` transaction, the redeploy times, and how long new credit was halted.

## Known gaps

- `scripts/testnet/upgrade-bureau.ts` checks that `config` equals the recorded init parameter
  before a bureau upgrade. After a re-pin it does not, so that check needs the re-pinned config
  before the next bureau upgrade.
- Nothing alerts on a registry upgrade before the indexer halts. `watchRegistryModules` in
  `@opentab/registry` can poll the module refs, but no service runs it yet.
- The indexer goes on through a registry upgrade only when its target is the module pinned now
  (`haltingRegistryUpgrade` in `services/indexer/src/ingest/apply.ts`). An indexer that replays
  history across an earlier upgrade to a module that is no longer pinned halts at that block: after
  A→B and later B→C, with the pins on C, a replay from before the A→B block (a new database, or a
  backfill) stops at A→B, because B is not the pinned module. An indexer that followed both upgrades
  as they happened is not affected.
