# Deploying OpenTab on Railway

Everything here is generated from one module, [`topology.ts`](topology.ts): the services, their
Dockerfiles, ports, health checks, volumes, public subdomains, variables and the secrets each one
needs. [`services.json`](services.json) is that topology as JSON, for reading and for tools.
`pnpm --dir infra generate` rewrites `services.json` and every Dockerfile from it, and CI fails when
a committed file differs (`pnpm --dir infra check`). Edit `topology.ts`, never the generated files.

Nothing in this directory runs a Railway command or deploys anything by itself.

## Services

Every service builds from the repository root (Railway: leave **Root Directory** empty and set
`RAILWAY_DOCKERFILE_PATH`). Public services get `https://<role>.<domain>`; the others are reached
only on Railway's private network (`http://<service>.railway.internal:<port>`).

| Service | Runs | Dockerfile | Port | Public role | keyd | Volume |
|---|---|---|---|---|---|---|
| `facilitator` | x402 facilitator, sponsor, relay | `services/facilitator/Dockerfile` | 8402 | `pay` | | |
| `cvs` | Concordium credential-verification-service 0.3.1 | `infra/cvs/Dockerfile` | 8001 (health check); API 8000 (private) | private | | |
| `verifier` | the Bureau consent attestor | `services/verifier/Dockerfile` | 8080 | `verify` | attestor key | `/data` |
| `indexer` | indexer and standing API | `services/indexer/Dockerfile` | 8080 | `index` | | |
| `tab-gate-meter` | Meter's tab-gate (`PRICES` = Meter's table) | `services/tab-gate/Dockerfile` | 8403 | private | `meter` | `/data` |
| `tab-gate-notary` | Notary's tab-gate (`PRICES` = Notary's table) | `services/tab-gate/Dockerfile` | 8403 | private | `notary` | `/data` |
| `meter` | Meter (seller) | `agents/meter/Dockerfile` | 8080 | `meter` | | |
| `notary` | Notary (seller) | `agents/notary/Dockerfile` | 8080 | `notary` | | |
| `scout` | Scout (buyer) | `agents/scout/Dockerfile` | 8080 | `scout` | `scout` | `/data` |
| `bureau` | Bureau (operator agent, DRP-1; its request nonces are on the volume, `DRP_NONCE_DB`) | `agents/bureau/Dockerfile` | 8080 | `bureau` | | `/data` |
| `lapse` | Lapse-1/Lapse-2 (STAGED) | `agents/lapse/Dockerfile` | 8080 | `lapse` | `lapse1` | `/data` |
| `web` | the web app | `apps/web/Dockerfile` | 8080 | `app` | | |

`api.<domain>` is reserved for a stand-alone tab-gate put directly in front of an HTTP API; OpenTab's
own sellers don't use it (each agent's public edge forwards tab routes to its private tab-gate, so
buyers dial `meter.<domain>` and `notary.<domain>`). The DRP-1 complaint-pack builder has no service
of its own: the Bureau serves it at `POST /v1/drp/packs`, and `services/drp` is a CLI.

Every service listens on `::` (IPv4 and IPv6), has `PORT` set explicitly to its `port`, answers its
health check path there, and logs JSON lines without secrets. Railway probes the health check path
on `PORT` and routes a public domain to it. The verifier (`VERIFIER_PORT`) and `cvs` (its own
address variables) do not read `PORT`; it is set for Railway only. Ports a service listens on for
other services only are its `privatePorts` in `services.json`: Meter's and Notary's paid API (8081,
for their tab-gates) and the `cvs` API (8000, for the verifier). Services with a volume, and the
indexer, facilitator and Notary (in-process state), run **one replica**.

## How secrets reach a container

Railway has no secret files. Each secret arrives as a base64 variable, and
[`infra/entrypoint.mjs`](../entrypoint.mjs), the `ENTRYPOINT` of every Node image, turns it back into
a file before anything else starts:

- `SECRET_FILE__<VAR>=<base64>` is written to a fresh directory on `/dev/shm` (a tmpfs; the
  entrypoint refuses any other place) as a `0600` file, and `<VAR>` is set to its path. For example
  `SECRET_FILE__SPONSOR_KEY_FILE` sets `SPONSOR_KEY_FILE`. Started as root (every Railway service),
  the directory is root's and `0711`: each process reaches its own files (the service's belong to
  `node`) but cannot list the directory. Started as another user, it is `0700`.
- `KEYD_KEY__<LABEL>=<base64 of a keyd key file>` becomes `<dir>/keyd/<name>.key.json`. When there is
  at least one, the entrypoint starts keyd (`opentab-keyd serve`) on a Unix socket in `<dir>/run`,
  with its lane state on the volume (`KEYD_STATE_DIR=/data/keyd-state`, which must survive restarts),
  waits until keyd listens, deletes the key files (keyd holds the keys in memory) and sets
  `KEYD_SOCKET` for the service.
