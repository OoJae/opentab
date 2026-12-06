# @opentab/agent-lapse (STAGED)

Lapse-1, Lapse-2 and Lapse-3 are **STAGED**: team-owned demo agents for the "skip a tab" beat, labelled
STAGED in their card name and description, in every log line (`staged: true`, `label: "STAGED"`,
message prefix `[STAGED]`) and in every report they print. They do nothing beyond the demo.

- **Lapse-1** (owner `O3`, wallet `W_lapse1`) opens a tab with Meter on a compressed cycle and buys
  Meter data about its own badge, one voucher per call (zero chain transactions per call). A
  minimal claude-opus-5-5 loop at effort `low` picks which menu item to buy next (structured
  output: menu ids only); a **deterministic switch** lets exactly `SWITCH_AFTER_CALLS` (default 120)
  paid calls through and then stops it paying for good. It never settles in a run. Meter's
  tab-gate then answers `403 past_due` after the grace period and proves the default on chain
  (`reportDefault` → `DefaultReported`) once the report window opens. Later `lapse cure` pays the
  Defaulted tab with one sponsored `settleTab` (`DefaultCured`).
- **Lapse-3** (owner `O3`, Lapse-1's owner, wallet `W_lapse3`) runs `lapse probe`: it tries to open
  a tab on a line of its own, and a seller that reads the bureau refuses it (`403 owner_defaulted`)
  while `O3` is flagged. At T0 standing is keyed to the owner account, so a default follows the
  owner to its other agents. It runs as its own Railway service, `lapse-3`, with no domain; `lapse`
  serves its card.
- **Lapse-2** (owner `O3p`, the same person's fresh account, wallet `W_lapse2`) sits under a
  separate T0 standing key, so Lapse-1's default does not refuse it. Only the unique tier (T1, one
  standing per identity document) would, and then the owner's own `openLine` is refused first, in
  the owner's wallet flow (outside this agent).

The model holds no key and has no tool: deterministic code builds each URL from the menu, signs
through keyd, pays with the tab and enforces the switch. Seller answers reach the model only as
quoted untrusted data. Without `ANTHROPIC_API_KEY` (`LLM_PLANNER=off`) Lapse follows the menu order.

## Commands

```sh
lapse serve   # card, A2A `lapse-status`, GET /v1/status; with RUN_ON_START=run|cure|probe it also runs that once
lapse run     # open (or re-attach to) the drill's tab, buy until the switch trips, never settle
lapse cure    # one settleTab on the Defaulted tab (through: 'current'); records the transaction
lapse probe   # Lapse-3: while its owner is flagged, try to open a tab and record the refusal
# from the repo: pnpm --dir agents/lapse start run   (bin: bin/lapse.mjs)
pnpm --dir agents/lapse preflight [--phase start|probe|cured] [--drill-id <id>]   # read-only drill checks
```

Reports are JSON, labelled STAGED. `run`: the drill id, how it got its tab (`opened`, `attached`,
`renewed` with the `retired` drill), tab id, calls (never above the switch), answered and refused
calls, `stoppedBy` (`switch`, `seller_refused`, `error`, `aborted`), `settled: false`,
receipted/settled/outstanding microCCD, `evidence` (what a default report from this run's answered
calls proves, less what is settled, and whether that is a default at all), the drill timeline (cycle end, grace end,
report window opening) and any timing the opened tab does not have. `cure`: `cured`, the settleTab
transaction, amount, status before and after. `probe`: a `verdict`: `owner_defaulted` (the seller's
handshake answered 403 `owner_defaulted`, the evidence the probe is after, with the seller's
message), `seller_refused_other`, `stopped_before_seller` (the buyer client's own checks such as
`no_room`, the chain or the facilitator: no evidence either way), `opened` (the tab id and limit),
or, with nothing sent, `owner_not_flagged` or `probe_tab_held`.

The state file (`STATE_FILE`, owner-only JSON, replaced atomically, version 2; a version 1 file is
read and upgraded) belongs to one drill: its `DRILL_ID`, tab id, call count, whether the switch has
tripped and the cure transaction, plus a tab a probe opened and the earlier drills. Each call is
counted on disk before it is made, so neither a crash nor a restart can let call N + 1 through, and
a tripped switch stays tripped.

## Drills

A drill is named by `DRILL_ID`. `run` with the state's id (or none) re-attaches to that drill's tab,
so a restart, or a `RUN_ON_START=run` left in place, does not open a second tab, and pays nothing once
the switch has tripped or the drill is cured (a cure marks the drill finished even when it stopped
short of its switch). A new id retires the state's drill into its `past` and opens a fresh tab, but
only once the old drill can no longer flag the owner: its tab is cured, Closed or gone, or no paid
call was ever started on it. A Defaulted tab must be cured first (`previous_drill_defaulted`), a tab
with paid calls that is neither reported nor cured is waited for (`previous_drill_unfinished`), and an
id an earlier drill used is refused (`drill_id_used`). The new drill is saved before its tab is
opened, so a failed open is retried by the next start. The one gap: an `openTab` that lands on chain
while the client fails before returning leaves the drill without a tab id, and the next start opens
another tab (the stray one holds no voucher, so nothing on it can be reported). Lapse-3 refuses
`run` (`probe_agent`): it only probes.

The seller proves a default from the buyer's own vouchers, and a voucher states the cumulative of the
receipts before it on its lane: the proof is what each lane's last answered voucher acknowledges, and
one call proves nothing. `SWITCH_AFTER_CALLS` is therefore at least 2, and a run whose answered calls
prove nothing (one call, or answers at charge 0) logs an error. The report's `provableMicroCcd`
counts as the contract's `reportDefault` does (`@opentab/seller`'s `provenTotal`), over the tab read
again on chain at the end of the run: per lane the larger of the recorded cumulative and the
acknowledged one, summed over every lane, capped at settled + limit, less what is settled. So a
lane settled in an earlier cycle still counts on an attached or renewed tab.

