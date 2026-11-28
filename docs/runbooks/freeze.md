# Runbook: the deploy freeze

From **8 Dec 2026, 00:00 UTC**, the hosted services change only to fix something that is broken.
The freeze holds through 11 Dec, while testnet v1 must stay up (target: at least 99% from 9 to
11 Dec, which allows about 43 minutes down in 72 hours). It ends on 12 Dec, 00:00 UTC.

## Before the cutoff (by 7 Dec)

1. `main` is green in CI (`ci.yml`), and the latest nightly testnet run passed.
2. Every service runs the freeze commit, deployed as in
   [Deploy one service from a pinned commit](#deploy-one-service-from-a-pinned-commit). The commits
   are recorded in [Pinned commits](#pinned-commits).
3. Each service's variables match `infra/railway/services.json`. In particular the facilitator has
   `OWNER_DAILY_BUDGET_EUR=5` and `LOW_FLOAT_CCD=1600` ([Sponsor and relay float](#sponsor-and-relay-float)).
4. The float check below passes, with at least three days of spend above the threshold.
5. The uptime monitor (`services/uptime`, https://uptime-production-ed3c518e.up.railway.app) runs the freeze commit,
   its `/healthz` says `ok`, and `/v1/uptime.md` shows no outage in the last 24 hours. The uptime
   workflow (`.github/workflows/uptime.yml`) is enabled on `main` and its last runs passed. Run it
   once by hand too (`node scripts/ops/uptime.ts`). GitHub e-mails a failed scheduled run to
   whoever last changed the workflow's `cron` line, so that person must be watching. The monitor
   sends no alerts: its transitions are in its Railway logs (`endpoint down`, `endpoint up again`).
6. The registries run the pinned modules: `pnpm exec tsx scripts/testnet/repin-registry.ts` (read
   only) says `nothing to re-pin`.
7. The verifiable build is re-checked on a clean machine (`docs/verify-kit.md`, "The bureau
   module"), and `opentab verify demo` passes on the newest evidence bundle.
8. The Claude workspace has a spend limit, and the verifier's `subject-hmac.key` and `audit.key`
   are backed up (`infra/railway/README.md`).

## The hotfix-only rule

After the cutoff a change reaches a hosted service only if **all** of these hold:

1. It fixes a failure that someone can see: a service down, a payment, settlement or consent path
   broken, the verify kit or the web app showing something wrong, or a security problem. Features,
   refactors, wording and dependency bumps wait, unless they are the fix.
2. It is the smallest change that fixes it, on a branch from the service's pinned commit, with CI
   green.
3. A second person has read the diff. If no one else is available, write the reason in the
   decisions log first.
4. It is deployed to the affected services only, from its commit, with the message
   `hotfix <service> <commit>`.
5. The same day, the pinned-commit table and the decisions log are updated.

Still allowed without a code change, each written in the decisions log: topping up SPONSOR or
SPONSOR2, restarting a service, setting a variable to end an outage, and the opt-in lapse drill
with an agreed volunteer ([`lapse-drill.md`](lapse-drill.md)). Not allowed: admin calls on
`tab_bureau` (`setParams`, `setAllowLists`, `upgrade`). The one exception is the re-pin in
[`registry-upgrade.md`](registry-upgrade.md) after a registry upgrade, which counts as a hotfix.

The nightly testnet run (03:17 UTC) uses the same SPONSOR and SPONSOR2 as the hosted facilitator
(`docs/threat-model.md` §4), and two facilitators relaying at once race for SPONSOR2's nonce. Keep it
running for its evidence, but schedule nothing that relays a report (a drill) between 03:15 and
03:45 UTC. To stop it for the freeze instead: `gh workflow disable nightly-testnet`, and
`gh workflow enable nightly-testnet` on 12 Dec.

## Pinned commits

Fill this in when the freeze deploys finish, and keep it current. Postgres is Railway's image and
has no commit.

| Service | Public | Pinned commit | Deployed (UTC) | Deployment id |
|---|---|---|---|---|
| `facilitator` | `pay` | | | |
| `cvs` | private | | | |
| `verifier` | `verify` | | | |
| `indexer` | `index` | | | |
| `web` | `app` | | | |
| `tab-gate-meter` | private | | | |
| `tab-gate-notary` | private | | | |
| `meter` | `meter` | | | |
| `notary` | `notary` | | | |
| `scout` | `scout` | | | |
| `bureau` | `bureau` | | | |
| `lapse` | `lapse` | | | |
| `lapse-3` | private | | | |

What each service runs now, from a checkout linked to the project (`railway link`). A deployment's
message names its commit: domain day writes `domain-day <domain> <phase> <commit>`, and this
runbook writes `freeze`, `hotfix`, `rollback` or `registry-repin`, then the service and the commit.

```sh
railway status --json | jq -r '.environments.edges[].node | select(.name == "production")
  | .serviceInstances.edges[].node
  | [.serviceName, .latestDeployment.id, .latestDeployment.status, (.latestDeployment.meta.cliMessage // "-")] | @tsv'
```

## Deploy one service from a pinned commit

The same way domain day deploys: a clean `git archive` of the commit, uploaded with `railway up`.
No GitHub connection is involved, and nothing uncommitted is included.

```sh
commit=<full sha>; service=<name>; why=freeze      # or hotfix, rollback, registry-repin
dir=$(mktemp -d)
git archive --format=tar "$commit" | tar -x -C "$dir"
railway up "$dir" --path-as-root --detach --service "$service" --environment production \
  --project "$(railway status --json | jq -r .id)" --message "$why $service $commit"
rm -rf "$dir"
```

Wait until the deployment is `SUCCESS` (`railway status --json`, as above), then check it:
`node scripts/ops/uptime.ts`. It reaches the tab-gates through their sellers' edges (the terms
document, an empty A2A hello the agent relays, and Meter's MCP `tools/list`); `cvs` is covered by
Railway's health check only. For a tab-gate, also check that its
agent's paid route still answers 402 to an unpaid call, for Meter's
`curl -s -o /dev/null -w '%{http_code}\n' 'https://meter.useopentab.com/v1/agents?limit=1'`.

Order for a full deploy: `facilitator`, `cvs`, `verifier`, `indexer`, `web`, then `meter`, `notary`,
`scout`, `bureau`, `lapse`, `lapse-3`, then `tab-gate-meter` and `tab-gate-notary`. A tab-gate refuses to start
for a seller the bureau does not know (`infra/railway/README.md`, "Domain day").

## Rolling back a Railway service

**From the dashboard (fastest).** Service, then Deployments. On the last good deployment, open the
three-dot menu and choose **Rollback**. Railway restores both the image and the custom variables of
that deployment. Deployments older than the plan's retention cannot be rolled back.

**By commit.** Deploy the previous pinned commit as above, with `why=rollback`. This rebuilds from
source and keeps the current variables. If the bad change included a variable, set the variable
back first:

```sh
railway variable set NAME=value --service <name> --environment production --skip-deploys
```

Before rolling back across commits, check three things:

- **Migrations.** If `services/indexer/migrations/` or the facilitator's migrations gained a file
  between the two commits, the older code may not read the newer schema. Do not roll back past it;
  fix forward.
- **Cards.** An agent's `CARD_SHA256` must be a file in `infra/cards/<role>/` at the target commit.
  Otherwise the agent refuses to start.
- **State on volumes** (keyd's lane heads, the tab-gates' receipt stores, the verifier's and the
  Bureau's SQLite files) is not rolled back. That is intended: a rollback must never rewind signed
  state.

Then run `node scripts/ops/uptime.ts`, update the pinned-commit table, and write the
decisions-log entry.

## Sponsor and relay float

The facilitator pays every sponsored transaction from SPONSOR and every relayed `reportDefault`
from SPONSOR2. When either balance is below `LOW_FLOAT_CCD`, the facilitator's `/healthz` answers
`degraded` with `sponsor_low_float` or `relay_low_float`, and the uptime workflow fails on `pay`. A
fee payer that cannot cover a fee is refused with `503 insufficient_float`.

**Where it is set.** `LOW_FLOAT_CCD` is a variable of the Railway service `facilitator`. Its value
comes from `infra/railway/topology.ts` (the facilitator's `env`), rendered into
`infra/railway/services.json`. Without the variable the code default in
`services/facilitator/src/config.ts` applies, 200 CCD. The topology sets **1,600 CCD**, about three
days of spend: SPONSOR has spent about 3,690 CCD since its 20,000 CCD faucet drop on 18 Nov (16,312
CCD on 25 Nov, if it received nothing else), about 530 CCD a day. To apply it, with
`OWNER_DAILY_BUDGET_EUR` if not set yet:

```sh
railway variable set LOW_FLOAT_CCD=1600 OWNER_DAILY_BUDGET_EUR=5 --service facilitator --environment production --skip-deploys
railway redeploy --service facilitator --yes
```

**Daily check from 7 Dec** (read-only, public):

```sh
curl -s https://pay.useopentab.com/healthz | jq '{status, alarms, sponsor: .sponsor.balanceMicroCcd, relay: .relay.balanceMicroCcd}'
curl -s https://pay.useopentab.com/metrics | grep -E '^facilitator_ledger_(today_micro_eur|fees_micro_ccd)'
```

Balances are in microCCD. Recompute the daily spend from two readings a day apart. If it has
risen, raise `LOW_FLOAT_CCD` to three days of it. Top up before a balance falls under twice the
threshold. Send from a funded team account that no service sends from (`docs/provenance.md`), and
record the transfer. With outside teams using the sponsor, spend rises with their activity.

## Watching the window (9–11 Dec)

- Uptime: the monitor checks every public endpoint once a minute. A 99% figure for 9–11 Dec allows
  about 43 minutes down. Its report of the window counts time it did not see as gaps, apart from
  up and down, so read the coverage line too, and keep the raw rounds with the record:

  ```sh
  U=https://uptime-production-ed3c518e.up.railway.app
  curl -sS "$U/v1/uptime.md?from=2026-12-09T00:00:00Z&to=2026-12-12T00:00:00Z"
  curl -sS "$U/v1/uptime?from=2026-12-09T00:00:00Z&to=2026-12-12T00:00:00Z" > uptime-2026-12-09-11.json
  for d in 09 10 11; do curl -sS "$U/v1/samples/2026-12-$d.jsonl" > samples-2026-12-$d.jsonl; done
  ```

  The monitor runs on Railway, like the services. `uptime.yml` runs the same checks from GitHub,
  scheduled every 15 minutes once the repository is public (30 while it is private), but GitHub
  started it only about three times a day on 26–28 Nov (runs 5.8 to 10.2 hours apart). Count its
  runs afterwards:

  ```sh
  gh run list --workflow uptime.yml --limit 400 --json conclusion,createdAt \
    --jq '[.[] | select(.createdAt >= "2026-12-09" and .createdAt < "2026-12-12")] | group_by(.conclusion) | map({(.[0].conclusion // "running"): length}) | add'
  ```

- The indexer's lag (`/healthz` `follower.lag`) and the bureau module check (`bureauModule.matches`).
- The float, twice a day.
- Railway usage: the indexer's memory (`infra/railway/README.md`, "Costs observed").
