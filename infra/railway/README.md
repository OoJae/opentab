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
| `cvs` | Concordium credential-verification-service 0.3.1 | `infra/cvs/Dockerfile` | 8000 | private | | |
| `verifier` | the Bureau consent attestor | `services/verifier/Dockerfile` | 8080 | `verify` | attestor key | `/data` |
| `indexer` | indexer and standing API | `services/indexer/Dockerfile` | 8080 | `index` | | |
| `tab-gate-meter` | Meter's tab-gate (`PRICES` = Meter's table) | `services/tab-gate/Dockerfile` | 8403 | private | `meter` | `/data` |
| `tab-gate-notary` | Notary's tab-gate (`PRICES` = Notary's table) | `services/tab-gate/Dockerfile` | 8403 | private | `notary` | `/data` |
| `meter` | Meter (seller) | `agents/meter/Dockerfile` | 8080 | `meter` | | |
| `notary` | Notary (seller) | `agents/notary/Dockerfile` | 8080 | `notary` | | |
| `scout` | Scout (buyer) | `agents/scout/Dockerfile` | 8080 | `scout` | `scout` | `/data` |
| `bureau` | Bureau (operator agent, DRP-1) | `agents/bureau/Dockerfile` | 8080 | `bureau` | | |
| `lapse` | Lapse-1/Lapse-2 (STAGED) | `agents/lapse/Dockerfile` | 8080 | `lapse` | `lapse1` | `/data` |
| `web` | the web app | `apps/web/Dockerfile` | 8080 | `app` | | |

`api.<domain>` is reserved for a stand-alone tab-gate put directly in front of an HTTP API; OpenTab's
own sellers don't use it (each agent's public edge forwards tab routes to its private tab-gate, so
buyers dial `meter.<domain>` and `notary.<domain>`). The DRP-1 complaint-pack builder has no service
of its own: the Bureau serves it at `POST /v1/drp/packs`, and `services/drp` is a CLI.

Every service listens on `::` (IPv4 and IPv6), reads `PORT` (set explicitly so the domain's target
port matches), answers its health check path, and logs JSON lines without secrets. Services with a
volume, and the indexer, facilitator and Notary (in-process state), run **one replica**.

## How secrets reach a container

Railway has no secret files. Each secret arrives as a base64 variable, and
[`infra/entrypoint.mjs`](../entrypoint.mjs), the `ENTRYPOINT` of every Node image, turns it back into
a file before anything else starts:

- `SECRET_FILE__<VAR>=<base64>` is written to a fresh `0700` directory on `/dev/shm` (a tmpfs; the
  entrypoint refuses any other place) as a `0600` file, and `<VAR>` is set to its path. For example
  `SECRET_FILE__SPONSOR_KEY_FILE` sets `SPONSOR_KEY_FILE`.
- `KEYD_KEY__<LABEL>=<base64 of a keyd key file>` becomes `<dir>/keyd/<name>.key.json`. When there is
  at least one, the entrypoint starts keyd (`opentab-keyd serve`) on a Unix socket in `<dir>/run`,
  with its lane state on the volume (`KEYD_STATE_DIR=/data/keyd-state`, which must survive restarts),
  waits for the socket, deletes the key files (keyd holds the keys in memory) and sets `KEYD_SOCKET`
  for the service.
- Every `SECRET_FILE__*` and `KEYD_KEY__*` variable is removed from the environment before keyd or
  the service starts; keyd gets only its own `KEYD_*` settings.
- The image starts as root so a Railway volume is writable; the entrypoint gives the volume to the
  `node` user and runs keyd and the service as `node`. When either exits, it stops the other, deletes
  the secrets directory and exits, and Railway restarts the container.

Bad input fails closed: a malformed base64 value, a variable that would also be set directly, a
protected target (`PATH`, `NODE_*`, `LD_*` and so on) or a key file without a valid name stops the
container before anything runs. Logs name variables and byte counts only.

The `cvs` image (Concordium's, with no shell or Node.js) uses [`infra/cvs/entrypoint.sh`](../cvs/entrypoint.sh)
under a static busybox for its one secret, the ANCHOR account's export.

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
`REOWN_PROJECT_ID`); the dry run lists them. Variables are staged (`--skip-deploys`): review and
deploy the changes in the dashboard. To rotate a key, replace the file and run the script again for
that service.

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

1. **Postgres.** The project's Postgres server holds two databases, because the facilitator and the
   indexer each keep a `schema_migrations` table: `railway connect Postgres`, then
   `CREATE DATABASE facilitator;` and `CREATE DATABASE indexer;`.
2. **Shared variables**: `PUBLIC_DOMAIN`, `BUREAU=<13064,0>` and `ANTHROPIC_API_KEY` (above).
3. **Create the services** from the GitHub repository, one per row of the table: Root Directory
   empty, the variables of its `services.json` entry (including `RAILWAY_DOCKERFILE_PATH`), the
   health check path `/healthz` (none for `cvs`), a volume at `/data` where the table says so, and
   replicas 1 where `services.json` says 1. Give public services their custom domain; leave `cvs`
   and the two tab-gates without a public domain.
4. **Secrets**: `scripts/deploy/railway-secrets.ts` (above).
5. **Deploy** `facilitator`, `cvs`, `verifier`, `indexer` and `web`. The agents and tab-gates come
   after registration, because they need the agents' token ids and pinned cards.
6. **Register the agents** (docs/runbooks/onboarding.md):
   `pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain> --execute`. It stops at
   `pending_hosting` once each card is built. Copy each agent's cards into `infra/cards/<role>/`
   (both Lapse agents into `infra/cards/lapse/`), commit them, and fill in the variables marked
   `<set after register-agents>` in `services.json` (token ids, `CARD_SHA256`, `SELLERS`).
7. **Deploy** `tab-gate-meter`, `tab-gate-notary`, `meter`, `notary`, `scout`, `bureau` and `lapse`,
   then run `register-agents.ts` again to finish the badge and the seller registrations. Buyers'
   owners then open the consent URL it prints (`https://app.<domain>/line/<token>#p=…`), and the
   `LINE_ID` of `scout` and `lapse` is set once the line is open.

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
