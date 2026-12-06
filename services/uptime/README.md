# @opentab/uptime

The uptime monitor of OpenTab's hosted services on Railway. Once a minute it runs the checks of
[`scripts/ops/uptime.ts`](../../scripts/ops/uptime.ts) on every public endpoint `https://<role>.<DOMAIN>`
(app, index, pay, verify, meter, notary, scout, bureau, lapse). Those are the checks the GitHub
workflow [`uptime.yml`](../../.github/workflows/uptime.yml) runs, so "up" means the same in both:

- `/healthz` answers 200 and is not `degraded` or `down`;
- each agent serves the committed, signed card its `/healthz` names;
- each seller's tab-gate serves its terms and answers an empty A2A hello in-band;
- Meter's MCP `tools/list` lists its tools;
- the web app serves `/build` and `/guides/agent-wallet`, `/config.json` and `/agents.json` (JSON,
  with no `error`), `/evidence/latest.json` (the record `opentab verify demo` checks, by HEAD) and
  every `/assets/` script and stylesheet its page names.

A failing endpoint is tried once more after 5 s before it counts as down. Each round is appended as
one JSON line to `samples-<YYYY-MM-DD>.jsonl` on the service's volume, which survives restarts and
redeploys. The monitor reads no chain and sends public HTTPS requests only. Its one secret is the
optional alert webhook below.

The committed cards are read again from `CARDS_DIR` before every round. On Railway that directory
is part of the monitor's image, so after a card re-pin deploy the monitor from the card commit too
(with the agents, before their `CARD_SHA256` changes); otherwise it counts the re-pinned agents as
down until it is redeployed.

## What it serves

| Route | Answer |
|---|---|
| `GET /v1/uptime?from=<ISO>&to=<ISO>` | The report of a window: default the last 24 hours, at most 31 days (JSON, `opentab-uptime-report/v1`) |
| `GET /v1/uptime.md?from=&to=` | The same report as Markdown |
| `GET /v1/samples` | The stored days |
| `GET /v1/samples/<YYYY-MM-DD>.jsonl` | One day's raw rounds, so anyone can recompute a report |
| `GET /healthz` | `ok`; `degraded` when no round has finished in three intervals, or when rounds cannot be stored (`alarms: ["rounds_not_stored"]`, `storeFailingSince`) |
| `GET /` | The routes and the newest round |

Reports read the stored days through a compact digest of each day file (each round's start and
each endpoint's state, about 20 bytes a round), made once and used again while the file is
unchanged. After the first read of its days, a 31-day report reads only the file being written and
takes about 15 ms (measured 29 Nov 2026 on 32 days of one-minute rounds of 10 endpoints, against
about 200 ms when every day file is parsed). What a report costs therefore does not depend on the
window it asks for, so changing `from` by a millisecond on every request gains nothing. A report is
also kept per query for 60 s, to the JSON and the Markdown route alike, and a request made while
the same report is being computed waits for it. At most two reports are computed at once, the
next 16 wait their turn, and only further requests get 429 with `Retry-After: 5`: two clients
looping reports delay a visitor by two short computations and do not refuse one, and a flood of
requests cannot slow the probe rounds, which share the process, into false timeouts. A window must
lie between the years 2000 and 9999 (400 otherwise).

It is served at <https://uptime-production-ed3c518e.up.railway.app>. The report for 9 to 11 Dec
2026 is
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
  but its route there is not the route a visitor's request takes.
- **It probes once a minute.** An outage shorter than that can fall between two rounds.
- **Its alerts are as reliable as the webhook.** Without `ALERT_WEBHOOK` a transition is only
  logged (`endpoint down` at warn, `endpoint up again` at info) in the service's Railway logs. The
  GitHub workflow stays a second source: GitHub e-mails about a failed scheduled run of it.

## Alerts

With `ALERT_WEBHOOK` set, the monitor pushes a short message when an endpoint goes down (after its
retry, so one dropped connection pages nobody), when it comes back (with how long it was down),
and when it cannot store its rounds and once it can again. The body follows the URL
([`src/alert.ts`](src/alert.ts)):

| URL | Body |
|---|---|
| `https://discord.com/api/webhooks/…` | JSON `{"content": …}`, mentions off |
| `https://hooks.slack.com/…` | JSON `{"text": …}` |
| any other https URL, for example `https://ntfy.sh/<topic>` | plain text, with ntfy's `Title`, `Priority` (high for an outage) and `Tags` headers |

The first message goes out at once; after it, at most one message per `ALERT_MIN_INTERVAL_MS`
(default 5 minutes), carrying everything that happened since, so a flapping endpoint cannot flood a
phone and nothing is dropped. Sending never holds up a probe round, and a POST has 10 s. The URL is
the credential (an ntfy topic is readable by anyone who knows it, so use a long random one): it is
set as a sealed Railway variable, never logged, and a failed delivery is logged with its HTTP status
or error name only.

To try it, set the variable, redeploy, and check that a message arrives within a minute or two of
an endpoint going down, for example by pointing `DOMAIN` of a local run at a domain that does not
serve the endpoints:

```sh
ALERT_WEBHOOK=https://ntfy.sh/<topic> DOMAIN=example.com DATA_DIR=/tmp/uptime pnpm --dir services/uptime start
```

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `DOMAIN` | required | Public domain (Railway: `${{shared.PUBLIC_DOMAIN}}`) |
| `INTERVAL_MS` | `60000` | One round per interval, 30,000 to 3,600,000 ms |
| `DATA_DIR` | `/data/uptime` | Where rounds are stored (the volume) |
| `CARDS_DIR` | the repository's `infra/cards` | The committed agent cards, read again before each round |
| `ALERT_WEBHOOK` | unset (no alerts) | Secret. Where alerts go (above) |
| `ALERT_MIN_INTERVAL_MS` | `300000` | At most one alert message per interval after the first, 10,000 to 3,600,000 ms |
| `PORT` | `8080` | Listening port |
| `LOG_LEVEL` | `info` | `debug` also logs each round |

The service is declared in [`infra/railway/topology.ts`](../../infra/railway/topology.ts). It is
served at its Railway-generated domain rather than at a role on `PUBLIC_DOMAIN`. Giving it a role
would make the GitHub check probe it too, and that needs its DNS records first.

```sh
pnpm --dir services/uptime test
DOMAIN=useopentab.com DATA_DIR=/tmp/uptime pnpm --dir services/uptime start
```
