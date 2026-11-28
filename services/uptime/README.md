# @opentab/uptime

The uptime monitor of OpenTab's hosted services on Railway. Once a minute it runs the checks of
[`scripts/ops/uptime.ts`](../../scripts/ops/uptime.ts) on every public endpoint `https://<role>.<DOMAIN>`
(app, index, pay, verify, meter, notary, scout, bureau, lapse). Those are the checks the GitHub
workflow [`uptime.yml`](../../.github/workflows/uptime.yml) runs, so "up" means the same in both:

- `/healthz` answers 200 and is not `degraded` or `down`;
- each agent serves the committed, signed card its `/healthz` names;
- each seller's tab-gate serves its terms and answers an empty A2A hello in-band;
- Meter's MCP `tools/list` lists its tools;
- the web app serves `/build` and `/guides/agent-wallet`.

A failing endpoint is tried once more after 5 s before it counts as down. Each round is appended as
one JSON line to `samples-<YYYY-MM-DD>.jsonl` on the service's volume, which survives restarts and
redeploys. The monitor needs no secret, reads no chain and sends public HTTPS requests only.

## What it serves

| Route | Answer |
|---|---|
| `GET /v1/uptime?from=<ISO>&to=<ISO>` | The report of a window: default the last 24 hours, at most 31 days (JSON, `opentab-uptime-report/v1`) |
| `GET /v1/uptime.md?from=&to=` | The same report as Markdown |
| `GET /v1/samples` | The stored days |
| `GET /v1/samples/<YYYY-MM-DD>.jsonl` | One day's raw rounds, so anyone can recompute a report |
| `GET /healthz` | `ok`, or `degraded` when no round has finished in three intervals |
| `GET /` | The routes and the newest round |

At most two reports are computed at once; further requests get 429 with `Retry-After: 5`. That
way a flood of report requests cannot slow the probe rounds, which share the process, into false
timeouts.

It is served at <https://uptime-production-ed3c518e.up.railway.app>. The judging window, 9 to 11 Dec
2026, is
`/v1/uptime.md?from=2026-12-09T00:00:00Z&to=2026-12-12T00:00:00Z`.

## How availability is computed

The figures are weighted by time ([`src/report.ts`](src/report.ts)):

- a round's state holds from when it started until the next round started, for at most two
  intervals;
- time that no round covers is a **gap**, reported on its own and counted as neither up nor down;
- **availability** is time up ÷ time known, for each endpoint and for "every endpoint up at once";
- **coverage** is time known ÷ the window, so you can see how much of the window the monitor saw;
- consecutive down rounds of one endpoint form an **outage**, which a gap ends.

## Limits

- **It runs on Railway, like the services it checks.** A Railway-wide outage would stop the monitor
  too. That time shows up as a gap, never as up time. The GitHub workflow is a second check from
  outside Railway, but GitHub runs it only a few times a day.
- **It probes from Railway's network.** It does go through the public DNS names and Railway's edge,
  but its route there is not the route a judge's request takes.
- **It probes once a minute.** An outage shorter than that can fall between two rounds.
- **It sends no alerts.** A transition is logged (`endpoint down` at warn, `endpoint up again` at
  info) in the service's Railway logs. GitHub e-mails about a failed scheduled run of the workflow.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DOMAIN` | required | Public domain (Railway: `${{shared.PUBLIC_DOMAIN}}`) |
| `INTERVAL_MS` | `60000` | One round per interval, 30,000 to 3,600,000 ms |
| `DATA_DIR` | `/data/uptime` | Where rounds are stored (the volume) |
| `CARDS_DIR` | the repository's `infra/cards` | The committed agent cards |
| `PORT` | `8080` | Listening port |
| `LOG_LEVEL` | `info` | `debug` also logs each round |

The service is declared in [`infra/railway/topology.ts`](../../infra/railway/topology.ts). It is
served at its Railway-generated domain rather than at a role on `PUBLIC_DOMAIN`. Giving it a role
would make the GitHub check probe it too, and that needs its DNS records first.

```sh
pnpm --dir services/uptime test
DOMAIN=useopentab.com DATA_DIR=/tmp/uptime pnpm --dir services/uptime start
```
