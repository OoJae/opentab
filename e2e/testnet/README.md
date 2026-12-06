# e2e/testnet: the P0 golden path on testnet (CI)

`golden-path.ts` runs the OpenTab loop of [e2e/local](../local/README.md) against the **live**
`tab_bureau` `<13064,0>` on Concordium **testnet**, with every service's real code over real HTTP on
`127.0.0.1` and real transactions. It writes a run record that `opentab verify demo` re-checks from
the chain. Its default path, which the nightly runs, also opens one tab over the handshake's A2A
binding (spec §5.1) and pays calls on it over MCP (spec §4.1), so a regression in either fails it.

**Everything it does is CI-flagged.** The buyer is the CI probe agent 1307 (owner `CI_OWNER`,
agentWallet `CI_WALLET`); the two sellers are CI agents registered under
`https://ci.opentab.invalid/...`; the credit line is attested by the flagged CI attestor, so it is
`ci = true` on chain. The indexer leaves CI lines, and their tabs and settlements, out of its usage
figures, but counts CI's sponsored transactions, as CI's part of ours. The default it provokes and
cures is a CI exercise of the protocol, not a customer's default. The public agents are registered separately, under the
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
     `ci-attestor` key. It is T0 with a 20 CCD line limit and 10 CCD per seller. A line the runner
     opens now is valid 180 days (`LINE_TERMS.validForMs`). The recorded line 0 is not: it was opened
     on 19 Nov 2026 with 30 days, and is valid until 19 Dec 2026 (its `validUntil` in the CI record).
     No identity proof is anchored for a CI line, so `vra_tx` and
     `vaa_tx` are zero (the verify kit reports such a line as having no anchored identity proof). A
     local run replaces a line with less than 6 hours left, and closes the old one with `closeLine`,
     which releases its limit. CI never opens a line, so from about 6 hours before a line runs out
     every nightly stops at setup until a local run opens a new one: renew it early with
     `--renew-line` ([below](#renewing-the-ci-line)).
3. **Services**, all local: the facilitator (`services/facilitator` with an in-process PGlite ledger;
   sponsor `SPONSOR`, relay `SPONSOR2`), a small upstream API, one tab-gate per seller
   (`services/tab-gate`, full mode, x402 `exact` offered too, SQLite receipt stores; seller 1's also
   answers the A2A binding its agent relays and serves the `quote` MCP tool), seller 1's agent front
   (TEST ONLY), and the buyer clients (`@opentab/client`, one per handshake binding). Tabs left open
   by an earlier run that stopped early are closed by the seller wallet. A Defaulted leftover tab is
   cured first when this machine still holds its keyd lane state and gate store (`GP_STATE_DIR`);
   otherwise it stops the run, with the remedy in the message ([A run that stops after its
   default](#a-run-that-stops-after-its-default)).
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
   **Tab B** runs while tab D waits for its report window (see [A2A and MCP on the default
   path](#a2a-and-mcp-on-the-default-path-tab-b)): seller 1 through its local agent front, the
   handshake over A2A, 4 calls over HTTP through the agent's edge and 4 over MCP, `settleTab`
   OnTime and acked for exactly those 8 calls, then `closeTab` by seller 1's wallet. Seller 1's
   reporter starts only after it, so CI_OWNER is not flagged before tab B is done.
7. **Cure.** `settleTab` of everything receipted on tab D must log `DefaultCured`. Afterwards
   `CI_OWNER` has no open default and `check_spend` answers Go, so the next run starts clean.
8. **Close.** Seller 1's wallet closes tabs A and D (`closeTab`, sponsored), so the line's headroom
   and its 32-tab cap stay free across nightly runs (tab B was closed when it was settled).
9. **Evidence.** It writes `e2e/runs/<UTC date>-golden-path-<HHMMSS>Z.json` in `opentab-evidence/v1`:
   every transaction of the run and of the setup it relied on, with `expect` values; the line; tabs
   A, D and B with their settlements; and their receipt logs. The bundle schema is strict, so each
   transaction's CCDExplorer link, energy and fee are in its `label`, and `run.label` holds what
   produced the run and the headline measurements. A Markdown companion `<same name>.md` holds
   every measurement, the bindings-and-MCP table, the transaction table and the curl-reproducible
   refusal. Both name what produced the record. In CI, that is the GitHub Actions run (from
   `GITHUB_SERVER_URL`, `GITHUB_REPOSITORY`, `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`) and its
   commit (`GITHUB_SHA`): `GitHub run <id>` in the label, the run's URL in the companion. Otherwise
   it is the local commit (`git rev-parse HEAD`, noting uncommitted changes to tracked files):
   `local run at <short sha>` in the label, "a local run at commit `<sha>`" in the companion. The
   companion also says which figures `verify demo` does not re-check: the measurements (the
   burst's duration and rate, `CI_WALLET`'s next nonce before and after the burst, the sponsor cost
   per paid call, the 403 timings) and the fees and energy in its tables are the runner's own reads
   and clocks. The runner then runs `verify demo` on the bundle and fails if it does not pass.
   The records written before 29 Nov 2026 have no origin in their `run.label`, which stays as
   recorded. Six of those nine golden-path records were local runs from before the first nightly
   (20 Nov 2026, 11:52 UTC); their companions now say so in their title and a `Produced by:` line,
   and the companions of the 27 and 28 Nov nightlies name their GitHub runs. The 26 Nov nightly's
   record has no companion.

DRP-1 is not run on the default path (one owner, cured in the same run); the companion file says
why. The optional `drp` leg below runs it.

Every expectation fails closed. The run stops at the first one that does not hold, with
`[<step>] <what was expected>`, and exits 1.

## A run that stops after its default

From the moment seller 1's reporter starts (step 6), tab D may be reported Defaulted. A run that
then stops, for example at an expectation or a node outage, cures tab D (and tab D2 of the `drp`
leg) in its `finally`, before its keyd, tab-gates and facilitator stop (`src/cure.ts`). The run
times seller 1's reporter itself (`src/reporterLoop.ts`): it stops the reporter, waits for a pass
that is in flight, and starts none, so stopping never reports a tab the run had not reported. It
then waits for any report the gate has submitted to finalize, reads the tab, and if it is
Defaulted settles everything receipted on it, up to three times, 10 and 20 s apart. A tab whose
status cannot be read and that has nothing to settle counts as not cured unless a second read
shows it is not Defaulted. The log says `left default cured` or `left default NOT cured` with the
remedy. The run still exits 1 with its first error, and writes no record.

The cure needs the buyer's keyd lane state (`keyd-state-buyer`) and seller 1's receipt store
(`stores/ci-seller-1.sqlite`), both under `GP_STATE_DIR`. In CI they are on the runner, and the
next nightly starts on a fresh one, so no later CI run can build the cure. A process that is killed
runs no `finally` (a cancelled job, or one that hits the workflow's timeout). Then the tab stays
Defaulted (and `CI_OWNER` flagged for 24 hours after the report), and every later nightly stops at
`cleanup of earlier tabs` with `nothing to settle on Defaulted tab <id>` and the remedy in its
message. That is what happened to tab 50 on 29 Nov 2026:
the nightly stopped at tab D's cure on a node timeout, before the run cured in `finally`. The
remedy, in this order:

1. A local run cures it in its cleanup step from the stopped run's state. After a local run, that
   is the same machine's `GP_STATE_DIR`. After a nightly, it is the run's `golden-path-state`
   artifact: the workflow keeps it for 7 days when a run fails or is cancelled (the receipt
   stores, keyd's lane state and the plans; no key). In CI one keyd, started by the entrypoint,
   keeps its lane state in `KEYD_STATE_DIR` (the artifact's `keyd-state`); a local run starts the
   buyer's keyd on `GP_STATE_DIR/keyd-state-buyer`, so move it there. Keep the copy outside the
   repository and private to you (keyd refuses state that others can read), then run locally with
   it as `GP_STATE_DIR`:

   ```sh
   dir=~/.opentab/golden-path-ci-<run-id>
   gh run download <run-id> -n golden-path-state -D "$dir"
   mv "$dir/keyd-state" "$dir/golden-path/keyd-state-buyer"
   chmod -R go-rwx "$dir"
   GP_STATE_DIR="$dir/golden-path" pnpm exec tsx e2e/testnet/golden-path.ts             # dry run
   GP_STATE_DIR="$dir/golden-path" pnpm exec tsx e2e/testnet/golden-path.ts --execute   # cures, then runs the golden path
   ```

   The cleanup step settles the Defaulted tab (`DefaultCured`) and closes it by seller 1's wallet,
   then the run goes on as usual. If it still says `nothing to settle`, the state is not the one
   of the run that left the default; go to 2. Tab 50 has no such artifact: its run (29 Nov 2026)
   predates the upload.
2. Otherwise the admin resolves the default after review (`docs/runbooks/review.md`):
   `pnpm exec tsx scripts/ops/review.ts resolve-default --tab <id> --decision <record>`, then the
   same with `--execute` (sent by `DEPLOYER`). The tab is Active again, and the next run closes it
   by seller 1's wallet.

## Renewing the CI line

`--renew-line` (local runs only) replaces the CI line while it is still usable: the run opens a new
line valid 180 days with the CI attestor, records it in `docs/deployments/testnet-ci.json`, then
closes the old line with `closeLine` (both from `CI_OWNER`). The new line comes first, so a refused
`openLine` leaves the old one in place. With `--runs n` only the first run renews. Before it sends
anything, the run (and the dry run, which says what it would do) checks that no Active CI line has
open tabs and that every credential of `CI_OWNER` outlasts the new line, since the bureau refuses
`openLine` otherwise (`PolicyValidity`). While a line is usable, a run without the flag closes its
open tabs in its cleanup step; from 6 hours before the line runs out no run uses it, so close its
tabs before then. Line 0 runs out on 19 Dec 2026, so renew it before then:

```sh
pnpm exec tsx e2e/testnet/golden-path.ts --renew-line             # dry run: the checks, sends nothing
pnpm exec tsx e2e/testnet/golden-path.ts --execute --renew-line   # opens the new line, closes line 0, then runs the golden path
```

Commit the rewritten `docs/deployments/testnet-ci.json` afterwards: the nightly reuses only the
recorded line.

## A2A and MCP on the default path (tab B)

Tab B exercises wave 3's handshake binding and MCP tools on testnet with seller 1, the CI seller
whose wallet key CI holds (the run closes each of its tabs from the seller's wallet; CI has no
`CI_SELLER2_WALLET` export).

- **Seller 1's agent** (`src/front.ts`, TEST ONLY) listens on its own `127.0.0.1` origin, as
  e2e/local's `agentFront` and the hosted Meter and Notary run: agent-kit's app with a card whose
  JSON-RPC interface is the front's `/a2a/v1` and whose ccd-tab/v1 extension states
  `handshakeBindings: ["a2a"]`; the handshake's A2A extension relaying each hello to gate 1
  (`gateForward`); and the edge forwarding the tab routes, the priced routes of the CI table and
  `/mcp`. Gate 1 gets `handshakeA2aUrl` = the front's `/a2a/v1` and the `quote` MCP tool over
  `GET /v1/quote` (`MCP_TOOLS`); its price table, and so the seller's `price_schedule_hash`, is
  unchanged. Gate 1 keeps its own origin as its public URL, so tabs A and D and the default leg dial
  it directly as before, and the front's origin answers the handshake over A2A alone, as its card
  says (an HTTP hello sent there is refused `wrong_audience_url`).
- **The handshake.** The run reads the card the front serves and checks that `auto` would pick A2A
  from it. The buyer client that opens tab B is told `handshakeBinding: "a2a"` (`a2aClient` in
  `src/services.ts`, with the same keys, wallet and wire as the HTTP client): a client reads a
  seller's card only through the registry (`agent_uri` and `metadata_hash`), and the CI sellers'
  registered cards are placeholders under `ci.opentab.invalid`, so `auto` would dial HTTP. The run
  checks that the hello's `aud.url` is the front's A2A endpoint, that the front relayed exactly one
  hello and gate 1 accepted it, the signatures, and `openTab` as for tab A (unchanged on chain).
  With the P1 checks on, gate 1 checks the CI buyer's badge and the owner's credentials on this
  hello too; its own-card check stays off, as for every local gate.
- **The calls.** 4 calls over HTTP through the front's edge, then 4 MCP `tools/call`s of `quote`
  made by an MCP host through @opentab/mcp's buyer proxy, in process (`src/mcpBuyer.ts`: an
  in-memory transport between the host and the proxy, Streamable HTTP from the proxy to the front's
  `/mcp`). The proxy pays each call from tab B with `Tab.priced` at the listed price (0.001 CCD),
  the voucher in `_meta["x402/payment"]`. Every receipt is checked by the Tab (seller key, voucher,
  the content's bytes), again by the runner from the seller's own answer, and gate 1's
  `tabgate_mcp_calls_total{outcome="paid"}` must have risen by 4. The buyer's and the gate's
  receipted totals must both be 8 calls' worth.
- **Settled and closed.** `settleTab` for cycle 0 must log `TabSettled` OnTime and acked, with a
  CloseAck by seller 1's key fetched through the edge, and forward exactly 0.008 CCD (the 4 HTTP and
  4 MCP calls) to seller 1's wallet; then seller 1's wallet closes the tab.
- **The record.** Tab B's receipt log holds all 8 calls. An MCP call's entry is
  `POST /mcp/tools/quote` with the JCS of its arguments as `bodyHex`, the request its voucher binds,
  so `verify demo` recomputes each `request_hash` and checks that the settlement is covered by the
  receipts; the runner applies the verify kit's offline rules to the log before writing it. The
  binding is not on chain (the chain holds the agreement's hash, not the hello), so the record states
  it in labels: each default-path `openTab` label ends `handshake over HTTP` or `handshake over A2A`,
  each of their settlements `<n> calls, <m> over MCP`, and `run.label` has `tab B: A2A, 4 MCP
  calls`. The companion's "Handshake bindings and MCP" table lists, per tab, who was dialled, the
  binding and the URL of the hello, the calls over HTTP and over MCP, and the amount settled; in a
  local run with optional legs, it names the legs' tabs it leaves out (their clients dial the HTTP
  binding and make no MCP calls). The verify kit needs nothing new.

What fails the run, each with its step in the message: `[tab B: open over A2A through seller 1's
agent]` (the card, the binding, the relay, the handshake, openTab), `[tab B: calls over HTTP through
the agent's edge]`, `[tab B: calls over MCP]` (the tool list, a call not paid, a receipt, the gate's
count, the totals), `[tab B: settleTab]`, and at `[evidence]` tab B's receipt log (8 calls, 4 over
MCP, the offline rules). A call whose voucher keyd refuses `unavailable` (it could not read the tab
from the node, and signed nothing) is made again up to three times, 3, 6 and 9 s apart, over MCP as
over HTTP (log line `keyd unavailable, calling again`); a keyd timeout is not retried, since keyd may
still sign that voucher.

How to check a nightly's record. The log lines: `agent front listening (TEST ONLY card)`, `tab-gate
listening` for seller 1 with `handshakeA2aUrl` and `mcpTools: ["quote"]`, the `tab B: …` steps,
`tab B: handshake over A2A` (with the relay's milliseconds) and `tab B done` (binding `a2a`, 4 HTTP
and 4 MCP calls, the seconds left before the report window). The bundle: `run.label` containing
`tab B: A2A, 4 MCP calls`; a third entry in `tabs`; tab B's `openTab` label ending `handshake over
A2A` and its `settleTab` label ending `8 calls, 4 over MCP`, with `expect.amountMicroCcd` `"8000"`;
and its receipt log, in which four calls have `request.pathAndQuery` `/mcp/tools/quote`:

```sh
jq -r '.run.label, (.transactions[] | select(.kind == "openTab" or .kind == "settleTab") | .label)' e2e/runs/<id>.json
jq '[.receipts[] | {tabId, calls: (.calls | length), mcp: ([.calls[] | select(.request.pathAndQuery | startswith("/mcp/tools/"))] | length)}]' e2e/runs/<id>.json
```

## Optional legs (local runs only)

`--legs <a,b,...>` adds legs to a run, and `--extended` adds all three. The default path, which the
nightly workflow runs, is unchanged and stays as quick as before. A run with legs is named
`<UTC date>-golden-path-extended-<HHMMSS>Z`. The legs need owner keys and keyd keys that CI does not
hold, so the runner refuses them in CI. Everything they do is CI-labelled, between team accounts
(`docs/provenance.md`), and is recorded in the bundle with expectations `opentab verify demo` checks.

- **`cap-step`**: runs after the exact payment, while CI_OWNER is clean. Setup (reused once it
  exists): CI seller 3 (token 1317, owner `CI_SELLER_OWNER`, wallet `CI_SELLER3_WALLET`, a policy
  with tabs up to 100 CCD, 25 CCD a call), CI_OWNER's second agent `ci-probe-2` (token 1318, wallet
  `CI_PROBE2_WALLET`, keyd key `ci-probe-2`), and its cap line (T0, 100 CCD, 100 CCD per seller,
  attested by the CI attestor; with line 0 that is 120 CCD under CI_OWNER, within the T0 base cap of
  500 CCD). The leg checks that the bureau's `min_step` is 100 CCD and that CI_OWNER's `k` is 0 (a
  default resets it). Then it opens two 100 CCD tabs one after the other with seller 3, makes four
  calls on each, and settles each in cycle 0 for exactly 100 CCD:
  - the first without a CloseAck (the runner withholds the client's close request): `TabSettled`
    OnTime and unacked, **no `CapStepped`**, `k` stays 0;
  - the second with a CloseAck: `TabSettled` OnTime and acked, **`CapStepped` for the cap line with
    `k = 1`**.

  The unacked settlement comes first, while every other condition of a step holds (spec §3.7), so
  the missing ack is the only reason it earns none. Each tab is closed by seller 3's wallet. The
  200 CCD move from `CI_PROBE2_WALLET` to `CI_SELLER3_WALLET`. The next default resets `k` to 0 and
  clears the stepping seller owners, so the leg can run again in the next run with legs.
- **`drp`**: runs with the default leg. Setup: a second CI buyer owner `CI_OWNER2`, its agent
  `ci-probe-3` (wallet `CI_PROBE3_WALLET`, keyd key `ci-probe-3`) and its CI line (20 CCD, like
  line 0; the CI attestor's keyd allows `CI_OWNER` and `CI_OWNER2`). Right after tab D, the
  runner opens tab D2 for `ci-probe-3` with seller 1 on the same one-minute cycle, makes 8 calls and
  never pays. Seller 1's reporter reports both defaults. Then seller 1 holds unpaid defaults by two
  owner accounts, and:
  1. the runner starts the Bureau (`agents/bureau`, `src/main.ts`) on `127.0.0.1` with its DRP-1
     nonce store in a SQLite file (`GP_DRP_NONCE_DB`, default `<GP_STATE_DIR>/drp/drp-nonces.sqlite`)
     and the anchor account's key file (`DRP_ANCHOR_KEY_FILE`, ANCHOR's export), and nothing else
     from its environment;
  2. seller 1 asks for a pack with `requestDrpPack` (`services/drp`): the case names tabs D and D2
     and their report transactions, and seller 1's session key signs the `DrpRequestV1` inside keyd
     (`signDrpRequest`);
  3. the Bureau builds the pack from chain data and anchors its root with a RegisterData
     (`"OTDRP1" ‖ root`) from ANCHOR. The runner checks the pack (2 owner accounts, ready for an
     Authority, every default `ci: true`, `no_ci_lines` not met) and the anchor transaction;
  4. it keeps the pack and its key with the claimant (`GP_DRP_PACK_DIR`, default
     `<GP_STATE_DIR>/drp/packs/<run id>/`, 0700 and 0600; never in the repository) and runs
     `drp verify <root> --pack --key --check-anchor --anchor-sender <ANCHOR>`, which must pass.

  Both defaults are cured afterwards (tab D as on the default path, tab D2 by `CI_PROBE3_WALLET`)
  and closed, so the next run starts clean. CI_OWNER and CI_OWNER2 are credentials of the same ops
  test identity, as one person's several accounts would be. The pack holds the public credential
  data of these test identities only.
- **`rejected-open-line`**: runs while CI_OWNER is flagged by the default leg (after seller 2's
  refusal). It sends `openLine` from CI_OWNER for `ci-probe-2` with valid terms and a CI
  attestation. A dry run first must answer `Flagged` (-7316); then the transaction is sent with
  10,000 NRG of execution energy and must finalize **rejected with `Flagged`**. The bundle records it
  as `openLine` with `expect.rejectCode = -7316`; `verify demo` checks the rejection and that CI_OWNER
  was flagged at the block before. The cure of tab D follows as on the default path.

What the legs read besides the default path's keys, all by path at runtime:

| What | Default location | Override |
|---|---|---|
| Wallet exports `CI_OWNER2`, `CI_PROBE2_WALLET`, `CI_PROBE3_WALLET`, `CI_SELLER3_WALLET`, `ANCHOR` (the Bureau reads it) | `~/opentab-keys/<NAME>.export` | `OPENTAB_KEYS_DIR`, or `<NAME>_KEY_FILE` |
| keyd keys `ci-probe-2`, `ci-probe-3` (created by the setup) | `~/.opentab/keyd-ci` | `GP_BUYER_KEY_DIR` |
| keyd key `ci-seller-3` (created by the setup) | `~/.opentab/keyd-ci-sellers` | `GP_SELLER_KEY_DIR` |
| The Bureau's DRP-1 nonce store; the claimant's packs and keys | `~/.opentab/golden-path/drp/` | `GP_DRP_NONCE_DB`, `GP_DRP_PACK_DIR` |

The setup of the legs is recorded in `docs/deployments/testnet-ci.json` (`sellers`, `buyers`,
`extraLines`) and re-checked on chain by every run with legs.

Recorded (20 Nov 2026): [`2026-11-20-golden-path-extended-082242Z`](../runs/2026-11-20-golden-path-extended-082242Z.md)
ran all three legs, set up their agents and lines the first time, and took about 17 minutes. The
legs add 12 transactions to a run: six for the cap step, five for the second owner's default, its
DRP-1 anchor and cure, and the refused openLine. A record with legs has more items (55 for that run):
give `verify demo` more time when the node is busy, for example `--timeout 120`.

## Contract operations (local runs only)

`contract-ops.ts` runs the bureau calls the golden path never makes, once each, with CI accounts
only, and records them like a run: `e2e/runs/<UTC date>-contract-ops-<HHMMSS>Z.json`
(`opentab-evidence/v1`, `run.ci = true`) and a `.md` companion, then `opentab verify demo` on the
record, which re-derives each call (docs/verify-kit.md). It is separate from the golden path: no
gate, facilitator or buyer client runs, and the nightly workflow does not run it.

```sh
pnpm exec tsx e2e/testnet/contract-ops.ts                                # dry run: reads and dry runs only, sends nothing
pnpm exec tsx e2e/testnet/contract-ops.ts --execute                      # all three legs (real testnet transactions)
pnpm exec tsx e2e/testnet/contract-ops.ts --execute --legs raise-limit   # the named legs only
pnpm exec tsx e2e/testnet/contract-ops.ts --line <id>                    # close this CI line instead
```

The legs, in order:

- **`close-line`**: `closeLine` on a stale CI line: one of the optional legs' extra lines in
  `docs/deployments/testnet-ci.json` (the DRP leg's line of `CI_OWNER2` first, then the cap-step
  line), or `--line`. Never the default path's line, which the nightly run needs; never a line with
  open tabs, a non-CI line or a line of another owner. Sent by the line's owner; expects
  `LineClosed`, the line Closed and exactly its unused limit released from the owner's standing key.
  The optional legs open a new line when they next run (the record keeps the closed one until then).
- **`prune`**: `pruneExpired` on the CI owners' account keys that are expired at that point
  (nothing open, no open default, the flag ran out). With line 2 closed, `CI_OWNER2`'s record is
  deleted; `CI_OWNER` keeps its default line, so it is skipped. Sent by the first expired key's
  owner; expects no event and every record after the block to be what the rule makes of it.
- **`raise-limit`**: on the default CI line with CI seller 1: an agreement for a 1 CCD tab (one
  lane, one-hour cycle) signed in keyd by the line's session key and seller 1's key (no handshake;
  its terms and handshake hashes are placeholders the contract does not check), `openTab` sent by
  `CI_WALLET`, then `raiseLimit` to 2 CCD with a LimitV1 signed by seller 1's key in keyd
  (`signLimit`) and sent by `CI_SELLER1_WALLET` (the facilitator sponsors no raiseLimit), then
  `closeTab` by `CI_SELLER1_WALLET`, so the line ends as it started. The seller SDK raises only a tab
  with an on-time, acked settlement by default; the leg waives that seller-side rule for its fresh
  tab and says so in the record. If the run stops after `openTab`, it closes the tab by the seller
  wallet, and the golden path's cleanup closes any tab still left.

closeLine and pruneExpired cannot be repeated, so no hash is lost with a run that stops. Each
transaction is noted after it is signed and before it is sent, and the partial record
`e2e/runs/<UTC date>-contract-ops-<HHMMSS>Z-partial.json` (with its `.md`) is rewritten then and
after each leg (`src/contractOps/journal.ts`). A transaction whose note cannot be written is not
sent. When the run fails, the partial record is rewritten with the step it stopped in and
the error (`run.partial`, a label that starts `PARTIAL`, and a companion that says so first and
lists the transactions sent whose outcome was not recorded). A run that finishes writes the complete
record and removes the partial one; a run never leaves both. `opentab verify demo` checks every transaction of a partial
record and then refuses it as a whole; `opentab verify tx <hash>` checks one. pruneExpired's effect
on each key is stated at the block's time, as the contract applies it, not the local clock's.

The dry run checks the testnet genesis, picks the line and dry-runs its `closeLine` as the owner,
projects every CI owner's record after the close and dry-runs `pruneExpired`, checks the raise
against the tab `openTab` would create (`planLimitRaise`: seller policy, line headroom, per-seller
room, flags), reads each sender's balance (at least 60 CCD each), and checks that each key file
and keyd key directory exists without opening it. It exits 1 with `BLOCKER` notes when a run could
not go ahead. It sends nothing, starts no keyd and opens no key file.

What `--execute` reads, by path at runtime (the golden path's locations and overrides):
`CI_OWNER2` (or the closed line's owner), `CI_WALLET` and `CI_SELLER1_WALLET` exports; keyd keys
`ci-probe` (`GP_BUYER_KEY_DIR`) and `ci-seller-1` (`GP_SELLER_KEY_DIR`), served by two keyd processes
it starts with their own state under `<GP_STATE_DIR>/contract-ops/`. About five transactions at
testnet fees (closeLine, pruneExpired, openTab, raiseLimit, closeTab), each paid by its sender.

## Badge repair (local runs only)

`notary-repair.ts` buys a repair of the CI buyer's card from the hosted Notary and pins it, CI
accounts only, CI-labelled throughout. Agent 1307 was registered with a placeholder `agent_uri`
(`https://ci.opentab.invalid/cards/probe.json`) and no metadata hash, so its badge could not verify.
The run does what any owner would:

1. **Lint** (free): Notary's `POST /v1/lint` of the registered card (it cannot be fetched) and of the
   owner's draft card (`draftCard()`, the onboarding card of a buyer without a badge), sent inline.
2. **Pay and repair**: an unpaid `POST /v1/repair {token, card, hostAt}` must answer 402 with an exact
   accept of 30 CCD in CCD to Notary's registry agentWallet (`payTo`, `extra.sellerToken` 1495), the
   fee paid by a team sponsor. The run signs the sponsored transfer from `CI_WALLET` (the agent's own
   wallet: the indexer counts a repair only when the payer controls the agent) and sends the request
   again with `PAYMENT-SIGNATURE`. Notary verifies the payment with the facilitator, repairs the card
   (its prose model edits text only) and settles only when it delivers.
3. **Check, then keep**: the run re-checks the answer instead of trusting it: the bytes hash to the
   stated SHA-256, they are hosted where it asked, the setAgentURI parameter is the local encoding of
   (1307, URI, hash) for `CI_OWNER`'s zero-amount call, and the badge recomputes valid over the bytes.
   It checks the payment on chain (a sponsored transfer of 30 CCD from `CI_WALLET` to agent 1495's
   registry agentWallet at the block before), writes the bytes to
   `e2e/testnet/cards/agent-1307-<date>-<time>Z.json` and the CI record's `buyerCard`
   (`docs/deployments/testnet-ci.json`), and **pauses** (exit code 3).
4. **Host**: commit the card and the CI record and deploy the web app. It serves the committed file
   at `https://app.useopentab.com/ci/cards/agent-1307-<date>-<time>Z.json` (`apps/web/server/ciCards.ts`):
   one file per run, never rewritten, so the URL keeps serving what it pinned and needs no new service.
5. **Pin and check** (`--execute` again resumes): the URL must serve the exact bytes; `setAgentURI`
   from `CI_OWNER`; the badge recomputes valid locally; the hosted check-badge answers
   `badge_valid: true` (polled up to 10 minutes); the indexer's badge verdict, made after the pin, is
   valid and `notaryPaidRepairs` and `notaryRepairs` (ours) both rose (polled up to `--indexer-wait`
   minutes, default 45: the indexer re-checks an agent whose URI changed, oldest check first). Then
   the record is written and `opentab verify demo` must pass on it.

The record is `e2e/runs/<date>-notary-repair-<time>Z.json` (`opentab-evidence/v1`, `run.ci = true`)
with a `.md` companion; the web app lists it as a repair record. Its two transactions carry the verify
kit's repair expectations: the payment `expect.payeeAgent = "1495"`, the pin `agentToken`,
`agentUri`, `metadataHash` and `badgeValid: true` (docs/verify-kit.md). contract-ops' journal keeps
it: the partial record (`-partial.json`) is rewritten when a transaction goes out, when the run
pauses and when it fails, and setAgentURI is noted after it is signed and before it is sent. The
facilitator, not the run, submits the payment, so its hash is known only from the answer: the signed
payment is written to the run's state before it is sent, and a run that lost the answer asks the
facilitator, which answers a settled payment presented again with its transaction.

It never pays twice for one repair (`repairNext` and `lostPaymentNext` in `src/notaryRepair/plan.ts`).
Each value a resumed run needs is saved the moment it is known: the signed payment before it is sent,
the settlement hash from `PAYMENT-RESPONSE`, and Notary's answer as soon as its body is read, before
the run checks it or reads the node. A run that fails after that, in the payment's on-chain check, in
the answer's checks or while writing the card, resumes on the next `--execute` from the kept answer
without paying again. A settled payment whose answer was not kept (lost in transit, cut off while
being read, or a run killed in between) cannot be delivered again, because Notary delivers one repair
per payment: every later `--execute` stops with the payment's hash, and only `--new` buys another
repair (another 30 CCD). A payment whose outcome is unknown is asked of the facilitator first; it is
paid again only when no answer was kept, its nonce is still unused and it has expired, so it can never
execute. `--new` moves the state it replaces aside (`<GP_STATE_DIR>/notary-repair/agent-1307-<run>.json`)
and warns when that run had paid for a repair it never pinned.

```sh
pnpm exec tsx e2e/testnet/notary-repair.ts                # dry run: reads only, signs and sends nothing
pnpm exec tsx e2e/testnet/notary-repair.ts --execute      # phase 1: pays 30 CCD, keeps the card, pauses (exit 3)
git add e2e/testnet/cards docs/deployments/testnet-ci.json e2e/runs && git commit   # then deploy the web app
pnpm exec tsx e2e/testnet/notary-repair.ts --execute      # phase 2: setAgentURI, badge checks, record, verify demo
```

The dry run checks the testnet genesis, agent 1307 (owner `CI_OWNER`, agentWallet `CI_WALLET`) and
Notary (1495); runs both free lints; reads Notary's 402 offer and checks it; reads the facilitator's
`/supported`; builds the real payment with a placeholder where the payer's signature goes and asks
the facilitator's `/verify`, which runs every policy rule (payTo = the registry agentWallet of the
sellerToken, our sponsor, CCD, the energy cap, the budgets) and must stop only at the signature; reads
the balances of `CI_WALLET`, `CI_OWNER` and the fee payer; checks that both key files exist without
opening them; dry-runs setAgentURI as `CI_OWNER`; and reads the indexer's counts and the hosted
check-badge. It exits 1 with `BLOCKER` notes when a run could not go ahead, for example when the
badge is already valid, or when a paused run would stop without paying (`--new` buys another repair).

What `--execute` reads by path at runtime: the `CI_WALLET` and `CI_OWNER` exports (the golden path's
locations and overrides). It keeps its state (public values only) in `<GP_STATE_DIR>/notary-repair/`.
`NOTARY_URL`, `CI_CARD_BASE_URL`, `INDEXER_URL` and `FACILITATOR_URL` override the hosted services
(https only). It reads x402's `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` headers from Node's fetch,
which loses https headers on Node 26.0.0 once undici holds its dispatcher; `@opentab/registry`, the
only importer of undici here, loads Node's fetch first (`packages/registry/src/nodeFetchFirst.ts`), so
the script needs no guard of its own (the one it had, `src/nodeFetch.ts`, is removed).

## EVM line (local runs only)

`evm-line.ts` runs a buyer line whose session key is an EVM key, end to end, CI accounts only and
CI-labelled throughout. The line is a CI line attested by the CI attestor, so it is `ci = true` on
chain and left out of the usage figures. It is separate from the golden path, and the nightly
workflow does not run it.

1. **Key**: EVM-CI, a keyd secp256k1 buyer key (`eip155:84532`, `secp256k1-compressed`), is created
   once in its own key directory and then reused.
2. **Binding**: `CI_OWNER` binds it in CIS-8 `<12801,0>` with a 65-byte `ethereum-personal-sign`
   proof (`r‖s‖v`, as `opentab-keyd cis8-proof` signs it). Once it is bound Active to `CI_OWNER`,
   later runs reuse the binding.
3. **Line**: `openLine` from `CI_OWNER` for agent 1307 pins EVM-CI. Terms: 5 CCD, 5 CCD per seller,
   valid 30 days, attested by the CI attestor in keyd. Later runs reuse it while 6 hours remain. A
   stale EVM line of the key with no open tab is closed once the new one is open.
4. **Tab E**: the handshake with CI seller 1. Its hello names the key by `iss.sessionKeyId`, and the
   agreement is signed EIP-191 by EVM-CI and ed25519 by seller 1. Then `openTab`, sponsored and sent
   by `CI_WALLET`.
5. **Three calls** through seller 1's tab-gate, each paid with an EVM voucher (keyd, EIP-191, 64-byte
   `r‖s`, low S).
6. **Settle**: `settleTab` with a close signed EIP-191 by EVM-CI and seller 1's CloseAck: 0.003 CCD
   to seller 1's wallet, OnTime. Then seller 1's wallet closes the tab.
7. **Default**: tab F, on a one-minute cycle, gets three calls and is never paid. After the grace
   period the gate refuses calls (403 `past_due`). Once the bureau's settle window opens, seller 1's
   reporter sends `reportDefault` through the facilitator's relay with the buyer's own EVM-signed
   vouchers.
8. **Cure**: the buyer settles every receipted call of tab F (`DefaultCured`), `CI_OWNER`'s open
   defaults return to 0, and seller 1's wallet closes the tab.

Every buyer signature is checked in the key's scheme, both locally and from the `openTab`,
`settleTab` and `reportDefault` parameters on chain. The receipt logs name the line's whole key id
(`buyerKeyId`), which `opentab-receipts/v1` requires for a 33-byte key, and pass the verify kit's
offline rules. The record is `e2e/runs/<UTC date>-evm-line-<HHMMSS>Z.json` (`opentab-evidence/v1`,
`run.ci = true`, as the golden path writes it) with a `.md` companion, and `opentab verify demo`
must pass on it.

**When it can run.** The bureau `<13064,0>` must run the module of
`docs/deployments/verifiable-build.json` (`module.moduleRef`), and `docs/deployments/testnet.json`
must record that upgrade, because `verify demo` checks each bureau transaction's block against that
record. Both hold since the upgrade of 6 Dec 2026 to `ab406c91…d96d`; the first passing run is
`e2e/runs/2026-12-06-evm-line-052118Z`. Otherwise the dry run reports
`ready: false` with a `BLOCKER` that names both modules: a module without EVM keys (`1d75944d…0ab0`
and earlier) refuses them, so a run would fail at `openLine`.

```sh
pnpm exec tsx e2e/testnet/evm-line.ts             # dry run: reads only, signs and sends nothing on chain
pnpm exec tsx e2e/testnet/evm-line.ts --execute   # the run (real testnet transactions)
pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/<id>.json"
```

The dry run makes these checks:

- the testnet genesis;
- agent 1307 (Active, owner `CI_OWNER`, agentWallet `CI_WALLET`);
- CI seller 1, as `docs/deployments/testnet-ci.json` records it;
- the bureau's module, against the two records above;
- whether EVM-CI's key file exists (it is never opened);
- EVM-CI's CIS-8 binding and its line, when its public key is known (from the run state, or from
  the newest EVM line on chain);
- `CI_OWNER`'s flag and credentials, when a line must be opened;
- `CI_OWNER`'s open defaults. A Defaulted tab of the reused EVM line is cured by the run's cleanup
  step. Any other open default stops a run, even after its flag has run out: tab F's report would
  flag `CI_OWNER` again, and tab F's cure would leave the flag on while that default stays open. Cure
  it first; the golden path's cleanup step cures one left on line 0;
- whether each key file and keyd key a run reads exists, without opening it;
- each sender's balance.

It then makes a throwaway secp256k1 key in memory, never written or bound. With it, an in-process keyd
keyring signs the run's messages: the line's attestation and `openLine` parameter, an agreement, a
voucher, a receipt, a close and its ack, a ReportV1 and the CIS-8 proof. Each signature is checked
as the contract checks it, and no EVM signature may verify as an ed25519 one. Finally the node
dry-runs `registerExternalKey` from `CI_OWNER` with the throwaway key's proof (InvokeInstance,
read-only). The dry run exits 1 with `BLOCKER` notes when a run could not go ahead. It starts no
keyd, and it signs nothing with an account key or a real session key.

What one run sends. The first run sends 9 transactions: `registerExternalKey` and `openLine` (paid
by `CI_OWNER`); `openTab`, `settleTab` and `closeTab` for each tab (sponsored by `SPONSOR`); and
`reportDefault` (sent by the relay, `SPONSOR2`). Later runs reuse the binding and the line, so they
send 7. Each closed stale EVM line adds a `closeLine`. Each tab an earlier run left open adds a
`closeTab`, plus a cure `settleTab` when it is Defaulted.

| What | Cost and time |
|---|---|
| A bureau transaction | about 15 to 50 CCD in fees at testnet rates |
| `SPONSOR`'s fees | about 100 to 300 CCD a run |
| `CI_OWNER`'s fees | about 30 to 100 CCD, first run only |
| `SPONSOR2`'s fees | one report |
| `CI_WALLET` | moves 0.006 CCD to seller 1's wallet |
| Duration | about 15 minutes, mostly tab F's report window (one-minute cycle, the grace, then the bureau's 10-minute `settle_window_ms`) |

Before it sends anything, a run repeats the dry run's checks and stops on any blocker. A run that
stops after tab F's report cures the tab before it exits (`src/cure.ts`). If that cure fails too, tab F
stays Defaulted and `CI_OWNER` stays flagged. Seller 1 then refuses the handshakes of every line
`CI_OWNER` owns, the nightly's included (`owner_defaulted`), until the next `evm-line.ts --execute`
cures the tab in its cleanup step. For that reason, do not run it while the nightly or another
golden-path run is going.

The golden path counts the EVM line among agent 1307's CI lines. When it opens a new line of its
own (no usable recorded line, or `--renew-line`), it also closes the EVM line, and the next EVM run
opens another. If the EVM line still has open tabs at that point, the golden path stops. An EVM run
that finishes leaves no open tabs.

What `--execute` reads, always by path at runtime (the golden path's locations and overrides):

| What | Default location | Override |
|---|---|---|
| Wallet exports `CI_WALLET`, `SPONSOR`, `SPONSOR2` (relay) and `CI_SELLER1_WALLET`; `CI_OWNER` only to bind the key or open a line | `~/opentab-keys/<NAME>.export` | `OPENTAB_KEYS_DIR`, or `<NAME>_KEY_FILE` (`RELAY_KEY_FILE` for `SPONSOR2`) |
| keyd key `evm-ci` (created by the first `--execute`: 0600 in a 0700 directory; a keyd daemon serves it during the run, and the setup reads it by path only to sign the CIS-8 proof) | `~/.opentab/keyd-ci-evm` | `GP_EVM_KEY_DIR` |
| keyd key `ci-seller-1` | `~/.opentab/keyd-ci-sellers` | `GP_SELLER_KEY_DIR` |
| keyd key `ci-attestor` (only when a line must be opened) | `~/.opentab/keyd` | `GP_ATTESTOR_KEY_DIR` |
| Run state (public values only: the key id, binding and line transactions), keyd lane state, seller 1's receipt store for the EVM line, sockets | `~/.opentab/golden-path/evm-line/` | `GP_STATE_DIR` |

To start over with a new key, point `GP_EVM_KEY_DIR` at an empty directory. CIS-8 binds a key to one
account only, so a key bound elsewhere or revoked cannot be used again.

## Kill switch (local runs only)

`kill-switch.ts` proves the owner's kill switch, `closeLine`, end to end, CI accounts only and
CI-labelled. The nightly workflow does not run it.

1. **Line**: a fresh CI line from `CI_OWNER` for agent 1307. It pins `ci-probe`, as line 0 does, is
   attested by the CI attestor, and has these terms: 2 CCD, 1 CCD per seller, valid 3 hours. Three
   hours is less than the 6 hours the golden path wants left on a line, so no golden-path run ever
   takes it for its own.
2. **Tab**: a 1 CCD tab with CI seller 1, one-hour cycle. It is agreed over the handshake with a
   local tab-gate, and `CI_WALLET` opens it (sponsored).
3. **Three paid calls**, each 200 with a receipt.
4. **closeLine**, the way the web app's `/close/<lineId>` page sends it. The facilitator's
   `POST /sponsor/build` builds it and signs as sponsor. The web app's own `closeLine`
   (`apps/web/src/lib/closeLine.ts`) checks the build byte for byte. A key-file stand-in for Browser
   Wallet then signs it as `CI_OWNER` and sends it. The run checks that the chain logged
   `LineClosed`, that the line is Closed, and that the tab is still Active with a close request.
5. **The next paid call** must be refused with the answer `check_spend` now gives for the tab on
   chain. The run waits until the gate's finalized-block watcher has applied the closeLine block,
   then checks that the upstream API never sees the call and nothing is receipted. For an open tab
   on a closed line the answer is `403 tab_not_active` (`TabNotActive`, 1), not `line_not_active`:
   `check_spend` checks the tab, which now has a close request, before it checks the line.
6. **settleTab after the close**: the tab settles what was used (OnTime, acked by seller 1). Then
   seller 1's wallet closes the tab, and `CI_OWNER`'s open limits must be back where they were
   before the line.
7. **A new tab on the closed line**: the buyer SDK must refuse it before dialling
   (`line_not_active`). A hello sent anyway must get `403 line_not_active` from the gate.
8. **`opentab watch --owner <CI_OWNER>`** runs in a child process from the start. Its lines for the
   line and the tab, the `LineClosed` line included, go in the record.
9. **Verify**: `opentab verify tx <closeLine>`, `opentab verify settlement <settleTab>` and
   `opentab verify demo --bundle <record>` must all pass, run in-process with the CLI of this commit.

The record is `e2e/runs/<UTC date>-kill-switch-<HHMMSS>Z.json` (`opentab-evidence/v1`,
`run.ci = true`), with a `.md` companion that gives the exact refusal. The first passing run is
`e2e/runs/2026-12-06-kill-switch-165316Z`.

```sh
pnpm exec tsx e2e/testnet/kill-switch.ts             # dry run: reads only, signs and sends nothing
pnpm exec tsx e2e/testnet/kill-switch.ts --execute   # the run (real testnet transactions)
pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/<id>.json"
```

**What the dry run checks.** The testnet genesis. Whether a nightly-testnet run is going
(`gh run list`); one that is going, or a `gh` that cannot answer, is a blocker. Agent 1307, the
`ci-probe` key in CIS-8, and CI seller 1 as `docs/deployments/testnet-ci.json` records it.
`CI_OWNER`'s flag, open defaults and credentials. The id the next line gets. Whether each key file
and keyd key a run reads exists, without opening it. Each sender's balance. It exits 1 with
`BLOCKER` notes when a run could not go ahead. Before it sends anything, a run repeats these checks.

**Lines a run never closes.** It closes only the line its own `openLine` logged, and only if that
line is an Active CI line of agent 1307 and `CI_OWNER` with the run's terms. It never closes
lines 0, 3, 4 or 5, or any line the CI record names.

**A run that stops** settles and closes its tab and closes its own line in its cleanup step. If the
sponsored closeLine was never sent, `CI_OWNER` sends a plain `closeLine` instead. Every transaction
hash is noted as soon as it is known in `<GP_STATE_DIR>/kill-switch/<runId>.json` (public values
only).

**What one run sends.** Five transactions:

| Transaction | Paid by |
|---|---|
| `openLine` | `CI_OWNER` (about 50 CCD) |
| `openTab`, `closeLine`, `settleTab`, `closeTab` | sponsored by `SPONSOR` (about 30 to 70 CCD each) |

`CI_WALLET` moves 0.003 CCD to seller 1's wallet. A run takes about 2 minutes. It reads the same
files as the golden path, by path:

- the exports of `CI_OWNER`, `CI_WALLET`, `SPONSOR`, `SPONSOR2` and `CI_SELLER1_WALLET`. The
  facilitator needs `SPONSOR2`, its relay, to start; the run relays nothing.
- the keyd keys `ci-probe`, `ci-seller-1` and `ci-attestor`.

Its keyd lane state and seller 1's receipt store are kept under `<GP_STATE_DIR>/kill-switch/`.

## Handshake P1 checks in the golden path

Each run decides whether its local tab-gates run the handshake's P1 checks (`src/p1.ts`), with the
adapters the deployed gates use, each gate with adapters of its own. Once the CI buyer's badge is
valid (after the badge repair above), the gates check the buyer's badge on every handshake (each
gate's first check is cold and fetches the card from the web app), the line owners' credentials when
they outlast every line of the run, and the deployed rate limits (tab B's hello, relayed by seller
1's agent over A2A, goes through the same checks at gate 1); the gates' own-card check stays off,
because a local gate and its agent front answer on `http://127.0.0.1` URLs no registered card can
declare. While
the badge is not valid, the run falls back to the P0 handshake, as before, with one log line saying
so (`handshake P1 checks OFF at the CI tab-gates: ...`). The CI sellers' policy admits invalid
badges, so the badge check never refuses the CI buyer and the nightly stays green either way. The run
checks that rather than assuming it: it reads each of its sellers' policies from the bureau
(`sellerOf`) and keeps the badge check off unless every one admits invalid badges. It records what
the gates' checks found (the companion's "Handshake P1 checks" line, and "handshake P1 checks on" in
the record's label) and warns, without failing, if seller 1's check did not find the badge valid.
The dry run says which way a run would go; with no usable CI line yet, it says the credential check
would stay off, and the run decides again once it has opened the line.

## Run it locally

```sh
pnpm exec tsx e2e/testnet/golden-path.ts                        # dry run: read-only checks, sends nothing
pnpm exec tsx e2e/testnet/golden-path.ts --execute              # one run (real testnet transactions)
pnpm exec tsx e2e/testnet/golden-path.ts --execute --runs 2     # two in a row; the second reuses the setup
pnpm exec tsx e2e/testnet/golden-path.ts --execute --extended   # with every optional leg (local only)
pnpm exec tsx e2e/testnet/golden-path.ts --execute --legs drp   # with the named legs
pnpm exec tsx scripts/ci/check-explorer-links.ts --online
pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/<id>.json"
```

Without `--execute` it is a dry run. It checks that the node is testnet and that agent 1307 and its
session key are as recorded. It reports which sellers and line a run would reuse, and what it would
set up or clean up first (for the legs named by `--legs` or `--extended` too). Its notes say whether
the P1 checks would be on and that A2A and MCP will run (`A2A and MCP will run: tab B opens with
seller 1 over the handshake's A2A binding …`), after checking, without a service, that the agent
front's card makes `auto` pick A2A and that the `quote` tool is priced by the CI table. It sends
nothing, starts no keyd or service, reads no key file and writes nothing. It exits 1 in CI when a
run could not go ahead (CI never sets up).

What it reads, always by path at runtime. Nothing is copied into the repository:

| What | Default location | Override |
|---|---|---|
| Wallet exports `CI_OWNER`, `CI_WALLET`, `SPONSOR`, `SPONSOR2` (relay), `CI_SELLER1_WALLET`, `CI_SELLER2_WALLET` (only if tab cleanup needs it) | `~/opentab-keys/<NAME>.export` | `OPENTAB_KEYS_DIR`, or `<NAME>_KEY_FILE` (`RELAY_KEY_FILE` for `SPONSOR2`) |
| Setup only: `CI_SELLER_OWNER`, `CI_SELLER1_WALLET`, `CI_SELLER2_WALLET` exports | same | same |
| keyd key `ci-probe` (public key `059e1ce9…22c1`) | `~/.opentab/keyd-ci` | `GP_BUYER_KEY_DIR` |
| keyd keys `ci-seller-1`, `ci-seller-2` (created by the setup, 0600 in a 0700 directory) | `~/.opentab/keyd-ci-sellers` | `GP_SELLER_KEY_DIR` |
| keyd key `ci-attestor` (only when a line must be opened; started with `KEYD_CI_OWNERS=CI_OWNER`) | `~/.opentab/keyd` | `GP_ATTESTOR_KEY_DIR` |
| keyd lane state, onboarding plans (no secrets), sockets, per-run stores | `~/.opentab/golden-path` | `GP_STATE_DIR` |

`--renew-line` also reads the `CI_OWNER` export and the `ci-attestor` keyd key, as a run that opens
a line does.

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

The seven secrets are environment secrets in `testnet-nightly`, deployable from `main` only. The
workflow has three jobs: the gate (checks the secrets, and skips scheduled runs on the UTC dates 8
to 11 Dec 2026), the checks (installs and runs the CI line's validity check, the read-only live
suites and the local agents run, with no environment and no secret) and the golden path. Only the
gate and the golden path declare `environment: testnet-nightly`, so no other job sees the secrets,
and GitHub refuses a run of those jobs from any other branch. The golden-path job installs from
the frozen lockfile with `--ignore-scripts` and runs nothing else before the runner, so no
dependency's install script runs in the job that holds the keys. Unless all seven are set, the
gate job reports the nightly run as disabled and nothing else starts. `CI_OWNER_EXPORT_B64` is no
longer read: CI never opens a line.

| Secret (environment `testnet-nightly`) | Becomes | Needed for |
|---|---|---|
| `CI_WALLET_EXPORT_B64` | `CI_WALLET_KEY_FILE` | openTab, settleTab, the exact payment |
| `CI_KEYD_KEY_B64` | keyd key `ci-probe` | vouchers, closes, the handshake |
| `SPONSOR_EXPORT_B64` | `SPONSOR_KEY_FILE` | the facilitator's sponsor |
| `RELAY_EXPORT_B64` (`SPONSOR2`) | `RELAY_KEY_FILE` | the facilitator's relay (`reportDefault`) |
| `CI_SELLER1_WALLET_EXPORT_B64` | `CI_SELLER1_WALLET_KEY_FILE` | closeTab of the run's tabs |
| `CI_SELLER1_KEYD_KEY_B64`, `CI_SELLER2_KEYD_KEY_B64` | keyd keys `ci-seller-1`, `ci-seller-2` | the tab-gates' receipts, acks and ReportV1 |

### The other workflows that touch testnet

- `.github/workflows/verify-demo.yml`, every 6 hours and by hand: runs the published CLI as a
  visitor does, `npx -y @useopentab/cli@0.1.5 verify demo`, in an empty directory with no checkout
  and no secret, against the web app's evidence record and the public node. It fails when the
  command fails or takes more than 30 s, and writes the time in the job summary. Read-only.
- `.github/workflows/canary.yml`, started by hand only: one paid call to the hosted Meter on the CI
  line and a sponsored settleTab through the hosted facilitator, labelled CI. It spends testnet CCD
  (Meter's price from `CI_WALLET`, the settlement's fee from the hosted sponsor), reads two secrets
  of `testnet-nightly`, and shares the nightly's concurrency group. Its runner,
  `e2e/testnet/canary.ts`, does not exist yet: until it does, the workflow stops with an error before
  installing anything.
- `.github/workflows/images.yml`, on changes to the images: builds every generated image as Railway
  does and pushes none, then starts each Node image as root through the entrypoint and checks that
  the service runs as uid 1000 with the commit set, and that keyd, given a throwaway key the image
  itself generates, runs as uid 1001 and answers on its socket. It has not run yet.

## Duration and cost

A run takes about 15 minutes on a set-up chain. Most of that is waiting for the default's report
window: one 1-minute cycle, 6 s of grace, then the bureau's 10-minute `settle_window_ms`. Tab B
runs inside that wait, so it adds next to no time: its three transactions and eight calls take well
under a minute of the roughly ten-minute window; outside it, `verify demo` reads four more items (a
few seconds) and the new modules take about 0.2 s to import. The first run, which also sets up the
sellers and the line, takes a minute or two longer. On testnet a bureau transaction costs about 15
to 50 CCD in fees, at testnet rates; tab B's openTab, settleTab and closeTab add about 100 CCD of
SPONSOR's fees a run. The bundle records each fee, and who paid it, per transaction.

## Hosted records (not CI)

`src/hosted.ts` builds the other kind of record in `e2e/runs`: the hosted agents' own activity on
lines their owners opened with the production attestor, gathered after the fact from transaction
hashes. `scripts/evidence/hosted-bundle.ts <spec.json>` reads each listed transaction from the
public node (and the CCDVRA/CCDVAA anchors each openLine names, the tabs' and lines' views), then
writes `<date>-hosted-<HHMMSS>Z.json` (`run.ci = false`, label "HOSTED (not CI): …") and its
Markdown companion. It sends nothing. It refuses a line with `ci = true`, a failed transaction, or
a hash that is not finalized. It also refuses a record that touches an agent
`docs/deployments/testnet.json` marks `"staged": true` (a Lapse agent) unless the spec's name for it
says STAGED, and it names each team account `docs/provenance.md` marks STAGED as `<label> (STAGED)`.
Its counts are of receipted calls: a close voucher proves every receipted call, charged or at 0
(Meter's registry-fallback answers are receipted at 0), so where the record holds a tab's receipt
log, the companion splits that tab's charged calls from those receipted at 0. A spec's `burst`
names where the buyer ran (`from`, for example `the operator's machine`), and the label says so
next to the burst's figures. When the label would pass its 256 characters, the line and tab ids
give way to their counts, then drop out (the bundle lists them all). Records built before 29 Nov
2026 say "paid calls" for the same count, and their labels do not say where the burst ran. The
web app's `/evidence/latest.json` serves the
newest hosted record; the nightly workflow still verifies the newest golden-path default record.

`scout-burst.ts` makes the burst such a record can carry: Scout's identity, line 3 and wallet, from
the operator's machine, against the hosted Meter and facilitator (its header lists the steps).
Once its tab is open it always settles it: a burst that fails part-way still settles what was
receipted, and a failed settlement is tried again, up to four attempts, 15, 30 and 45 s apart. If
they all fail, it prints the command that settles and closes the tab from the keyd lane state the
run kept (`~/.opentab/scout-burst/<stamp>`). `--settle` writes no receipt log, and leaves the tab
open when that state holds no receipted call of it (the wrong directory):

```sh
pnpm exec tsx e2e/testnet/scout-burst.ts --settle <tabId> --state-dir ~/.opentab/scout-burst/<stamp>             # dry run
pnpm exec tsx e2e/testnet/scout-burst.ts --execute --settle <tabId> --state-dir ~/.opentab/scout-burst/<stamp>
```

```sh
pnpm exec tsx scripts/evidence/hosted-bundle.ts scripts/evidence/hosted-2026-11-25.json
pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/2026-11-25-hosted-203920Z.json"
```

## Tests

The runner's pure parts have unit tests: receipt logs from the wire, labels, the bundle, the curl
record, retries, the line and seller policy, key paths and the CI record, and for the optional legs
(`test/legs.test.ts`) the leg selection, their accounts and terms, seller 3's policy, the extra
lines, the record that keeps them, the close-withholding fetch, the Bureau's environment, the
DRP-1 case, the bundle expectations and the Markdown sections. `test/hosted.test.ts` covers the
hosted records: the anchors an openLine names, the calls each settlement proved (and none claimed
when a tab's settlements do not chain), the labels, the refusals, the STAGED checks, the split of
charged calls from those receipted at 0, and the Markdown companion. `test/summary.test.ts` covers
the golden-path companion's origin line (the GitHub run and commit, or the local commit) and its
note on what `verify demo` does not re-check, and `test/transports.test.ts` the origin in
`run.label`; `test/cure.test.ts` the cure of a default a stopped run left behind, the cleanup
step's failure when it cannot cure an earlier one, and the remedy both name;
`test/reporterLoop.test.ts` that stopping seller 1's reporter waits for a pass in flight and
starts none; `test/scoutBurst.test.ts` scout-burst's arguments and its retried settlement;
`test/setup.test.ts` also the `--renew-line` checks; `test/liveFacts.test.ts` what the live
rejection test expects from the facts it reads.

`test/rejections.live.test.ts` dry-runs bureau calls that must reject, against the public node
(`LIVE=1 pnpm --dir e2e/testnet test:live`; read-only, nothing signed with an account key, nothing
sent). It reads what its checks at the last finalized block depend on from that block (the status
and validity of the CI line `docs/deployments/testnet-ci.json` names, the standings the contract
reads for it, a Closed tab of its run record) and derives the expected code from them
(`src/liveFacts.ts`, tested by `test/liveFacts.test.ts`), so it does not go stale when line 0 runs
out, `--renew-line` replaces it, or a stopped nightly leaves the owner flagged. The buyer-signature
check (`BadSignature`) also runs at a block of its run record where line 0 was usable and its owner
not flagged, so it stays covered after line 0 runs out.

```sh
pnpm --dir e2e/testnet exec vitest run
pnpm --dir e2e/testnet typecheck
```

`test/notaryRepair.test.ts` covers the badge repair run's pure parts: its arguments and endpoints,
the card's file and URL, the offer and answer checks, the facilitator's answer to a placeholder
signature, the lost-payment rule, what a resumed run does next (it never pays twice for one repair),
the indexer's count, the state between phases and the record.
`test/evmLine.test.ts` covers the EVM line's parts: its arguments and exit codes, the module check,
the CIS-8 binding and line plans, the line's messages, the buyer signatures in the EVM key's scheme
(and the local signing check with a throwaway key), EVM-CI's key file in a temporary directory, the
run state, receipt logs that name the whole key id, the record, and the dry run against faked chain
reads.
`test/ciCards.test.ts` checks every committed CI card against the CI record's `buyerCard`, byte for
byte (that test is skipped until the repair run's phase 1 commits a card). `test/p1.test.ts` covers the P1 decision.

Tab B has three test files, and `test/keyd.test.ts` covers the retry its calls share with the others
(a keyd refusal made again, a timeout or any other error never). `test/transports.test.ts`: the
agent front's card (JSON-RPC at `/a2a/v1`, `handshakeBindings: ["a2a"]`, no HTTP handshake URL) and
what `auto` picks from it, the labels naming each tab's binding and calls over MCP (whole within 256
characters with long fees and ids), the run label, the companion's table and the dry run's note.
`test/wire.test.ts`: a tool call routed to the MCP connection and recorded with its body becomes a
receipt-log entry the verify kit accepts offline (and fails without the body), and the runner's own
receipt check names each fault. `test/tabB.test.ts` runs tab B end to end with the runner's parts on
e2e/local's fake bureau (only the chain is faked): the front before a real tab-gate with
`handshakeA2aUrl` and the `quote` tool, the buyer over A2A, the MCP host and proxy (one call refused
by keyd once, then made again and paid), every receipt checked, the log accepted offline, the
settlement of all 8 calls, and an HTTP hello at the front's origin refused `wrong_audience_url`.

`test/contractOps.test.ts` covers the contract-ops run's pure parts: its arguments, the stale-line
rules and preference, the standing after closeLine and pruneExpired, the raise it plans on the tab
openTab will create, the run id, the bundle and the Markdown companion.

`test/killSwitch.test.ts` covers the kill switch's parts:

- its arguments and exit codes;
- the lines a run never closes, and the check on the line it closes;
- the refusal derived from `check_spend`, and its match against the gate's answer;
- a voucher's `issued_at` from a payment header;
- the nightly check;
- the `opentab watch` lines of the run's line and tab;
- the readiness report and the run state;
- the bundle, label and companion;
- the key-file wallet's refusals;
- the dry run against faked chain reads.

Nothing in these tests talks to a chain. The live path is the runner itself.