- Once the files are written, the entrypoint re-executes itself (`process.execve`, same PID 1) with
  an environment that holds no `SECRET_FILE__*` or `KEYD_KEY__*` variable, so no long-lived process
  keeps them in its initial environment (`/proc/<pid>/environ`), the entrypoint included. keyd gets
  only its own `KEYD_*` settings; the service gets neither those nor the entrypoint's `OPENTAB_*`
  settings.
- The image starts as root so a Railway volume is writable. The entrypoint runs the service as the
  `node` user (uid 1000) and keyd as a user of its own (uid and gid 1001, `OPENTAB_KEYD_UID/GID`), so
  the service reaches keyd only through its socket (group access for the service's group) and
  cannot read keyd's memory, key files or lane state. keyd's state directory belongs to keyd
  (`0700`); the volume becomes root's with the service's group and the sticky bit (`01771`), so the
  service writes its own files there but cannot move keyd's state aside. A `KEYD_STATE_DIR` that
  already exists must be keyd's (or root's) directory: a link or another user's directory there (the
  service could have made one under a new name, with lane state it wrote) stops the start. Started as
  any other user, the entrypoint refuses to start keyd (keyd and the service would share a uid);
  `OPENTAB_KEYD_SHARED_UID=1` allows that for local tests only, and no Railway service sets it (the
  nightly workflow does, on its non-root runner). When keyd
  or the service exits, the entrypoint stops the other, deletes the secrets directory and exits,
  and Railway restarts the container.
- On SIGTERM (a redeploy or `docker stop`) keyd stops first, which is expected: the entrypoint waits
  up to `OPENTAB_STOP_GRACE_MS` (default 8000) for the service to finish its own shutdown and exits
  with the service's status. keyd exiting by itself is a failure: the service is stopped and the
  container exits 1.

Bad input fails closed: a malformed base64 value, a variable that would also be set directly, a
protected target (`PATH`, `NODE_*`, `LD_*` and so on) or a key file without a valid name stops the
container before anything runs. Logs name variables and byte counts only.

The `cvs` image (Concordium's, with no shell or Node.js) uses [`infra/cvs/entrypoint.sh`](../cvs/entrypoint.sh)
under a static busybox for its one secret, the ANCHOR account's export. Concordium publishes that
image for `linux/amd64` only, so both stages of `infra/cvs/Dockerfile` are pinned to it (an arm64
machine builds and runs it under emulation). It runs as the image's `nonroot` user (uid 65532). It
answers `GET /health` (200) on its monitoring port 8001, not on the API port 8000. Railway probes
the health check path on `PORT`, so `topology.ts` gives `cvs` the health check path `/health`,
`port` 8001 and `PORT=8001` (the service ignores `PORT`). The API stays on 8000 and is reached only
on the private network: the verifier's `CVS_URL` is `http://${{cvs.RAILWAY_PRIVATE_DOMAIN}}:8000`.
The image exposes both ports. Railway's health check passed on 20 Nov 2026 (Staging status below).

### Setting the secret variables

[`scripts/deploy/railway-secrets.ts`](../../scripts/deploy/railway-secrets.ts) reads the files listed in
`topology.ts` from `~/opentab-keys` (wallet exports, `verifier/subject-hmac.key`, `verifier/audit.key`)
and `~/.opentab/keyd` (`<name>.key.json`), base64-encodes them and runs
`railway variable set <NAME> --stdin --service <service> --environment production --skip-deploys`
with the value on stdin, so no secret is ever in argv, output or a log. Files must be `chmod 600`.

```sh
railway login && railway link             # once, to the opentab project
pnpm exec tsx scripts/deploy/railway-secrets.ts --dry-run           # names and sizes only
pnpm exec tsx scripts/deploy/railway-secrets.ts                     # every service
pnpm exec tsx scripts/deploy/railway-secrets.ts --service scout     # one service
```

It never sets the variables a person sets by hand (`ANTHROPIC_API_KEY`, `OPERATOR_TOKEN`,
`REOWN_PROJECT_ID`); the dry run lists them. `--skip-deploys` sets the variables without
redeploying: with CLI 5.54.1 they took effect at once (they did not join the dashboard's staged
changes), and the service's next deployment reads them. To rotate a key, replace the file, run the
script again for that service and redeploy it.

Before the first run, create the verifier's two key files (`docs/runbooks/verifier.md`, step 1;
`attestor.seed` is not needed, keyd holds the attestor key). The verifier's attestor is the keyd key
named `bureau-attestor` (`~/.opentab/keyd/bureau-attestor.key.json`, public key `4caeea7e…ca49`,
`config.attestors[0]` in `docs/deployments/testnet.json`); keyd finds a key by the name inside its
file, so `KEYD_ATTESTOR_KEY` is that name. The indexer's `SECRET_FILE__ANCHOR_KEY_FILE` is optional
and the script sets it whenever `ANCHOR.export` exists: with it, the indexer sends a RegisterData
transaction from ANCHOR every day, from the account that also pays the `cvs` anchors.

