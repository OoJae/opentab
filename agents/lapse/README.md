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
lapse serve   # card, A2A `lapse-status`, GET /v1/status; with RUN_ON_START=run it also runs
lapse run     # open (or re-attach to) the tab, buy until the switch trips, never settle
lapse cure    # one settleTab on the Defaulted tab (through: 'current'); records the transaction
lapse probe   # Lapse-3: try to open a tab and record the refusal
# from the repo: pnpm --dir agents/lapse start run   (bin: bin/lapse.mjs)
```

Reports are JSON, labelled STAGED. `run`: tab id, calls (never above the switch), answered and
refused calls, `stoppedBy` (`switch`, `seller_refused`, `error`, `aborted`), `settled: false`,
receipted/settled/outstanding microCCD, the drill timeline (cycle end, grace end, report window
opening) and any timing the opened tab does not have. `cure`: `cured`, the settleTab transaction,
amount, status before and after. `probe`: `refused` (the tab did not open), `bySeller` (the
seller's handshake answered with the refusal, the evidence the probe is after; `false` when the tab
stopped before or after the seller, in the buyer client's own checks such as `no_room` or
`line_full`, the chain or the facilitator), the code and the remote status and code; or, when the
tab opened, its id and its limit (the client opens at most at the room the line leaves for Meter).

The state file (`STATE_FILE`, owner-only JSON, replaced atomically) holds the tab id, the call
count, whether the switch has tripped and the cure transaction. Each call is counted on disk before
it is made, so neither a crash nor a restart can let call N + 1 through, and a tripped switch stays
tripped.

## Drill timing

The compressed cycle is 2 min, with 1 min grace and a 1 min settle window (`DRILL_*`, validated
against what `tab_bureau` accepts: 1 min ≤ cycle ≤ 366 days, grace ≤ cycle, 1 min ≤ settle
window ≤ 7 days). Lapse proposes the cycle in the handshake; the other two are not Lapse's to set:

- **grace** is chosen by the seller's handshake responder. tab-gate uses the responder default, a
  tenth of the cycle (12 s for 2 min), unless it is configured for 60 s.
- **settle window** is the bureau's `Config.settle_window_ms` when the tab is opened. The deployed
  `<13064,0>` has 600 000 ms (10 min), so a 1 min window needs an admin `setParams` first (it
  applies to tabs opened afterwards).

The `run` report lists every mismatch and computes the real timeline from the opened tab. With the
deployed settings the default becomes reportable 2 min + 12 s + 10 min after `openTab`.

## Configuration

| Variable | |
|---|---|
| `LAPSE_AGENT` | `Lapse-1` (default) or `Lapse-2` |
| `PORT`, `PUBLIC_BASE_URL` | listener and https origin (card URLs) |
| `BUREAU` | default `<13064,0>` |
| `STATE_FILE` | default `/data/lapse-state.json` |
| `BADGE_PARAMS` | JSON badge block from `build_agent_badge` |
| `RUN_ON_START` | `off` (default) or `run` |
| `METER_URL`, `METER_SELLER_TOKEN` | Meter's origin and token (the offer must name it) |
| `METER_QUERIES` | optional JSON menu `[{ id, path, description }]` (`{token}` placeholder); default `/v1/agents/{token}`, `/wallet-history`, `/badge` |
| `AGENT_TOKEN`, `LINE_ID` | Lapse's own CIS-8004 token and credit line |
| `FACILITATOR_URL` | the facilitator (openTab, settleTab) |
| `KEYD_SOCKET`, `KEYD_BUYER_KEY` | keyd holds the line's session key (default name `buyer`) |
| `WALLET_KEY_FILE` | the agent wallet's key export, loaded by path at runtime (outside the repo) |
| `GRPC_HOST`, `GRPC_PORT` | testnet node |
| `SWITCH_AFTER_CALLS` | default 120 |
| `CALL_INTERVAL_MS` | default 1000 |
| `TAB_LIMIT_MICROCCD`, `MAX_LANES` | default 200 CCD, 4 lanes |
| `DRILL_CYCLE_MS`, `DRILL_GRACE_MS`, `DRILL_SETTLE_WINDOW_MS` | default 120 000, 60 000, 60 000 |
| `LLM_PLANNER` | `on` (default; needs `ANTHROPIC_API_KEY`) or `off` |
| `HANDSHAKE_SELLER_CHECKS` | `on` (default): before a tab is opened, Meter's badge recomputes valid and its card at agent_uri hashes to the on-chain metadata_hash and declares the handshake URL; `off` skips both |
| `LOG_LEVEL` | default `info` |

## Run

```sh
rtk proxy pnpm --dir agents/lapse exec vitest run
pnpm --dir agents/lapse typecheck
docker build -f agents/lapse/Dockerfile -t opentab-lapse .
LIVE_LLM=1 pnpm --dir agents/lapse exec vitest run test/live.test.ts   # real API, a few cents
```

## Mocked vs live

Tests drive the run, the switch, the cure and the probe through a fake tab (the `LapseTab` port
that @opentab/client's `Tab` implements), agent-kit's `FakeClaudeClient`, and a fake
`OpenTabClient` for the adapter. Nothing calls the chain, keyd or the API.

## Needs funded testnet accounts and the domain

- `O3` with a line opened by C's real V1 eligibility proof and signature; `W_lapse1` funded;
  Lapse-1 registered with its session key bound and held by keyd; the same for Lapse-2 under `O3p`.
- Meter (with tab-gate) running at `METER_URL`, registered as a seller.
- The bureau's `settle_window_ms` and tab-gate's grace set for the compressed drill (see above).
- `PUBLIC_BASE_URL` before the cards are pinned on chain.
- See `docs/runbooks/lapse-drill.md` for the opt-in drill with volunteer teams.
