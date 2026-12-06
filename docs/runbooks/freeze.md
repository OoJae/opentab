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
   `OWNER_DAILY_BUDGET_EUR=5`, `LOW_FLOAT_CCD=1600` ([Sponsor and relay float](#sponsor-and-relay-float))
   and `RELAY_RESERVED_OWNERS` set to O1's address (Meter's and Notary's owner, so their reports keep
   €2 of the report cap that no other seller owner can reach).
   Check the names with the drift check, logged in to the Railway CLI:
   `pnpm exec tsx scripts/ops/railway-drift.ts`. It compares names only, prints no value and exits 1
   on drift; drill variables (Lapse-1's `DRILL_ID`) are listed, not counted. It does not compare
   values, so check the values that matter (the two above, Scout's limits) by hand. Also check, in
   each service's settings (Settings, then Deploy), that the restart policy is **Always**: the
   Railway CLI does not show it, and `services.json` (`restartPolicyType`) only records the intent.
4. The float check below passes, with at least three days of spend above the threshold.
5. The uptime monitor (`services/uptime`, https://uptime-production-ed3c518e.up.railway.app) runs the freeze commit,
   its `/healthz` says `ok`, and `/v1/uptime.md` shows no outage in the last 24 hours. The uptime
   workflow (`.github/workflows/uptime.yml`) is enabled on `main` and its last runs passed. Run it
   once by hand too (`node scripts/ops/uptime.ts`). GitHub e-mails a failed scheduled run to
   whoever last changed the workflow's `cron` line, so that person must be watching.
6. **The alert path works.** `ALERT_WEBHOOK` is set on the `uptime` service (a sealed variable: an
   ntfy topic, Discord or Slack webhook; `services/uptime/README.md`, "Alerts") and someone who can
   act receives it on a phone. Test it once: run the monitor locally against a domain that does not
   serve the endpoints, with the same webhook, and check that a message arrives within two minutes:

   ```sh
   ALERT_WEBHOOK=<the webhook> DOMAIN=example.com DATA_DIR="$(mktemp -d)" pnpm --dir services/uptime start
   ```

   Without the variable the monitor only logs its transitions (`endpoint down`, `endpoint up
   again`) in its Railway logs.
7. **The scheduled `verify demo` passes.** `.github/workflows/verify-demo.yml` runs the published
   CLI the way a visitor does (`npx -y @useopentab/cli@0.1.5 verify demo` in an empty directory)
   every 6 hours and fails above 30 s. Its last runs passed:
   `gh run list --workflow verify-demo.yml --limit 5`. Start it once by hand after the freeze
   deploys (`gh workflow run verify-demo.yml`).
8. The registries run the pinned modules: `pnpm exec tsx scripts/testnet/repin-registry.ts` (read
   only) says `nothing to re-pin`.
9. **Every agent passes `opentab verify agents` (7 of 7)**, and no card re-pin is pending:
   `pnpm exec tsx scripts/testnet/render-cards.ts --domain useopentab.com` says `nothing to
   re-pin`. If a card changed, re-pin it first ([Re-pinning an agent card](#re-pinning-an-agent-card)).
10. The verifiable build is re-checked on a clean machine (`docs/verify-kit.md`, "The bureau
    module"), and `opentab verify demo` passes on the newest evidence bundle.
11. The Claude workspace has a spend limit.
12. **A backup is taken and stored off the laptop**: `pnpm exec tsx scripts/ops/backup.ts --execute`
    (Postgres, every volume and the verifier's `subject-hmac.key` and `audit.key`;
    [`backup.md`](backup.md)). Move the directory it prints to encrypted storage that is not the
    laptop.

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
SPONSOR2, restarting a service, setting a variable to end an outage, a human review's `clearFlag` or
`resolveDefault` ([`review.md`](review.md)), and the opt-in lapse drill with an agreed volunteer
([`lapse-drill.md`](lapse-drill.md)). Not allowed: admin calls on `tab_bureau` (`setParams`,
`setAllowLists`, `upgrade`). The exceptions count as hotfixes under every rule above: the re-pin in
[`registry-upgrade.md`](registry-upgrade.md) after a registry upgrade, and an upgrade of `tab_bureau`
by [`bureau-upgrade.md`](bureau-upgrade.md) only when nothing else fixes a failure that rule 1 names
(for example a registry change the deployed module cannot read).

The nightly testnet run uses the same SPONSOR and SPONSOR2 as the hosted facilitator
(`docs/threat-model.md` §4), and two facilitators relaying at once race for SPONSOR2's nonce. Its
schedule says 03:17 UTC, but GitHub started it between about 11:20 and 14:00 UTC on 22–28 Nov 2026,
so no fixed window is safe. Before anything that relays a report (a drill), check that no nightly is
running: `gh run list --workflow nightly-testnet.yml --status in_progress`. Scheduled runs skip the
UTC dates 8 to 11 Dec 2026 by themselves (the workflow's gate job); a run started by hand still goes.
To stop it altogether instead: `gh workflow disable nightly-testnet`, and
`gh workflow enable nightly-testnet` on 12 Dec.

## Pinned commits

Fill this in when the freeze deploys finish, and keep it current. Postgres is Railway's image and
has no commit.

Freeze commit `3a2ab4eeda8e2d61e1ab3fbb3a8a50e13b58d897` (6 Dec 2026, CI green), every service
deployed from it with the message `freeze <service> <commit>`. Later commits on `main` that change
only documentation are not deployed.

| Service | Public | Pinned commit | Deployed (UTC) | Deployment id |
|---|---|---|---|---|
| `facilitator` | `pay` | `3a2ab4e` | 2026-12-06 14:36 | `224bac05-0ba9-4933-ab28-daa2c69c19e2` |
| `cvs` | private | `3a2ab4e` | 2026-12-06 14:41 | `2322d05e-ecfc-403a-bb4d-e583ebe4794e` |
| `verifier` | `verify` | `3a2ab4e` | 2026-12-06 14:43 | `356a8a04-d48e-412a-93a7-86547131c780` |
| `indexer` | `index` | `3a2ab4e` | 2026-12-06 14:45 | `da2617de-515a-49ee-a7a7-57e99331a1c1` |
| `web` | `app` | `3a2ab4e` | 2026-12-06 14:47 | `f7f9e6d8-f1b1-4db9-9409-2719f8216927` |
| `tab-gate-meter` | private | `3a2ab4e` | 2026-12-06 15:28 | `6e782957-34ce-419a-9d86-39f3697aa265` |
| `tab-gate-notary` | private | `3a2ab4e` | 2026-12-06 15:31 | `eaf0b34f-a637-4264-8fca-ea08f8c7967e` |
| `meter` | `meter` | `3a2ab4e` | 2026-12-06 14:48 | `dd4c3dcc-e425-4390-b747-d5cb4ceec140` |
| `notary` | `notary` | `3a2ab4e` | 2026-12-06 14:50 | `540963cb-7fca-4938-8872-0bc8e499ad62` |
| `scout` | `scout` | `3a2ab4e` | 2026-12-06 14:52 | `68138f3c-5485-4624-8640-c81d7abe5b59` |
| `bureau` | `bureau` | `3a2ab4e` | 2026-12-06 14:54 | `2e364f7e-ad40-4562-8a4c-e31893b82dff` |
| `lapse` | `lapse` | `3a2ab4e` | 2026-12-06 14:56 | `b6839c42-868f-4de3-b53c-acff31e4a449` |
| `lapse-3` | private | `3a2ab4e` | 2026-12-06 15:26 | `0afae824-778a-4c3e-97c0-6187213324b8` |
| `uptime` | Railway domain | `3a2ab4e` | 2026-12-06 15:33 | `83d318fe-1b9a-48b7-8a05-50138da65552` |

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
`scout`, `bureau`, `lapse`, `lapse-3`, then `tab-gate-meter` and `tab-gate-notary`, and last `uptime`.
A tab-gate refuses to start for a seller the bureau does not know (`infra/railway/README.md`,
"Domain day"). The uptime monitor reads the committed cards from its own image, so it must run the
same commit as the agents: deploy it from that commit too, or it counts an agent whose card changed
as down.

## Re-pinning an agent card

When an agent's card changes (a new field, a new key), the chain must pin the new card's hash, and
every service that checks the card must know it. In this order; nothing here is sent before step 4:

1. `pnpm exec tsx scripts/testnet/render-cards.ts --domain useopentab.com` writes the signed cards
   into `infra/cards/<role>/`, says which agents changed, and prints the commands below with
   `--only <changed agents>`. If it says `nothing to re-pin`, stop.
2. Commit the new files under `infra/cards`, then deploy the agents that serve them and the
   `uptime` monitor from that commit (as above): every agent serves each committed card by its hash.
3. Run `render-cards.ts --domain useopentab.com --only <changed>` again: each changed card must
   say `served`.
4. `pnpm exec tsx scripts/testnet/register-agents.ts --domain useopentab.com --execute --only <changed>`.
   Always with `--only`: it re-pins only those agents (setAgentURI from each owner) and loads only
   their owners' and wallets' keys. On every run while a re-pin is pending it first checks that the
   new card is served with exactly the bytes it will pin, and refuses otherwise. The badge step then
   waits until the local badge recomputation and the hosted check-badge accept the pinned card.
5. Set `CARD_SHA256` on each changed agent's service to the new hash (render-cards prints the
   lines), and redeploy those services.
6. For a newly signed card, set `"cardSigned": true` for the agent in
   `docs/deployments/testnet.json`.
7. `npx @useopentab/cli verify agents` passes for all 7 agents, and `node scripts/ops/uptime.ts`
   passes. Record the setAgentURI transactions in the decisions log and update the pinned-commit
   table.

During the freeze this is a hotfix under the rules above.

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
railway variable set LOW_FLOAT_CCD=1600 OWNER_DAILY_BUDGET_EUR=5 RELAY_RESERVED_OWNERS=3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG --service facilitator --environment production --skip-deploys
railway redeploy --service facilitator --yes
```

**Daily check from 7 Dec** (read-only, public):

```sh
curl -s https://pay.useopentab.com/healthz | jq '{status, alarms, sponsor: .sponsor.balanceMicroCcd, relay: .relay.balanceMicroCcd}'
```

The facilitator's `/metrics` is not public: once the facilitator runs a build from 29 Nov 2026 on,
`https://pay.useopentab.com/metrics` answers 404 to requests through the public edge. Read the
ledger gauges over the private network, from a shell in the facilitator's container:

```sh
railway ssh --service facilitator
node -e "fetch('http://localhost:8402/metrics').then(r=>r.text()).then(t=>console.log(t.split('\n').filter(l=>/^facilitator_ledger_(today_micro_eur|fees_micro_ccd)/.test(l)).join('\n')))"
```

Balances are in microCCD. Recompute the daily spend from two readings a day apart. If it has
risen, raise `LOW_FLOAT_CCD` to three days of it. Top up before a balance falls under twice the
threshold. Send from a funded team account that no service sends from (`docs/provenance.md`), and
record the transfer. With outside teams using the sponsor, spend rises with their activity.

## Watching the window (9–11 Dec)

- Uptime: the monitor checks the nine public endpoints once a minute and pushes an alert to
  `ALERT_WEBHOOK` when one goes down and when it comes back. A 99% figure for 9–11 Dec allows
  about 43 minutes down. Its report of the window counts time it did not see as gaps, apart from
  up and down, so read the coverage line too, and keep the raw rounds with the record:

  ```sh
  U=https://uptime-production-ed3c518e.up.railway.app
  curl -sS "$U/v1/uptime.md?from=2026-12-09T00:00:00Z&to=2026-12-12T00:00:00Z"
  curl -sS "$U/v1/uptime?from=2026-12-09T00:00:00Z&to=2026-12-12T00:00:00Z" > uptime-2026-12-09-11.json
  for d in 09 10 11; do curl -sS "$U/v1/samples/2026-12-$d.jsonl" > samples-2026-12-$d.jsonl; done
  ```

  The monitor runs on Railway, like the services. `uptime.yml` runs the same checks from GitHub,
  scheduled every 15 minutes since the repository went public on 6 Dec 2026 (30 before), but GitHub
  started it only about three times a day on 26–28 Nov (runs 5.8 to 10.2 hours apart). Count its
  runs afterwards:

  ```sh
  gh run list --workflow uptime.yml --limit 400 --json conclusion,createdAt \
    --jq '[.[] | select(.createdAt >= "2026-12-09" and .createdAt < "2026-12-12")] | group_by(.conclusion) | map({(.[0].conclusion // "running"): length}) | add'
  ```

- The indexer's lag (`/healthz` `follower.lag`) and the bureau module check (`bureauModule.matches`).
- The scheduled `verify demo` (`gh run list --workflow verify-demo.yml`), which fails when the
  published CLI cannot check the live record within 30 s.
- The float, twice a day.
- Railway usage: the indexer's memory (`infra/railway/README.md`, "Costs observed").