## Adding the Claude API key for the agents

The agents read `ANTHROPIC_API_KEY` at runtime through the Anthropic SDK. It is never in the
repository, never in a chat, and agent-kit's logger redacts anything shaped like a key.

1. **Create a workspace for OpenTab** (keeps its usage, limits and keys apart): Claude Console >
   Settings > Workspaces (`platform.claude.com/settings/workspaces`) > **Create workspace**, name it
   for example `opentab-production`. Only organization admins can create workspaces.
2. **Cap what it can spend**: Settings > Spend limits (`platform.claude.com/settings/spend-limits`)
   > Workspace limits > pick the workspace > **Set limit** next to Monthly spend limit, and add an
   email notification. Optionally lower its rate limits under Rate limits
   (`platform.claude.com/usage/limits`): pick the workspace, **Edit** next to the model
   (`claude-opus-5-5`).
3. **Create the key in that workspace**: Settings > API keys > **Create Key**, choose the workspace,
   name it `opentab-railway`. Copy it once; the Console will not show it again.
4. **Store it in Railway** as a project shared variable: Project > Settings > Shared Variables >
   **New Variable**, `ANTHROPIC_API_KEY`, paste the value. Then on each service that uses it, add the
   variable `ANTHROPIC_API_KEY` with the value `${{shared.ANTHROPIC_API_KEY}}`:
   - `scout` (required: the planner, extraction and synthesis; dry runs too),
   - `meter` (enables `POST /v1/ask`; without it `ask` answers 503 and charges nothing),
   - `notary` (prose edits and explanations in repairs; without it repairs use templates),
   - `lapse` (its call planner; without it Lapse follows the menu order),
   - `bureau` only if you turn on drafts (`LLM_DRAFTS=on`).

   From a terminal instead, without the key touching argv or shell history:

   ```sh
   read -rs KEY && printf %s "$KEY" | railway variable set ANTHROPIC_API_KEY --stdin --service scout --skip-deploys; unset KEY
   ```
5. **Deploy the staged changes** (Railway stages variable changes until you deploy them).
6. **Check it** without spending much: the agents start without errors, and Meter's
   `POST https://meter.<domain>/v1/ask` (a paid call) answers instead of `503 ask_unavailable`.
   Locally, the one-call smoke test (a few cents) confirms the account accepts the request shape:
   `read -rs ANTHROPIC_API_KEY && export ANTHROPIC_API_KEY && LIVE_LLM=1 pnpm --dir packages/agent-kit exec vitest run test/live.test.ts; unset ANTHROPIC_API_KEY`.

To rotate: create a new key, update the shared variable, deploy, then delete the old key in the
Console.

## Buying the domain

Every public URL comes from one shared variable, `PUBLIC_DOMAIN`; the agents' card URLs are pinned
on chain by `setAgentURI`, so settle the domain **before** registering the agents.

1. **Choose a name** that does not use another company's name or trademark (for example Concordium
   or Anthropic). A `.com` or `.dev` works; nothing in OpenTab depends on the TLD.
2. **Buy it.** Two good options:
   - **In Railway** (simplest): railway.com/domains, or a service's Settings > Networking >
     **Buy a Domain**. Railway runs its DNS, so attaching subdomains needs no records; WHOIS privacy
     and auto-renewal are on by default; a new domain cannot be transferred out for 60 days.
   - **At a registrar** whose DNS supports CNAME flattening or ALIAS records (for example Cloudflare
     Registrar, Namecheap, DNSimple), if you want the domain outside Railway.
3. **Check your Railway plan**: the Trial plan allows one custom domain in total, which is not
   enough; the Hobby plan allows two per service (one each is enough here) and Pro twenty.
4. **Attach the subdomains.** For each public service: Settings > Networking > Public Networking >
   **+ Custom Domain**, enter `<role>.<domain>` (`app`, `index`, `pay`, `verify`, `meter`, `notary`,
   `scout`, `bureau`, `lapse`) and pick the service's port from the table above. With an outside
   registrar, add the **CNAME and TXT records** Railway shows (both are required). Railway issues the
   TLS certificate, usually within an hour of DNS updating. If the DNS is on Cloudflare, either keep
   the records DNS-only (recommended: no proxy in front of the SSE feed and payment headers) or, if
   proxied, set SSL/TLS to **Full** (not Full (Strict)).
