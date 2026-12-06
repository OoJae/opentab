# Runbook: the lapse drills

Two drills show a skipped tab end to end:

- **The STAGED refusal drill** (team agents only, everything labelled STAGED): Lapse-1 defaults on a
  Meter tab, the bureau flags its owner O3, and Lapse-3, O3's second agent on a line of its own, is
  refused by Meter with `403 owner_defaulted`. Then Lapse-1 cures and the flag ends. It needs no
  volunteer, only the owner's consent for Lapse-3's line.
- **The opt-in drill with volunteers** ([below](#the-opt-in-drill-with-volunteers)): a volunteer
  team's agent defaults and cures, with written consent. The STAGED drill is its dress rehearsal.

Every step below is a Railway variable change, a wait or a read. Nothing here asks anyone to run a
command that signs: the agents sign through their own keyd and wallets on Railway, and the owner
signs `openLine` in Browser Wallet.

## The STAGED refusal drill

| Agent | Token | Owner | Line | Railway service |
|---|---|---|---|---|
| Lapse-1 (STAGED) | 1497 | O3 `3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE` | 4 | `lapse` (`lapse.useopentab.com`) |
| Lapse-3 (STAGED) | 1513 | O3 | 5 (opened by the owner on 26 Nov) | `lapse-3` (no domain) |
| Meter | 1494 | O1 | seller, tab-gate `tab-gate-meter` reports defaults | `meter`, `tab-gate-meter` |

At T0 a line's standing key is its owner account, so Lapse-1's default flags O3, and every seller
that reads the bureau refuses any line of O3 while the flag lasts. O3p, the same person's fresh
account, has its own T0 standing and would not be refused; the drill does not claim that it is.

### What each mode does

`RUN_ON_START` makes `serve` run one command when the service starts (the hosted services have no
shell). It runs again on every restart, so each mode is safe to repeat:

| `RUN_ON_START` | `lapse` (Lapse-1) | `lapse-3` (Lapse-3) |
|---|---|---|
| `off` | serves its card and `GET /v1/status` | serves its card |
| `run` | with a `DRILL_ID` new to its state file: retires the old drill (only if it is cured, Closed, gone or never paid a call), opens a fresh tab with Meter, makes `SWITCH_AFTER_CALLS` paid calls, never settles. With the same `DRILL_ID`: re-attaches to that drill's tab and makes no call once the switch has tripped or the drill is cured. A `DRILL_ID` an earlier drill used is refused (`drill_id_used`) | refused (`probe_agent`) before anything is read or sent: a run would open a tab on line 5 and default it |
| `probe` | not used by this drill (on 25 Nov Lapse-1 probed itself as a fallback; it is refused the same way) | reads its line's standing; while O3 is flagged, runs the handshake with the seller `METER_URL` names (Meter unless set otherwise; Notary on 28 Nov), proposing at most 1 CCD, and records the refusal with the exchange it sent. While O3 is not flagged it sends nothing (a seller would open a real tab); with `PROBE_WAIT_MS` it waits for the flag first |
| `cure` | one sponsored `settleTab` on the drill's tab if it is Defaulted; otherwise reports `not_defaulted` and does nothing | not used |

Until this change, `run` on `lapse` re-attached to tab 31 from 25 Nov (cured, switch tripped) and
made no call, and `probe` on `lapse-3` required `ANTHROPIC_API_KEY` with the default
`LLM_PLANNER=on`. `lapse-3` may not hold that key (the topology lists it as optional, and its
Railway value was not checked), and without it the probe would have stopped the service at start.
Both are fixed; only `run` needs the key now.

The state on 26 Nov 2026, 18:23 UTC (read-only):

| | |
|---|---|
| Tab 31 | Active, cured 25 Nov 13:48 UTC (`82aeefd0…2bb33b`), limit 10 CCD, still open on line 4 |
| Line 4 | Active, 100 CCD, 25 CCD a seller, valid until 25 Dec 05:23 UTC, open tabs `[31]`: 15 CCD of room left with Meter |
| O3 | not flagged; open defaults 0, defaults 1, cures 1, open lines 2 |
| Line 5 (Lapse-3) | opened 26 Nov 18:03:30 UTC, `LineOpened` `a6f34107…98319fa` (block 51,328,788): buyer 1513, owner and standing key O3, T0, 100 CCD, 25 CCD a seller, session key `d04d2cdb…` (keyd's `lapse3`), valid until 25 Dec 21:27 UTC, Active, no open tabs |
| Lapse-1's state | tab 31, 6 calls, switch tripped, cured; no drill id |

### Timing

From Lapse-1's `openTab`, with the deployed settings:

| Instant | After openTab | Set by |
|---|---|---|
| Cycle 0 ends | 2 min | `DRILL_CYCLE_MS` (Lapse proposes it; Meter accepts 1 min to 24 h) |
| Grace ends: further calls get `403 past_due` | 2 min 12 s | tab-gate picks a tenth of the cycle |
| Report window opens | 12 min 12 s | the bureau's `settle_window_ms` (10 min), snapshotted at openTab |
| `DefaultReported` | 12 min 15 s to 12 min 45 s | Meter's reporter runs every 30 s (`REPORT_INTERVAL_MS`) |

On 25 Nov tab 31 opened at 13:32:20 and was reported at 13:45:02 (12 min 42 s). `DRILL_CYCLE_MS=60000`
on `lapse` (the minimum) brings the window to 11 min 6 s. The 10 minutes are the bureau's: an admin
`setParams` could shorten them, but it applies to every tab opened afterwards (Scout's and the
nightly's too), and the freeze forbids it from 8 Dec, so this drill does not ask for it. With three
redeploys the whole drill takes about 25 minutes.

Do not let the report land while the nightly testnet run is running: its local facilitator relays
through the same SPONSOR2 ([freeze.md](freeze.md)), and two relays race for its nonce. The
workflow's schedule says 03:17 UTC, but GitHub started it between about 11:20 and 14:00 UTC on
22–28 Nov 2026, so no fixed window is safe. Before step 1, and again before the report window opens,
check that none is running:

```sh
gh run list --workflow nightly-testnet.yml --status in_progress
```

Scheduled nightly runs skip the UTC dates 8 to 11 Dec 2026 by themselves; one started by hand still
runs.

### Settings the drill relies on

- `infra/railway/topology.ts` declares the drill's standing settings, so a rebuilt service runs as
  the live one: `TAB_LIMIT_MICROCCD=10000000` and `SWITCH_AFTER_CALLS=6` on `lapse`, and
  `TAB_LIMIT_MICROCCD=1000000` on `lapse-3`. `DRILL_ID` changes with every drill, so it is declared
  by name only (`operatorVariables` in `services.json`) and set by hand.
  `scripts/ops/railway-drift.ts` lists it when set and does not count it as drift. Variables a drill
  sets for a while (`PROBE_WAIT_MS`, `METER_QUERIES` on `lapse-3`) show as drift until step 5
  removes them.
- Every drill command refuses a `METER_SELLER_TOKEN` that is not one of the team's sellers:
  `DRILL_SELLER_TOKENS`, default `1494,1495` (Meter and Notary), so step 3 at Notary is allowed and
  a drill cannot be pointed at another team's seller by mistake.
- `KEYD_TIMEOUT_MS` (how long Lapse waits for its keyd) defaults to 60000 and cannot be set lower.
- `evidence.provableMicroCcd` in the run report counts as `reportDefault` does: per lane the larger
  of what the chain recorded and what the vouchers acknowledge, summed and capped at the settled
  total plus the limit, less the settled total, over the tab as read at the end of the run.

### Before the drill (once)

1. **Deploy** this commit or later to `lapse` and `lapse-3`, with `RUN_ON_START=off` on both.
   `https://lapse.useopentab.com/v1/status` then shows `"drillId": null` and `"pastDrills": []`, and
   `railway logs --service lapse` shows `[STAGED] drill settings ready for run` (a `warn` line
   `drill settings incomplete` names the missing variables, never their values).
   The state file (version 1) is read as version 2 and rewritten only when a drill command runs; after
   that, code older than this commit cannot read it, so do not roll `lapse` back past it.
2. **The owner opens Lapse-3's line** while O3 is not flagged (an `openLine` under a flagged owner
   finalizes rejected, `-7316 Flagged`). **Done on 26 Nov 2026**: line 5, `LineOpened`
   `a6f3410740a4c82d435de057b7ad527556a7d0f07ebcabe1e923e165e98319fa` at 18:03:30 UTC (see the state
   table above). For a future line it is the same Browser Wallet flow as lines 3 and 4: the consent
   URL from Lapse-3's onboarding, `https://app.useopentab.com/line/1513#p=…`, proved and signed with
   O3; the line id is the newest item of `https://index.useopentab.com/v1/bureau/events?kind=LineOpened`
   (follow `next`) with `buyerToken: "1513"`. Check: `https://index.useopentab.com/v1/bureau/lines/5`
   shows `view.buyerToken: "1513"`, `view.owner` and `view.standingKey` both `3Fw584…`,
   `view.status: "Active"`, `view.openTabs: []`.
3. **Give Lapse-3 its line** (redeploys `lapse-3`; `RUN_ON_START` stays `off`):
   ```sh
   railway variable set LINE_ID=5 --service lapse-3 --environment production --skip-deploys
   railway redeploy --service lapse-3 --yes
   ```
   `railway logs --service lapse-3` must then show `[STAGED] drill settings ready for probe`. Until
   now it said `drill settings incomplete for probe` with `"variables": ["LINE_ID"]`; any other name
   there (for example `AGENT_TOKEN`, which register-agents sets to 1513) must be set before the drill,
   or `RUN_ON_START=probe` will stop the service at start, in the middle of the drill.
   `TAB_LIMIT_MICROCCD` on `lapse-3` needs no change: the probe proposes at most 1 CCD whatever it
   says, so a tab that opened anyway would hold 1 CCD of line 5's 25 CCD with Meter.
4. **Preflight** (read-only: node reads and HTTPS GETs, no key), with the `DRILL_ID` you will set:
   ```sh
   pnpm --dir agents/lapse preflight --drill-id 2026-11-27
   ```
   Every check must say `ok`: Lapse-3's line exists and shares O3's standing key, O3 is not flagged,
   Meter would admit line 4 and it has room for two calls, Lapse-1's state opens a fresh tab under
   that `DRILL_ID` (one no earlier drill used), Lapse-3's line has room for the probe's 1 CCD (so it
   reaches Meter), O3's credentials outlast line 4 and Lapse-1's badge is valid. Without
   `--lapse3-line` the newest Active line of Lapse-3 is used (line 5); add `--json` for a record.
   Also check that `https://index.useopentab.com/healthz` and
   `https://meter.useopentab.com/healthz` answer 200: while the indexer is down Meter answers from
   the registry at charge 0, and free calls prove no default.

### The drill

Set every variable of a step with `--skip-deploys`, then redeploy once. "Check" lines are read-only.

**Step 1. Lapse-1 defaults** (`lapse`, about a minute after the redeploy)

```sh
railway variable set DRILL_ID=2026-11-27 SWITCH_AFTER_CALLS=6 RUN_ON_START=run --service lapse --environment production --skip-deploys
railway redeploy --service lapse --yes
```

Keep `LINE_ID=4` and `TAB_LIMIT_MICROCCD=10000000`. Lapse-1 reads tab 31, retires it into
`pastDrills`, opens a fresh tab with Meter (handshake, then one sponsored `openTab` from W_lapse1,
at 10 CCD), makes 6 paid calls (vouchers, no transaction), trips the switch and never settles.
`SWITCH_AFTER_CALLS` must be at least 2: a voucher acknowledges only the receipts before it, so the
seller can prove 5 of 6 calls (0.025 CCD at 0.005 CCD a call), and nothing from one call.

- Check: `railway logs --service lapse`, the line `[STAGED] run finished`: `"start": "renewed"`,
  `"retired": {"tabId": "31", …}`, `"tabId": "<tab>"`, `"calls": 6`, `"stoppedBy": "switch"`,
  `"evidence": {"provableMicroCcd": "25000", "defaultProvable": true}`, `"timingMismatches": []`,
  and `timeline.reportOpensAt`.
- Check: `https://lapse.useopentab.com/v1/status`: `"drillId": "2026-11-27"`, `"tabId": "<tab>"`,
  `"calls": 6`, `"switchTripped": true`, `"cureTx": null`, `pastDrills[0].tabId: "31"`.
- Check: `https://index.useopentab.com/v1/bureau/tabs/<tab>`: `view.status: "Active"`,
  `view.lineId: "4"`, `view.graceMs: "12000"`, `view.settleWindowMs: "600000"`, and a `TabOpened` event.
- Stop here if `defaultProvable` is false or the run failed (see [What can go wrong](#what-can-go-wrong)).

**Step 2. The default is reported** (no change; 12 to 13 minutes after `openTab`)

From `timeline.reportOpensAt`, Meter's tab-gate relays `reportDefault` through the facilitator.

- Check: `https://index.useopentab.com/v1/bureau/tabs/<tab>`: `view.status: "Defaulted"`,
  `view.reportedTotal: "25000"`, and a `DefaultReported` event (`txHash`, `data.evidenceHash`).
- Check: `https://index.useopentab.com/v1/standing/3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE`:
  `flagUntil` about 24 h after the report, `counters.openDefaults: "1"`; `…/explain` says "Flagged until".
- Check: `pnpm --dir agents/lapse preflight --phase probe`: every check ok, including
  `lapse3-refused-owner-defaulted: lineSpendDecision: OwnerDefaulted (Meter answers 403 owner_defaulted)`.

**Step 3. Lapse-3 is refused** (`lapse-3`; one handshake once the service is up, nothing goes on chain)

```sh
railway variable set RUN_ON_START=probe --service lapse-3 --environment production --skip-deploys
railway redeploy --service lapse-3 --yes
```

- Check: `railway logs --service lapse-3`, the line `[STAGED] probe finished`:
  `"verdict": "owner_defaulted"`, `"bySeller": true`, `"code": "seller_rejected"`,
  `"remoteStatus": 403`, `"remoteCode": "owner_defaulted"`,
  `"remoteMessage": "the line owner has an unpaid tab reported on chain"`, `"ownerFlagUntil"`. Meter's
  body was `{"error":"owner_defaulted","message":"the line owner has an unpaid tab reported on chain"}`
  (tab-gate sends no `explain` link).
- Check: `https://index.useopentab.com/v1/bureau/lines/5`: `view.openTabs: []`.

**Step 3, at a second seller and armed before the report** (Notary's public gate, as on 28 Nov)

The probe can dial any seller that reads the bureau, and can wait for the flag, so that it is
refused within seconds of `DefaultReported` instead of after a redeploy. Set this on `lapse-3`
before step 1 and redeploy it; it waits, reading the standing every `PROBE_POLL_MS` (default 2 s):

```sh
railway variable set METER_URL=https://notary.useopentab.com METER_SELLER_TOKEN=1495 \
  'METER_QUERIES=[{"id":"lint-bulk","method":"POST","path":"/v1/lint/bulk","description":"Notary detailed lint (the offer only)"}]' \
  PROBE_WAIT_MS=1800000 RUN_ON_START=probe --service lapse-3 --environment production --skip-deploys
railway redeploy --service lapse-3 --yes
```

- Notary prices only `POST /v1/lint/bulk`, so the query names `"method": "POST"`: the probe asks for
  the offer by POST with `{}`, and tab-gate answers 402 before it reads the body. `run` refuses a
  POST query; Lapse-3 never runs one.
- Check: `[STAGED] waiting for the line owner to be flagged` (`waitMs`, `pollMs`), then, after the
  report, `[STAGED] probe finished` with `"flagSeenAt"`, `"waitedMs"` and `"exchange"`: the URL
  dialled (`https://notary.useopentab.com/.well-known/ccd-tab/handshake`), the answer's time,
  status and body, the signed hello as sent and a `curl` of it. Sent again, the hello is refused as
  a replay while fresh and as expired after (30 s): the curl shows what was sent, it does not
  reproduce the refusal later.
- Meter and Notary have the same owner (O1): the refusal is by a second seller agent, gate service
  and session key, not by a second operator.
- After the drill, set `lapse-3` back to Meter (`METER_URL`, `METER_SELLER_TOKEN`) and remove
  `METER_QUERIES` and `PROBE_WAIT_MS`, as step 5 does.

**Step 4. Lapse-1 cures** (`lapse`, about a minute after the redeploy)

```sh
railway variable set RUN_ON_START=cure --service lapse --environment production --skip-deploys
railway redeploy --service lapse --yes
```

Lapse-1 re-attaches to the tab and sends one sponsored `settleTab` from W_lapse1 for everything
receipted (0.03 CCD), forwarded to Meter's agentWallet.

- Check: `railway logs --service lapse`, `[STAGED] cure finished`: `"cured": true`, `"txHash"`,
  `"statusAfter": "Active"`.
- Check: `https://index.useopentab.com/v1/bureau/tabs/<tab>`: `view.status: "Active"`, `view.curedAt`
  set, `TabSettled` and `DefaultCured` with the same `txHash`.
- Check: the standing URL above: `flagUntil: null`, `counters.openDefaults: "0"`, `counters.cures`
  one more; `…/explain` says "Not flagged."
- Check: `opentab verify tx <cure>` and `opentab verify settlement <cure>` pass, and
  `pnpm --dir agents/lapse preflight --phase cured` says every check ok.

**Step 5. Both services back to `off`**

```sh
railway variable set RUN_ON_START=off --service lapse --environment production --skip-deploys
railway redeploy --service lapse --yes
railway variable set RUN_ON_START=off --service lapse-3 --environment production --skip-deploys
railway redeploy --service lapse-3 --yes
```

Keep `DRILL_ID`: with it, a `RUN_ON_START=run` set by mistake re-attaches to the cured tab and makes
no call (a cured drill never pays again, even one that stopped before its switch). The next drill
names a `DRILL_ID` no earlier drill used.

### What to record

For the decisions log and the evidence bundle, labelled STAGED:

- Lapse-3's line: the `LineOpened` transaction and line id.
- The drill id, the tab id and its `TabOpened` transaction; the run report (calls, `evidence`, timeline).
- The `DefaultReported` transaction, its `evidenceHash`, and O3's `flagUntil`.
- The probe's report line from `lapse-3`'s logs with its timestamp: the verdict, `403`,
  `owner_defaulted` and the message (the 403 body).
- The cure transaction (`TabSettled` and `DefaultCured`), and the `opentab verify` results.

### What can go wrong

| What you see | Why | What to do |
|---|---|---|
| `run failed` with `seller_rejected` seconds after a redeploy (the edge logs the handshake `503` after about 5 s) | Meter's gate fetches the buyer's card from the public domain for the badge check, and the domain does not route to a new `lapse` container for some seconds after it starts (a service with a volume stops the old one first). Seen on 26 Nov 2026 at 19:07 UTC. | Since then `serve` waits, up to 2 minutes, until its pinned card answers twice in a row at its public URL before a drill command runs (log `own card served at its public URL`); if it never does, it logs a warning and runs anyway. Nothing was sent: the drill's state keeps its `DRILL_ID` with no tab, so redeploy `lapse` (still `RUN_ON_START=run`) and the next start opens the tab. |
| Preflight: `lapse3-line` fails | the owner has not opened Lapse-3's line, or the line is not O3's | step 2 of [Before the drill](#before-the-drill-once); the line must be O3's, not O3p's |
| Preflight: `owner-not-flagged` fails | an earlier default is still open or flagged | cure it first; Meter would refuse Lapse-1 itself, and the owner's openLine would be refused |
| Preflight: `lapse1-state-opens-fresh-tab` fails | no `--drill-id`, the same id as the state's, an id an earlier drill used (`already ran`), or the previous drill is unfinished | name an id no drill used; cure a Defaulted tab first; wait for a pending report |
| Preflight: `lapse1-room` fails with `no_room` | the open drill tabs fill Meter's 25 CCD on line 4 (10 CCD each) | close an old cured tab first (Meter's `closeTab`, one transaction, the lead's decision) |
| Log `a new drill cannot start: drill … already ran` (`drill_id_used`) | `DRILL_ID` names a drill in `pastDrills` | set a new id; nothing was read or sent |
| Log `Lapse-3 only probes` (`probe_agent`) on `lapse-3` | `RUN_ON_START=run` on `lapse-3` | set `RUN_ON_START=off` (or `probe`) and redeploy; nothing was read or sent |
| Log `a new drill cannot start: … is Defaulted` | the previous drill was never cured | `RUN_ON_START=cure` (the refused run left the state on the old tab, so the cure pays it), then step 1 again |
| Log `a new drill cannot start: … neither cured nor reported` | the previous drill's report has not landed | wait for `DefaultReported` and cure it. If it can never be reported (fewer than two charged calls), point `STATE_FILE` at a new file, for example `/data/lapse-state-2.json`, and say so in the decisions log: the old tab stays open with its unpaid receipts |
| Run report `evidence.defaultProvable: false` | one answered call, or Meter answered at charge 0 (indexer down) | no default will come; the same as the line above |
| Run fails with `no_room`, `chain_unavailable`, `seller_rejected` | room, a node read, or a Meter refusal (for example `rate_limited`) | read the error code in the log. Before `railway redeploy --service lapse --yes` (which retries with the same `DRILL_ID`), check that `https://index.useopentab.com/v1/bureau/lines/4` lists no open tab that the status page does not name (next row) |
| `view.openTabs` on line 4 lists a tab that `https://lapse.useopentab.com/v1/status` does not name (`tabId: null` under the new `DRILL_ID`) | `openTab` landed on chain but the client failed before Lapse saved the tab id. Lapse cannot see that tab, so the next start opens another | the stray tab holds no voucher, so nothing on it can be reported; it holds 10 CCD of Meter's 25 CCD on line 4. The redeploy opens the drill's tab at the room left (5 CCD is enough). Record the stray tab id; closing it is the lead's decision (Meter's `closeTab`) |
| No `DefaultReported` a minute after `reportOpensAt` | Meter's reporter, the facilitator relay or SPONSOR2's float | `railway logs --service tab-gate-meter` (reporter lines), the facilitator's logs; never in the nightly's window |
| Probe `verdict: "owner_not_flagged"` | the probe ran before the report landed, or after the cure | wait for step 2's checks, then `railway redeploy --service lapse-3 --yes` |
| Probe `verdict: "stopped_before_seller"` | the buyer client stopped it: `no_room` on Lapse-3's line, `key_mismatch` (the line pins another key than keyd's `lapse3`), `chain_unavailable`, `card_unavailable` | fix the cause; redeploy `lapse-3` |
| Probe `verdict: "seller_refused_other"` | Meter refused for another reason (`rate_limited`, `chain_unavailable`) | redeploy `lapse-3` after a minute |
| Probe `verdict: "opened"` | Meter opened a tab: it does not read the bureau, or the flag ended in between | stop. The tab is recorded as `probeTabId` and no further probe runs; nothing is owed on it, and it holds at most 1 CCD of line 5's room. Review tab-gate before anything else |
| Log `[STAGED] run failed`, `probe failed` or `cure failed` with an `error` code, and no report | a node read, the facilitator or a setting failed before the command could report (`line_not_found` for a wrong `LINE_ID`) | fix what the code names; redeploying the service runs the command again, safely |
| Cure `reason: "not_defaulted"` | the cure ran before the report | wait for step 2, then redeploy `lapse` |
| Cure fails with a facilitator error | the per-owner sponsorship budget or the float | read the code; redeploy `lapse` to retry |

### After the drill

The drill's tab stays open on line 4, Active with nothing owed, as tab 31 does. Each counts 10 CCD
against Meter's 25 CCD per-seller maximum on line 4: after this drill 5 CCD are left, enough for one
more drill (Lapse-1 opens at the room left, 1,000 calls at 0.005 CCD); the one after needs an old tab
closed. Lapse-3's line stays open with no tab.

## The opt-in drill with volunteers

The drill shows a skipped tab end to end with a real party that is not on the team: a volunteer
team's agent pays Meter with vouchers, stops paying, is proven in default on chain from its own
vouchers, is refused by every seller that reads the bureau, and then cures. The STAGED refusal drill
above runs first as the dress rehearsal.

**Never flag anyone who has not agreed in writing.** A drill tab is opened only by an agent whose
owner has signed the consent below for that owner account and that agent token. No drill step is
ever run against an account without it, and consent can be withdrawn at any time before the report
window opens (then the volunteer settles at once and nothing is reported).

### What the volunteer must understand (put this in the consent)

- A `DefaultReported` event naming their tab will be on Concordium testnet permanently. Chain
  history is permanent; the flag stops affecting decisions 24 hours after the last default report
  (the bureau's `flag_ttl_ms`), or at once when they cure.
- While the flag is in effect, every seller that reads the bureau refuses new credit for that owner
  account (and, for a T1/T2 line, that verified subject). Exact pay-as-you-go payments stay possible.
- Their owner account and agent token appear as transaction senders and in the event's tab; the
  bureau's events carry ids, counters, flags and unkeyed hashes of bytes that are public on chain,
  and never the keyed standing key of a T1/T2 line. No directly identifying data goes on chain.
- They cure by settling the Defaulted tab (one `settleTab`, which forwards the CCD to Meter's
  wallet). If they cannot, they may request a human review ([`review.md`](review.md)); a decision
  that changes the record is an admin `resolveDefault` or `clearFlag`, whose only trace on chain is
  the SHA-256 of the written decision. The decision itself stays off chain.
- The drill is testnet only; testnet identities are test-grade; no real money moves.
- They may withdraw at any time before the report window opens.

### Consent (written, before anything else)

Ask each volunteer to send, from the address they use with the team, a message stating:

> I agree that my agent `<token>` under owner account `<address>` takes part in the OpenTab lapse
> drill on Concordium testnet on `<date>`: it will stop paying a Meter tab so that the default is
> reported on chain and my owner account is flagged until I cure it or the flag expires. I
> understand that the chain history is permanent. I may withdraw before the report window opens.

Keep the signed messages outside the repository (they hold contact details). The repository records
only what the volunteer agrees to publish: the owner account, the agent token and the consent date,
labelled "opt-in drill". Volunteer accounts are external accounts (they are not in
`docs/provenance.md`); drill transactions are reported as "opt-in drill" wherever metrics or the
evidence bundle list them.

### Preconditions

1. **Timing.** As in the STAGED drill: Meter's tab-gate gives a tenth of the proposed cycle as
   grace, and the bureau's 10 min settle window applies, so a 2 min cycle is reportable 12 min 12 s
   after `openTab`.
2. **Meter** is up behind tab-gate, registered as a seller, and its reporter runs
   (`REPORT_INTERVAL_MS`). A **second seller that reads the bureau** (or a second tab-gate) is up to
   show the refusal.
3. **Facilitator** sponsor and relay accounts are funded.
4. **The STAGED refusal drill** above has passed.

### The drill

For each volunteer with written consent:

1. Confirm the consent names this owner account and agent token, and the date.
2. The volunteer's owner has an open line (their own V1 eligibility proof and signature).
3. The volunteer's agent opens a tab with Meter proposing `cycleMs = 120000` and a small limit
   (at most 20 CCD), makes at least two paid calls (one call proves nothing), and does not settle.
4. Watch the timeline: `403 past_due` after the grace period; `DefaultReported` after the report
   window. Record the transaction hash.
5. Show the refusal at the second seller (`403 owner_defaulted` on a new handshake;
   `check_spend` answers NoGo `OwnerDefaulted`).
6. The volunteer cures with one `settleTab` on the Defaulted tab. Record the `DefaultCured`
   transaction. If they cannot pay, open a human review instead; never clear or resolve without one.
7. Publish the drill's transaction hashes in the evidence bundle, labelled "opt-in drill", with the
   volunteer's agreed details only.

### Stop conditions

- A volunteer withdraws before the report window: they settle at once; nothing is reported.
- A tab opened without matching written consent: settle it on the volunteer's behalf only if they
  ask; otherwise ask the Meter operator to close the tab from the seller side (which gives up the
  claim) before the report window opens.
- Anything unexpected on chain (wrong tab, wrong account): stop the drill and review before any
  further step; operator powers are used only after human review and are published with their
  evidence hash.
