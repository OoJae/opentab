# Runbook: backup and restore

What a rebuild from the repository cannot bring back, and how to get it back. Written 29 Nov 2026.
**No restore has been rehearsed on this project yet**, and `railway ssh` transfers follow the Railway
CLI's documentation: rehearse once on a scratch Railway environment before relying on this.

## What is at stake

| What | Where | Without a backup |
|---|---|---|
| The indexer's tables, the facilitator's ledger and budgets, the review requests | the `Postgres` service | the indexer re-indexes from the chain, about a day; the facilitator's ledger (spend per day, recorded replies) and the review requests are gone |
| Each tab-gate's receipt store | `tab-gate-meter`, `tab-gate-notary` volumes | the seller loses its evidence: receipts it needs to prove a default |
| keyd's lane state and audit log | the volumes of `verifier`, the tab-gates, `scout`, `lapse`, `lapse-3` | keyd treats the state as restored (below) and holds each lane until a seller receipt resyncs it |
| The verifier's database | `verifier` volume | pending and past verification requests |
| Scout's reports, the Bureau's DRP-1 nonces, the uptime samples | `scout`, `bureau`, `uptime` volumes | published reports, replay protection for DRP-1 requests, the measured availability |
| `subject-hmac.key` and `audit.key` | the operator's laptop and the verifier's Railway variables | a new `subject-hmac.key` unlinks T1/T2 standing from past lines; without `audit.key` the audit records cannot be read |

Account keys and session keys are not in this backup: they are in the operator's key directory
and Railway variables ([`SECURITY.md`](../../SECURITY.md)), and must be kept there.

## Taking a backup

From a laptop logged in to the Railway CLI and linked to the project (`railway link`), with the
PostgreSQL client tools (`pg_dump`, `pg_restore`, as new as the server) installed:

```sh
pnpm exec tsx scripts/ops/backup.ts              # dry run: prints each step and command, copies nothing
pnpm exec tsx scripts/ops/backup.ts --execute    # copies into ~/opentab-backups/<UTC time>/
#   [--out <dir>] [--only postgres,volumes,verifier-keys] [--service scout,uptime]
```

It writes one private (`0700`) directory with a `manifest.json` of sizes and SHA-256s:

1. `postgres/postgres.dump`: `pg_dump` run through `railway run --service Postgres`. pg_dump reads
   `DATABASE_PUBLIC_URL` from its own environment, so the URL is never printed or written.
   `pg_restore --list` checks the dump reads back.
2. `volumes/<service>.tar.gz`: each Railway volume, through `railway ssh`. SQLite databases are
   copied with SQLite's backup API (consistent while the service writes). keyd's generation marker
   (`keyd-state/generation.json`), sockets and SQLite side files are left out. `tar -tzf` checks
   each archive, and an archive holding the keyd marker is refused.
3. `verifier-keys/`: `subject-hmac.key` and `audit.key` from `~/opentab-keys/verifier/` (or
   `OPENTAB_KEYS_DIR`), copied byte for byte at `0600` and never printed.

Then move the directory off the laptop, to an encrypted drive or a password manager's file store,
and delete the local copy: it holds two keys and personal data (review contacts in the dump).

Take one before the deploy freeze ([`freeze.md`](freeze.md)) and after any change to a volume's
contents that matters (a drill, a settlement run).

Railway also keeps its own volume backups (each service's Volume tab). They restore in place and
come first for a volume. This backup is the copy off Railway.

## Restoring

### Postgres

```sh
railway run --service Postgres -- sh -c 'pg_restore --clean --if-exists --no-owner --dbname "$DATABASE_PUBLIC_URL" "$1"' sh postgres.dump
```

Then redeploy `indexer` and `facilitator`. The indexer goes on following the chain from where the
dump left it; its migrations run at start.

### A volume

Prefer Railway's own volume backup of that service. From this archive instead: stop the service
(deploy it once with the start command `sleep infinity`), `railway ssh` into it, unpack the archive
into the volume, give the files their owners back (the service's files `node`, uid 1000;
`keyd-state` uid 1001), restore the start command and redeploy.

### keyd after any volume restore

keyd must never sign an old lane position twice. It finds out that its state was restored in one of
two ways:

- **From this archive.** The generation marker is not in it, so at its next start keyd sees "the
  generation marker is missing", marks every recorded lane unsynced, and holds each one until a
  seller receipt, sent with the buyer-signed voucher it answers, resyncs it. Nothing to set.
- **From a Railway volume backup.** On Railway each keyd's marker is on its volume, so it comes back
  with the state and keyd cannot see the restore by itself. Tell it, once:

  1. Before keyd starts on the restored volume, set `KEYD_RESTORED` on the service to the date and
     time of this restore, ISO 8601 to the minute at least, for example `2026-11-29T10:00Z`. Use a
     new value for every restore: `1` and a bare date are refused, and a value keyd has applied
     before does nothing.
  2. Deploy the service.
  3. Check that keyd applied it, from a shell in the container (`railway ssh --service <name>`):

     ```sh
     node /repo/packages/keyd/bin/opentab-keyd.mjs status --socket /dev/shm/opentab-*/run/keyd.sock
     ```

     It must show `restored` and the unsynced lanes. A warning that the flag was not applied means
     the value was used before: set a new one and redeploy.
  4. Remove `KEYD_RESTORED` and redeploy. `status` warns while it is left set.

Never set `KEYD_INIT=1` on a service whose keyd has run before. It is for keyd's very first start
only: once a state exists it is ignored and `status` warns until it is removed, but left set, a
later lost or unmounted volume would look like a first start. Without it, a missing state and
marker count as a restore from nothing, which is safe.

The buyer side resyncs on its own: a tab whose lane keyd holds asks the seller for its snapshot
(`GET /tab/:id`), verifies each receipt and the voucher it answers, and passes both to keyd
(`packages/client/README.md`).

### keyd's audit log

keyd never prunes its audit log. When it starts on a log of 64 MiB or more it seals it unchanged as
`audit.<seq>.jsonl` and starts a new log that continues the hash chain. To keep the volume small,
move the oldest sealed segments off it and keep them with the backups, after checking the chain:

```sh
node /repo/packages/keyd/bin/opentab-keyd.mjs audit-verify --state-dir /data/keyd-state
```

`status` warns from half of the 512 MiB limit; a restart seals the log.

### The verifier's keys

Set them again on the verifier with `scripts/deploy/railway-secrets.ts --service verifier`, from the
backed-up `verifier-keys/` copied back to `~/opentab-keys/verifier/` (`0600`).

### Rolling keyd back to an image from before 29 Nov 2026

keyd from 29 Nov 2026 on writes fields older versions refuse (`state_corrupt`). Before deploying an
older image on a volume the new keyd has written: stop the service, then, in the volume,

```sh
jq -c 'del(.restoreFlag) | .tabs[].lanes[] |= (del(.issuedAt) | if .boundary then .boundary |= del(.bound) else . end)' state.json > state.json.new
```

and replace `state.json` with it (mode `0600`, the same owner, uid 1001). Older versions also do not
know the audit log's `rotated` entry: move sealed segments, and a log that begins with `rotated`,
aside first. The keyd README has the details (`packages/keyd/README.md`, "Rolling back").
