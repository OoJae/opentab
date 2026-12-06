# Runbook: the verifier and Bureau attestor

The verifier is the Bureau consent attestor (`services/verifier`) in front of Concordium's
`credential-verification-service:0.3.1` (`cvs`), which anchors CCDVRA/CCDVAA records from the
ANCHOR account. The API and its checks are documented in `services/verifier/README.md`.

**The consent page needs desktop Chrome with the Concordium Browser Wallet extension.** There is no
mobile path: the page does not use WalletConnect, so no Reown project id is needed.

There are two ways to run it:

- **Hosted (Railway)**: the deployment behind `verify.useopentab.com`. keyd holds the attestor key.
- **Self-host or development (Docker Compose)**: Caddy as the HTTPS front and seed files for the
  attestor keys. This is not how the hosted attestor runs.

## Hosted deployment (Railway)

The services `verifier` and `cvs` are generated from `infra/railway/topology.ts`; deploying,
secrets and staging notes are in `infra/railway/README.md`.

- The attestor key is the keyd key `bureau-attestor` (public key `4caeea7e…ca49`,
  `config.attestors[0]` in `docs/deployments/testnet.json`). It arrives as `KEYD_KEY__ATTESTOR`; the
  entrypoint starts keyd beside the service and sets `KEYD_SOCKET`. No seed file is used.
- `subject-hmac.key` and `audit.key` come from step 1 below and arrive as
  `SECRET_FILE__SUBJECT_HMAC_KEY_FILE` and `SECRET_FILE__AUDIT_KEY_FILE`
  (`scripts/deploy/railway-secrets.ts`).
- ANCHOR's key export goes to `cvs` (`SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT`).
- `cvs` is reachable only on the private network: the API on 8000 (`CVS_URL`) and its monitoring
  `GET /health` on 8001 (`CVS_HEALTH_URL`).
- Settings that matter on Railway:

  | Variable | Value | Why |
  |---|---|---|
  | `TRUST_PROXY` | `railway` (or `1`, which means `railway` on Railway) | per-client limits key on `X-Real-IP`, which Railway's edge sets to the client address |
  | `OFFERED_TIERS` | `0` (the default) | T1 and T2 have never run on testnet; they are refused and left out of `/config` |
  | `CVS_HEALTH_URL` | `http://<cvs private domain>:8001/health` | without it, `/healthz` accepts any HTTP answer from the API port |
  | `ANCHOR_LOW_FLOAT_CCD` | 200 (the default) | `/healthz` reports `anchor_low_float` below it |

Check it:

```sh
curl -s https://verify.useopentab.com/healthz   # "status":"ok" and the deployed "commit"; "degraded" names its alarms
curl -s https://verify.useopentab.com/config    # keys, bureau, "tiers":{"individual":[0],"company":[0]}
```

`/healthz` answers 200 `degraded` (not an error) when `cvs` does not answer, keyd does not answer
or has stopped signing, ANCHOR's balance is low or has not been read for 5 minutes, or the daily
anchor budget is used up, so Railway's deploy check still passes. The uptime monitor
(`scripts/ops/uptime.ts`) counts any status other than `ok` as down, so it reports the alarm.
`/metrics` answers only a request straight from a loopback peer (no `Forwarded`, `X-Forwarded-For`
or `X-Real-IP` header) or the `METRICS_TOKEN_SHA256` bearer token: from a shell in the container
(`railway ssh --service verifier`), run
`node -e "fetch('http://127.0.0.1:8080/metrics').then(r=>r.text()).then(console.log)"`.

## Self-host or development (Docker Compose)

This deploys three containers on **testnet** with `services/verifier/docker-compose.yml`:

- `credential-verification-service:0.3.1`, which anchors from the ANCHOR account;
- the Bureau attestor (`services/verifier`), signing with seed files;
- Caddy, the public HTTPS front (`TRUST_PROXY=caddy`).

Only the attestor's public endpoints are reachable from outside.

### What you need

- A Linux host on amd64 (the 0.3.1 image is `linux/amd64` only) with Docker and Compose v2.
- A DNS name (for example `verifier.example.org`) whose A/AAAA record points at the host, with ports
  80 and 443 open. Caddy obtains the TLS certificate on its own.
- The **ANCHOR** account from `docs/runbooks/testnet-accounts.md`: funded from the faucet, with its key
  exported to `~/opentab-keys/ANCHOR.export` (chmod 600). Each anchor costs about €0.02.
- `tab_bureau` deployed, and its address.

### 1. Create the attestor's keys (outside the repository)