A probe dials only when it can show something: it reads its line's standing first and sends nothing
while the owner is not flagged (a seller would open a real tab). It proposes at most 1 CCD whatever
`TAB_LIMIT_MICROCCD` says, so a tab it opens anyway (a cure landing in between, or a seller that does
not read the bureau) holds little of the line's room; such a tab is recorded (`probeTabId`) and no
further probe runs while it is held.

The procedure, with the Railway variables for each step, is
[`docs/runbooks/lapse-drill.md`](../../docs/runbooks/lapse-drill.md).

## Drill timing

Lapse proposes the cycle (`DRILL_CYCLE_MS`, default 2 min) in the handshake; the other two timings
are not Lapse's to set:

- **grace** is chosen by the seller's handshake responder: tab-gate gives a tenth of the cycle
  (12 s for 2 min).
- **settle window** is the bureau's `Config.settle_window_ms` when the tab is opened: 600 000 ms
  (10 min) on the deployed `<13064,0>`. A shorter window needs an admin `setParams`, which applies to
  every tab opened afterwards.

`DRILL_GRACE_MS` and `DRILL_SETTLE_WINDOW_MS` default to those values (a tenth of the cycle, 10 min),
validated against what `tab_bureau` accepts (1 min ≤ cycle ≤ 366 days, grace ≤ cycle, 1 min ≤ settle
window ≤ 7 days). The `run` report computes the real timeline from the opened tab and lists any timing
that differs: with the deployed settings the default becomes reportable 2 min + 12 s + 10 min after
`openTab` (11 min 6 s with `DRILL_CYCLE_MS=60000`, the shortest cycle Meter accepts).

## Configuration