5. **Set `PUBLIC_DOMAIN`** (Project > Settings > Shared Variables) to the domain, without `https://`,
   and deploy. Every service builds its URLs and CORS origins from it.
6. **Check**: `curl https://app.<domain>/healthz` and the same for each role.

## First deployment, in order

1. **Postgres.** Add one PostgreSQL service named `Postgres` to the project. Nothing else is needed:
   the facilitator and the indexer both use its `DATABASE_URL` (`${{Postgres.DATABASE_URL}}`), and
   each one's migration step creates its own schema (`facilitator`, `indexer`) with its tables and
   its `schema_migrations` table there, and every connection of its pool selects that schema. The
   database user needs the CREATE privilege on the database (Railway's default user has it).
2. **Shared variables**: `PUBLIC_DOMAIN`, `BUREAU=<13064,0>` and `ANTHROPIC_API_KEY` (above).
3. **Create the services** from the GitHub repository, one per row of the table: Root Directory
   empty, the `variables` of its `services.json` entry (including `RAILWAY_DOCKERFILE_PATH` and
   `PORT`), its health check path (`/healthz`; `/health` for `cvs`), a volume at `/data` where the table says so, and
   replicas 1 where `services.json` says 1. Give public services their custom domain; leave `cvs`
   and the two tab-gates without a public domain. `deployTier` 1 is this first deployment
   (`FIRST_TIER` in `topology.ts`); its `variables` reference only first-tier services and Postgres,
   because Railway renders a reference to a service that does not exist yet as an empty string. The
   `variablesAfterAgents` of a first-tier service (the indexer's `TAB_GATE_URLS`) wait for step 7.
4. **Secrets**: `scripts/deploy/railway-secrets.ts` (above), with `--service` for each first-tier
   service (the second tier's keyd keys exist only after register-agents).
5. **Deploy** `facilitator`, `cvs`, `verifier`, `indexer` and `web`. The agents and tab-gates come
   after registration, because they need the agents' token ids and pinned cards.
6. **Register the agents** (docs/runbooks/onboarding.md):
   `pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain> --execute`. It stops at
   `pending_hosting` once each card is built. Copy each agent's cards into `infra/cards/<role>/`
   (both Lapse agents into `infra/cards/lapse/`), commit them, and fill in the variables marked
   `<set after register-agents>` in `services.json` (token ids, `CARD_SHA256`, `SELLERS`).
7. **Deploy** `tab-gate-meter`, `tab-gate-notary`, `meter`, `notary`, `scout`, `bureau` and `lapse`,
   set the `variablesAfterAgents` of the first-tier services (the indexer's `TAB_GATE_URLS`) and
   redeploy them, then run `register-agents.ts` again to finish the badge and the seller registrations. Buyers'
   owners then open the consent URL it prints (`https://app.<domain>/line/<token>#p=…`), and the
   `LINE_ID` of `scout` and `lapse` is set once the line is open.

## Staging status (RAILWAY, 20 Nov 2026)

The first tier runs on Railway: `facilitator`, `cvs`, `verifier`, `indexer` and `web`, with
`Postgres`, in project `opentab`, environment `production`, region `sfo`, one replica each. It has
sent no transactions. No service has a public or Railway domain, so nothing outside Railway reaches
them; the only call between them is the indexer reading the facilitator's `/metrics`. The indexer
has no ANCHOR key, and `cvs` anchors and the verifier attests only when asked. Plan: Hobby, billed by
usage, no usage limit set.

The facilitator holds the SPONSOR and SPONSOR2 keys, the same accounts the local golden path and the
nightly run send from. Two senders on one account collide on its nonce, so nothing should send it
requests that make it transact (`/settle`, `/redeem`, `/sponsor/submit`, `/relay`) while those runs
use the accounts.

**Source.** A clean `git archive` of commit `703bb86`, uploaded with `railway up --detach --service
<name>` (no GitHub connection): `facilitator`, `cvs`, `indexer` and `web` at 03:24–03:25 UTC, the
verifier again at 07:06 UTC from a fresh archive of the same commit. That rebuild took every layer
from the cache of the verifier's 03:25 build, `COPY . .` included, so both uploads had the same
files. Each service built with its Dockerfile (`RAILWAY_DOCKERFILE_PATH`; the service's builder
setting still says Railpack). Every image manifest says `linux/amd64`, `cvs` included (native, no
emulation).

**Variables.** Shared: `PUBLIC_DOMAIN=useopentab.com`, the planned domain (not registered yet, so no
custom domain is attached), and `BUREAU=<13064,0>`. Each service's variables equal the `variables`
of its `services.json` entry (compared with Railway's unrendered values at 07:12 UTC);
`DATABASE_URL` is `${{Postgres.DATABASE_URL}}`. The indexer's `TAB_GATE_URLS` waits for the second
tier (`variablesAfterAgents`). Its `EXPECTED_BUREAU_MODULE` is set, and the running `703bb86` build
does not read it yet. Secrets were set with `scripts/deploy/railway-secrets.ts --service <name>`:

- `facilitator`: the SPONSOR and SPONSOR2 exports (689 bytes each).
- `cvs`: the ANCHOR export.
- `verifier`: `KEYD_KEY__ATTESTOR` (the keyd key `bureau-attestor`, above), and the
  `subject-hmac.key` and `audit.key` files, created on 20 Nov in `~/opentab-keys/verifier/` with
  `docs/runbooks/verifier.md`, step 1 (`openssl rand -hex 32`). Back both up: a new
  `subject-hmac.key` unlinks T1/T2 standing from past lines, and without `audit.key` the audit
  records cannot be read.

Not set: the indexer's optional ANCHOR key (above), the verifier's optional `REOWN_PROJECT_ID`, and
`ANTHROPIC_API_KEY`, which the first tier does not use. The project's sealed shared
`ANTHROPIC_API_KEY` is still a staged change that has not been deployed (added 19 Nov).

**The verifier's first deployment** (03:25 UTC) built, then failed its health check 11 times in 5
minutes: `verifier failed to start: ConfigError: invalid configuration: SUBJECT_HMAC_KEY_FILE:
Invalid input: expected string, received undefined; AUDIT_KEY_FILE: …`. None of its secrets was
set: the two key files did not exist yet, and `topology.ts` named the attestor key `attestor`,
while the allow-listed key is named `bureau-attestor`, so the script found no file. `topology.ts`
now names `bureau-attestor`. After the secrets were set, the 07:06 deployment passed.

**Deployments.** Build time runs from the build's first log line to the pushed image; deploy time
from the deployment's creation to the passed health check.

| Service | Build | Health check | Deploy | Startup log |
|---|---|---|---|---|
| `facilitator` | 44 s (pnpm install 3.3 s; image push 30 s) | `/healthz` passed on the first attempt | SUCCESS, 83 s | two secret files materialized (689 bytes each), re-exec without them, `ledger migrated` (schema `facilitator`, version 1), `facilitator listening` on 8402 with sponsor SPONSOR, relay SPONSOR2, bureau `<13064,0>` |
| `cvs` | 6 s | `/health` on 8001 passed on the first attempt | SUCCESS, 31 s | ANCHOR export materialized; transaction submitter initialized for ANCHOR (account nonce 1); monitoring on `[::]:8001`, API on `[::]:8000` |
| `verifier` | 19 s at 03:25; 2 s at 07:06 (cached) | 03:25: failed (above); 07:06: `/healthz` passed on the first attempt | FAILED at 03:25; SUCCESS at 07:06, 32 s | three secrets materialized (two 65-byte files and the keyd key `bureau-attestor`), re-exec without them, `keyd ready; key files removed` (keyd uid 1001, service uid 1000), `listening` on 8080 with `attestorKey` `4caeea7e…ca49`, `ci` false |
| `indexer` | 20 s | `/healthz`: attempt 1 `service unavailable` (it listens after the genesis check and the migration), attempt 2 passed | SUCCESS, 69 s | `database migrated` (schema `indexer`, version 1), `indexer listening` (bureau start height 50,981,655), `cis8004 bootstrap done` (1314 agents) |
| `web` | 20 s (`vite build` 0.4 s) | `/healthz` passed on the first attempt | SUCCESS, 53 s | `listening` on 8080, network `testnet`, bureau index 13064 |

**Health at 07:07–07:11 UTC**, read inside the containers (`railway ssh`, a node `fetch` to
`127.0.0.1`). The `cvs` image has no shell, so it was read from the verifier over the private
network.

- `facilitator`: 200 `ok`, no alarms, database `ok`, sponsor and relay balances above their low
  floats. Its log has no line after startup other than `railway ssh` sessions.
- `cvs`: `http://cvs.railway.internal:8001/health` answered 200 `Ok`; the API port 8000 answered too.
- `verifier`: 200 `{"ok":true}`.
- `web`: 200 `ok`.
- `indexer`: 200 `degraded`, because its follower is catching up: at 07:10 it was at height
  51,005,514, 44,504 blocks behind the tip. It followed 23,859 blocks in its first 3 h 45 min
  (about 1.8 per second) while the tip moved about 0.5 per second, so at that rate it needs about
  10 more hours. Its badge checks get HTTP 429 from the public node (536 warnings in 3 h 45 min).
- Code defect, not fixed here: the indexer's CIS-8 backfill cannot finish. From 04:18 UTC it failed
  every few minutes (64 times by 07:08) on `tx fe8958103e0b…6eb90b4d: undecodable cis8 event #0:
  unknown CIS-8 event tag 234`, a transaction that upgraded `<12801,0>` (block 46,650,578, 10 Aug
  2026). `@opentab/codec` (`packages/codec/src/registry-events.ts`) decodes the CIS-8 tags 231, 232,
  233 and 235 only, and `services/indexer/src/ingest/cis8Backfill.ts` restarts the whole backfill.
  Between attempts `/healthz` shows `cis8: failed: …`. The follower starts above that block, so it is
  not affected.

Inside the `facilitator` and `verifier` containers (07:12 UTC): `x86_64`. PID 1 (the entrypoint,
root) has no `SECRET_FILE__*` or `KEYD_KEY__*` variable in its environment, and neither has any
service or keyd process. The service runs as uid 1000 and the verifier's keyd as uid 1001. The
secrets directory on the `/dev/shm` tmpfs is root's and `0711`; the secret files are `0600` and
owned by `node`; the verifier's key files are gone and its `run/` directory is keyd's (`0710`, group
`node`). A `railway ssh` session itself gets the service's variables, the base64 secrets included,
which is the same access as reading the variables in the dashboard.

**Domains.** None. Railway runs health checks inside its network, so no Railway domain was
generated. The topology gives these services public URLs, all on the custom domain: `pay`
(facilitator, port 8402), `verify` (verifier, 8080), `index` (indexer, 8080) and `app` (web, 8080).
`cvs` stays private.

**Costs observed** at 07:10 UTC, 3 h 45 min after the start. Memory: indexer 0.80 GB (0.20 GB at
03:32, 0.43 GB at 05:00, 0.74 GB at 07:00: it grew by about 0.15 GB an hour while it caught up; not
yet known whether that stops once it has), verifier 0.24 GB, facilitator 0.23 GB, web 0.18 GB,
Postgres 0.07 GB, `cvs` 0.02 GB; 1.54 GB in all. CPU: the indexer 0.25 to 0.45 vCPU while it
catches up, the others under 0.01 vCPU together. At Railway's $10 per GB-month and $20 per
vCPU-month that is about $15 per month for memory plus $5 to $9 for the indexer's CPU while it
catches up. The volumes hold 83 MB (verifier) and 193 MB (Postgres). The workspace, which other
projects share, had used $9.88 this billing period, more than the Hobby plan's included $5, so this
usage is billed. Watch the indexer's memory.

**Left before the domain:**

- Back up `~/opentab-keys/verifier/subject-hmac.key` and `audit.key`.
- `scripts/testnet/register-agents.ts` and `docs/runbooks/onboarding.md` still name the Bureau's
  attestor key `attestor`; the allow-listed key is `bureau-attestor`.
- The CIS-8 backfill defect (above).
- Decide whether the indexer anchors; ANCHOR also pays the `cvs` anchors.

**Left after the domain:**

- Register `useopentab.com`, or set `PUBLIC_DOMAIN` to the chosen name and redeploy the five
  services.
- Attach `app`, `index`, `pay` and `verify` as custom domains on their services, with the ports
  above. With an outside registrar, add the CNAME and TXT records Railway shows; a domain bought in
  Railway needs none. Then `curl https://<role>.<domain>/healthz` for each.
- Deploy the staged `ANTHROPIC_API_KEY`, run register-agents with `--domain`, and deploy the second
  tier (`tab-gate-meter`, `tab-gate-notary`, `meter`, `notary`, `scout`, `bureau`, `lapse`) with its
  volumes and secrets. Attach `meter`, `notary`, `scout`, `bureau` and `lapse`. Set the indexer's
  `TAB_GATE_URLS` (`variablesAfterAgents`) and redeploy it.

## Local image check (LOCAL, 19–20 Nov 2026)

Nothing in this check went to Railway or to the chain. It ran on a developer Mac (Apple silicon,
Docker Desktop 29.9.1), so the Node images are `linux/arm64` and `cvs` is `linux/amd64` under
emulation; Railway builds `linux/amd64`.

**Build.** `docker build -f <Dockerfile> -t opentab/<service>:local .` from the repository root
built `facilitator` cold in 472 s (mostly downloads) and `cvs`. On this link (often about 0.1 MB/s
to the npm registry), pnpm's default 60 s fetch timeout then failed the shared `pnpm install` three
times on the largest tarballs, so the images below were built with `docker buildx bake` from a copy
of the repository whose `pnpm-workspace.yaml` adds only `fetchTimeout`, `fetchRetries` and
`networkConcurrency` (LOCAL, not committed). The Dockerfiles and every other file were the
repository's. After the fixes below, all eleven Node images were rebuilt the same way from the
repository as of 23:19 UTC on 19 Nov (1452 s, one shared install for ten of them, one for `web`) and
the smoke run was repeated with the same results; on `docker stop` every container exited 0 except
`indexer` and `cvs` (137, see Open).

| Service | Image | Health check | Result |
|---|---|---|---|
| `facilitator` | 1.08 GB | `/healthz` | 200 |
| `cvs` | 40 MB | `/health` on 8001 | 200 |
| `verifier` | 1.08 GB | `/healthz` | 200 |
| `indexer` | 1.08 GB | `/healthz` | 200 (`degraded` while it bootstraps) |
| `tab-gate-meter`, `tab-gate-notary` | 1.08 GB | `/healthz` | 200 |
| `meter` | 1.08 GB | `/healthz` | 200 (first two starts got HTTP 429 from the public node) |
| `notary` | 1.08 GB | `/healthz` | 200 (needs the facilitator reachable at start) |
| `bureau` | 1.08 GB | `/healthz` | 200 |
| `scout`, `lapse` | 1.08 GB | `/healthz` | 200 |
| `web` | 1.09 GB | `/healthz` | 200 (`vite build` in the image) |

**Smoke run.** Each image was started the way Railway would start it: one Docker network; a
`postgres:17` container holding the `facilitator` and `indexer` databases (since 20 Nov they share
one database; see the re-check below); the variables of its
`services.json` entry with `PUBLIC_DOMAIN=example.invalid` and private domains pointing at the other
containers; a volume at `/data` where the table above says so; and THROWAWAY secrets as
`SECRET_FILE__*` / `KEYD_KEY__*` base64 variables (fresh keyd keys, random 32-byte keys, wallet
exports with random keys). Placeholders: `<set after …>` became `0`; `CARDS_DIR` and `CARD_SHA256`
were unset (the agents serve their development card); the tab-gates used the CI sellers 1311 and
1312, which are registered in `<13064,0>`, because tab-gate refuses to start for an unregistered
seller. The facilitator's `/healthz` reads the sponsor and relay balances and answers 503 for an
account that does not exist, so the throwaway exports for the facilitator, Scout and Lapse name the
public address of the account they stand in for (SPONSOR, SPONSOR2, W_scout, W_lapse1); their random
keys cannot sign for those accounts, and no transaction was sent. `ANTHROPIC_API_KEY` was not set.

Checked inside each running container:

- keyd and the service (and its children) run as uid 1000 (since 20 Nov keyd runs as uid 1001; see
  the re-check below). Nothing under `/repo` is owned by or
  writable for uid 1000: creating a file in `/repo` or `/repo/node_modules`, or opening
  `infra/entrypoint.mjs` or a package source for writing, fails with `EACCES`. `/data` belongs to
  uid 1000 and is writable.
- Secret files are `0600` in a `0700` directory on the `/dev/shm` tmpfs.
- No `SECRET_FILE__*` or `KEYD_KEY__*` variable is in the environment of keyd, the service or its
  children. The entrypoint (PID 1, root) kept them in its own initial environment; uid 1000 got
  `EACCES` reading `/proc/1/environ` (since 20 Nov the entrypoint re-executes itself without them;
  see the re-check below).
- In `verifier`, both tab-gates, `scout` and `lapse`, keyd's socket is
  `/dev/shm/opentab-*/run/keyd.sock` (`0600`, uid 1000), `KEYD_SOCKET` points at it, and the key
  files are gone.
- `cvs` runs as the image's `nonroot` user (uid 65532); the ANCHOR export is a `0600` file in a
  `0700` directory on `/dev/shm`, and the base64 variable is not in the service's environment.

Found and fixed (with tests): the `cvs` image did not build on arm64 (`no match for platform in
manifest`), so both stages are now pinned to `linux/amd64`; the `.dockerignore` excluded only the root
`target`, now `**/target` (the verifiable build of `tab_bureau` writes under
`contracts/tab_bureau/target`); and on SIGTERM the entrypoint treated keyd's normal exit as a
failure, exited 1 and ended the container before the service had shut down (see above).

Open: the indexer took more than 10 s to stop after logging `indexer stopping` (`docker stop`
killed it, exit 137); `cvs` (Concordium's binary as PID 1, after `exec`) did not stop on SIGTERM
within 10 s either (137); `notary` exits at start when the facilitator is unreachable (`no supported
payment kinds`), so the facilitator must be up first, as the deployment order above has it; the images include devDependencies (vitest, typescript, vite), because `tsx`,
which runs every service, is a root devDependency (`node_modules` is 519 MB of the 1.08 GB); `cvs`
had no Railway health check. The indexer's shutdown and the `cvs` health check have since been
addressed in code (see Follow-ups below).

### Re-check (LOCAL, 20 Nov 2026): one database, the entrypoint re-exec, keyd as its own user

Nothing went to Railway or to the chain; the services only read the public testnet node. Same Mac.

- **Images.** A full rebuild of `facilitator` and `indexer` (`docker buildx bake`, with the same LOCAL
  fetch settings as above) stalled in `pnpm install` on this link (63 of 287 packages after 14
  minutes, downloads failing with `error (23)` and `UND_ERR_BODY_TIMEOUT`) and was stopped. The two
  images were instead built FROM the 19 Nov images with the current repository sources copied over
  (`COPY . /repo/`). `pnpm-lock.yaml` and both services' `package.json` were byte-identical to the
  ones those images were installed from, so the dependencies are the same.
- **One database.** One `postgres:17` container with one database (`opentab`; no other database was
  created). Both services got the same `DATABASE_URL`, and THROWAWAY wallet exports (random keys,
  the public addresses of SPONSOR and SPONSOR2) as `SECRET_FILE__*` variables.
- **First start.** The facilitator logged `ledger migrated` (schema `facilitator`, version 1), the
  indexer `database migrated` (schema `indexer`, version 1); `/healthz` answered 200 on both (the
  indexer `degraded` while it bootstraps). The database held 2 tables in `facilitator`, 17 in
  `indexer` and none in `public`; each schema's `schema_migrations` held version 1.
- **Restart.** The facilitator came back without applying a migration. The indexer's first restart
  exited 1 at start with `Received HTTP status code 429` from the public testnet node; started again
  70 s later, it came back without applying a migration and `/healthz` answered 200.
- **Environment.** In both containers `/proc/1/environ` (the entrypoint, root) held no
  `SECRET_FILE__*` or `KEYD_KEY__*` variable, and the services ran as uid 1000.
- **keyd as its own user.** The 19 Nov `tab-gate-meter` image with the new `infra/entrypoint.mjs`
  mounted over its own, a THROWAWAY keyd key, and a probe in place of the service: keyd ran as uid
  1001 and the probe as uid 1000. The probe got `EACCES` reading `/proc/1/environ` and keyd's
  `/proc/<pid>/environ` and `/proc/<pid>/mem`, listing the secrets directory, `run/` and
  `/data/keyd-state`, and `EPERM` renaming `/data/keyd-state`; it created, renamed and deleted its
  own file in `/data` (`01771`, `root:1000`). keyd's socket was `0660`, `1001:1000`, and keyd's
  `status` call answered over it; the key files were gone. `docker stop` exited 0.
- **Still open.** After logging `indexer stopping`, the indexer did not exit within
  `docker stop -t 15` (exit 137), as on 19 Nov.

### Follow-ups (20 Nov 2026; CI tests only, not re-run in containers or on Railway)

- **Indexer shutdown.** One stop signal now cancels the follower's block streams
  (`getBlockTransactionEvents`) and every chain wait or read in flight; the follower finishes the
  block it is writing and starts no other; `stop()` waits at most 3 s for the jobs; `main.ts` then
  closes the Postgres pool and exits explicitly (0, or 1 when a step fails or the whole shutdown
  takes more than 6 s, below the entrypoint's 8 s grace). Tests: `services/indexer/test/shutdown.test.ts`
  (stop against a node whose reads never answer returns in under 4 s), `follower.test.ts`,
  `retry.test.ts`, `grpc.test.ts`, `badges.test.ts`. The `docker stop` check above has not been repeated.
- **Startup reads under rate limits.** The genesis check of the facilitator, verifier, indexer,
  Meter and Notary (and Notary's `agentWallet` read) retries transient node errors (HTTP 429,
  deadline exceeded, dropped connections) with backoff and jitter, up to 10 attempts within 2
  minutes (`startupRead` in `@opentab/registry`), and logs each retry (`node read retry`). A wrong
  genesis still stops the start at once. The Bureau retries for 30 s and then starts without the
  node, as before. tab-gate's genesis check is not changed yet.
- **`cvs` health check.** Set in `topology.ts` (above).

## Files

| Path | What it is |
|---|---|
| `infra/railway/topology.ts` | the deployment as data (edit this) |
| `infra/railway/render.ts`, `generate.ts` | renders `services.json` and the Dockerfiles; `--check` for CI |
| `infra/railway/services.json` | generated: every service, its variables and its secret variables |
| `infra/entrypoint.mjs` | the container entrypoint (secrets to tmpfs, keyd, privilege drop) |
| `infra/cvs/` | the credential-verification-service image and its entrypoint |
| `infra/cards/<role>/` | onboarding's pinned agent cards, served by each agent (`CARDS_DIR`) |
| `scripts/deploy/railway-secrets.ts` | sets the secret variables from the local key files |
| `infra/test/` | tests of the topology, the generated files, the entrypoint and the secrets script |