The hosted deployment needs only `subject-hmac.key` and `audit.key` from this step; keyd holds its
attestor key.

```sh
mkdir -p ~/opentab-keys/verifier && chmod 700 ~/opentab-keys/verifier
cd ~/opentab-keys/verifier
for f in attestor.seed subject-hmac.key audit.key; do openssl rand -hex 32 > "$f"; done
chmod 600 ./*
```

| File | What it is | If it is lost | If it leaks |
|---|---|---|---|
| `attestor.seed` | a self-hosted attestor's ed25519 seed | make a new one and re-allow-list it | remove it from `attestors` at once (`setAllowLists`) |
| `subject-hmac.key` | `k_bureau` for T1/T2 subject keys | T1/T2 standing no longer links to past lines; **back it up** | document numbers can be brute-forced from on-chain subject keys; rotate and record it in the threat model |
| `audit.key` | AES-256-GCM key of the audit records | the audit records can no longer be read | the audit records (ids and hashes only) can be read |

Optional, for the nightly E2E run, the flagged CI attestor:

```sh
openssl rand -hex 32 > ci-attestor.seed && chmod 600 ci-attestor.seed
openssl rand -hex 24 > ../ci-token && chmod 600 ../ci-token            # CI sends "Authorization: Bearer <token>"
printf %s "$(cat ../ci-token)" | shasum -a 256 | cut -d' ' -f1         # -> CI_TOKEN_SHA256
```

The service refuses to start if any key file can be read by group or others, or if the CI seed
equals the production seed.

### 2. Configure

```sh
mkdir -p ~/opentab-verifier-data && chmod 700 ~/opentab-verifier-data
cp services/verifier/.env.example services/verifier/.env   # git-ignored; holds paths, never keys
```

Fill in `services/verifier/.env`:

- `OPENTAB_UID` and `OPENTAB_GID`: the output of `id -u` and `id -g`.
- `VERIFIER_DOMAIN`.
- `ANCHOR_KEY_FILE=~/opentab-keys/ANCHOR.export` (written as an absolute path) and `ANCHOR_ACCOUNT`.
- `BUREAU_CONTRACT`.
- `VERIFIER_KEYS_DIR` (the directory from step 1) and `VERIFIER_DATA_DIR`.
- `CORS_ORIGINS` (the consent page's origin).
- For CI: `CI_ATTESTOR_SEED_FILE=/run/keys/ci-attestor.seed`, `CI_TOKEN_SHA256`, and
  `CI_OWNERS=<CI_OWNER address>`.

The compose file raises the verification service's timeouts for testnet. Its defaults suit a fast
local node, not a public testnet node:

| Setting | 0.3.1 default | Ours | Why |
|---|---|---|---|
| `…_TRANSACTION_EXPIRY` | 15 s | 300 s | an anchor must survive testnet block times and retries |
| `…_ANCHOR_WAIT_FOR_FINALIZATION_TIMEOUT` | 6 s | 60 s | verify waits for the CCDVRA to finalize |
| `…_SERVICE_REQUEST_TIMEOUT` | 15 s | 90 s | must exceed the finalization wait |
| `…_GRPC_NODE_REQUEST_TIMEOUT` | 5 s | 15 s | public node latency |
| `…_ACQUIRE_ACCOUNT_SEQUENCE_LOCK_TIMEOUT` | 5 s | 15 s | concurrent anchors share the ANCHOR nonce |

The attestor's `CVS_TIMEOUT_MS` (100 s) is longer than the service's request timeout.

### 3. Start

```sh
docker compose -f services/verifier/docker-compose.yml up -d --build
docker compose -f services/verifier/docker-compose.yml logs attestor   # "listening" with attestorKey
curl -s https://$VERIFIER_DOMAIN/healthz                                # "status":"ok"
curl -s https://$VERIFIER_DOMAIN/config                                 # keys, bureau, offered tiers
```

At startup the attestor checks that its node is on testnet (the genesis hash). `/metrics` and the
verification service are not exposed. To read metrics, run
`docker compose -f services/verifier/docker-compose.yml exec attestor node -e "fetch('http://127.0.0.1:8080/metrics').then(r=>r.text()).then(console.log)"`.
If you put your own reverse proxy on the attestor's host instead of the Compose stack's Caddy
container, `/metrics` stays closed to requests it forwards: they carry `X-Forwarded-For`. Set
`METRICS_TOKEN_SHA256` to read it through the proxy.

### 4. Put the attestor keys on chain (a new bureau or a new key)

The hosted attestor's key is already allow-listed (`docs/deployments/testnet.json`) and bound in
CIS-8. For a new key:

1. Bind the attestor key in CIS-8 with `registerExternalKey` on `<12801,0>`. It is sent by the
   Bureau agent's owner (`O4`): namespace `ccdtab:attestor-v1`, key type `ed25519`, proof scheme
   `solana-ed25519`, and the public key from `/config`.
2. Allow-list the keys with `tab_bureau.setAllowLists` (sent by `DEPLOYER`, the admin):
   `attestors = [attestorKey]` and `ci_attestors = [ciAttestorKey]`.
3. Add the ANCHOR address and the attestor public keys to `docs/provenance.md`.

### 5. Smoke test with a real proof

Open the consent page for a test line in desktop Chrome and complete the proof in Browser Wallet.
Then confirm the CCDVRA and CCDVAA transactions on a testnet explorer: each must be a
`RegisterData` from ANCHOR that decodes as CBOR `CCDVRA` or `CCDVAA`. Then `openLine` with the
attestation, and check it with `opentab verify line`. On the hosted attestor this was done for
lines 3 and 4 on 25 Nov 2026 and line 5 on 26 Nov 2026 (spike S4, `docs/decisions.md`). Spike S4b
(T1/T2 reveals) was not pursued.

## Operations

- **Retention.** Audit records and stored verification requests are deleted after
  `AUDIT_RETENTION_DAYS` (90). The database overwrites deleted rows (`secure_delete`) and truncates
  its write-ahead log after a purge, so no copy stays on disk. Revealed values are never stored.
- **Cost control.** `ANCHORS_PER_DAY` (500) caps the calls that make the service anchor, and
  `ANCHORS_RESERVED_FOR_NEW_OWNERS` (100) of it is kept for owners with no request anchored today.
  `CREATE_PER_CLIENT_PER_HOUR` (10) and `CREATE_PER_CLIENT_PER_DAY` (40) cap each client address (an
  IPv6 client by its /48); `CREATE_PER_TERMS_PER_HOUR` (5) caps each set of line terms and
  `CREATE_PER_OWNER_PER_HOUR` (20) each owner account, both from one client address, so requests
  from other addresses never use up an owner's own quota. `/healthz` reports `anchor_low_float`
  when ANCHOR's balance is below `ANCHOR_LOW_FLOAT_CCD`, and `anchor_budget_exhausted` when the
  daily cap is used up.
- **Known limit of these caps.** Creating a verification request needs no sign-in, and owners and
  their agents are public. With the defaults, about 10 client addresses sending valid requests
  with made-up terms for a day use up the anchors open to everyone; after that only an owner with
  no request today gets one, and someone who names a given owner once uses up that owner's
  reserved request. The verifier README describes this under Rate limits. Owner-signed requests
  would close it; that is not decided.
- **Rotation.** For a new attestor key: allow-list the new key next to the old one, restart with
  the new key, then remove the old key. Keep `subject-hmac.key` stable. Rotating it starts every
  T1/T2 standing afresh, so record any rotation in `docs/decisions.md`.
- **Logs** are JSON lines holding codes, transaction hashes and tiers only.

| Code | Meaning |
|---|---|
| `anchor_not_finalized` (409) | retry after a few seconds |
| `presentation_rejected` (422) | the service's reason is in `upstreamCode` |
| `tier_not_offered` (422) | the tier is not in `OFFERED_TIERS` |
| `upstream_timeout` (504) | raise the timeouts above |
| `chain_unavailable` (503) | the node or a registry could not be read |
| `rate_limited` (429) | a per-client, per-terms or per-owner limit was reached; the per-terms and per-owner quotas count one client address, so another address naming the same owner does not use them up |
| `anchor_budget_exhausted` (429) | the daily cap was reached |

| `/healthz` alarm | What to do |
|---|---|
| `cvs_unreachable` | check the `cvs` service and its logs; no new line can open |
| `keyd_unavailable` | keyd stopped or lost the attestor key; redeploy the verifier |
| `anchor_low_float` | fund ANCHOR from the faucet |
| `anchor_balance_unknown` | no balance read has succeeded for 5 minutes (one failed read reuses the last balance); check the node (`GRPC_HOST`) |
| `anchor_budget_exhausted` | no line can open until the cap's window ends. Check `/metrics` (`opentab_verifier_verification_requests_total` and `opentab_verifier_http_errors_total`) for a flood of requests. To reopen now, raise `ANCHORS_PER_DAY` or restart the service: a restart clears every window |