| Variable | |
|---|---|
| `LAPSE_AGENT` | `Lapse-1` (default), `Lapse-2` or `Lapse-3` |
| `PORT`, `PUBLIC_BASE_URL` | listener and https origin (card URLs) |
| `BUREAU` | default `<13064,0>` |
| `STATE_FILE` | default `/data/lapse-state.json` |
| `BADGE_PARAMS` | JSON badge block from `build_agent_badge` |
| `RUN_ON_START` | `off` (default), `run`, `cure` or `probe`: the command `serve` runs once at start. With `off`, `serve` logs whether the drill settings are complete |
| `DRILL_ID` | names the drill; a value new to the state file starts a new drill (see Drills) |
| `METER_URL`, `METER_SELLER_TOKEN` | Meter's origin and token (the offer must name it). A drill leaves its tab unpaid, so the token must be one of the team's sellers: Meter (1494) or Notary (1495) by default |
| `DRILL_SELLER_TOKENS` | the team's seller tokens a drill may target, comma-separated (default `1494,1495`); set it only where the team's sellers are registered under other tokens |
| `METER_QUERIES` | optional JSON menu `[{ id, path, description }]` (`{token}` placeholder); default `/v1/agents/{token}`, `/wallet-history`, `/badge` |
| `AGENT_TOKEN`, `LINE_ID` | Lapse's own CIS-8004 token and credit line |
| `FACILITATOR_URL` | the facilitator (openTab, settleTab) |
| `KEYD_SOCKET`, `KEYD_BUYER_KEY` | keyd holds the line's session key (default name `buyer`) |
| `KEYD_TIMEOUT_MS` | per keyd request, default and minimum 60 000: above keyd's worst case of about 45 s, so a slow answer is not given up on while keyd commits it |
| `WALLET_KEY_FILE` | the agent wallet's key export, loaded by path at runtime (outside the repo) |
| `GRPC_HOST`, `GRPC_PORT` | testnet node |
| `SWITCH_AFTER_CALLS` | default 120, at least 2 |
| `CALL_INTERVAL_MS` | default 1000 |
| `TAB_LIMIT_MICROCCD`, `MAX_LANES` | default 200 CCD (a probe proposes at most 1 CCD), 4 lanes |
| `DRILL_CYCLE_MS`, `DRILL_GRACE_MS`, `DRILL_SETTLE_WINDOW_MS` | default 120 000, a tenth of the cycle, 600 000 |
| `LLM_PLANNER` | `on` (default; `run` then needs `ANTHROPIC_API_KEY`; `cure` and `probe` never do) or `off` |
| `HANDSHAKE_SELLER_CHECKS` | `on` (default): before a tab is opened, Meter's badge recomputes valid and its card at agent_uri hashes to the on-chain metadata_hash and declares the handshake URL; `off` skips both |
| `LOG_LEVEL` | default `info` |

## Run

```sh
pnpm --dir agents/lapse exec vitest run
pnpm --dir agents/lapse typecheck
docker build -f agents/lapse/Dockerfile -t opentab-lapse .
LIVE_LLM=1 pnpm --dir agents/lapse exec vitest run test/live.test.ts   # real API, a few cents
```

## Mocked vs live

Tests drive the run, the switch, the drills, the cure and the probe through a fake tab (the
`LapseTab` port that @opentab/client's `Tab` implements), a fake chain port (tabs and the line's
standing), agent-kit's `FakeClaudeClient`, and a fake `OpenTabClient` for the adapter; the preflight
runs over fake reads of the 26 Nov testnet state. Nothing calls the chain, keyd or the API. The
preflight script itself (`scripts/preflight.ts`) makes live reads only: testnet node views and
HTTPS GETs.

## Proven on testnet (as of 29 Nov 2026)

The STAGED refusal drill of 28 Nov 2026, in
[`e2e/runs/2026-11-28-hosted-211449Z.md`](../../e2e/runs/2026-11-28-hosted-211449Z.md):

- Lapse-1 opened tab 47 with Meter on line 4
  ([cf8ae148…](https://ccdexplorer.io/testnet/transaction/cf8ae148394074643842a71b01115dcf43bcf2728c650fdcbfa552e00817112a)),
  paid 6 calls and stopped; Meter's gate proved the default from its vouchers
  ([fc24fa47…](https://ccdexplorer.io/testnet/transaction/fc24fa47f7da2df9b8f2531f1afc71a1137f640928e117bb728ac31f2e936777)).
- Lapse-3, armed before the report, was refused by Notary's gate with `403 owner_defaulted` 4.6 s
  after the block of `DefaultReported`.
- Lapse-1 cured with one `settleTab`
  ([7486c59f…](https://ccdexplorer.io/testnet/transaction/7486c59fdedd0dc0ca93a1cbe7dc3e2d149721fc0a0e26c7a925506e919a3e62)).

Still open: the opt-in drill with a volunteer team (`docs/runbooks/lapse-drill.md`) has not run.
