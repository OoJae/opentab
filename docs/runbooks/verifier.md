# Runbook: the verifier and Bureau attestor

This deploys three containers on **testnet** with `services/verifier/docker-compose.yml`:

- Concordium's `credential-verification-service:0.3.1`, which anchors CCDVRA/CCDVAA records from the
  ANCHOR account;
- the Bureau attestor (`services/verifier`);
- Caddy, the public HTTPS front.

Only the attestor's public endpoints are reachable from outside. The API and the checks are
documented in `services/verifier/README.md`.

## What you need

- A Linux host on amd64 (the 0.3.1 image is `linux/amd64` only) with Docker and Compose v2.
- A DNS name (for example `verifier.example.org`) whose A/AAAA record points at the host, with ports
  80 and 443 open. Caddy obtains the TLS certificate on its own.
- The **ANCHOR** account from `docs/runbooks/testnet-accounts.md`: funded from the faucet, with its key
  exported to `~/opentab-keys/ANCHOR.export` (chmod 600). Each anchor costs about €0.02.
- `tab_bureau` deployed, and its address.
- A Reown (WalletConnect) project id for the consent page, from the Reown dashboard. Add the consent
  page's domain to the project's allowed domains.

## 1. Create the attestor's keys (outside the repository)

```sh
mkdir -p ~/opentab-keys/verifier && chmod 700 ~/opentab-keys/verifier
cd ~/opentab-keys/verifier
for f in attestor.seed subject-hmac.key audit.key; do openssl rand -hex 32 > "$f"; done
chmod 600 ./*
```

| File | What it is | If it is lost | If it leaks |
|---|---|---|---|
| `attestor.seed` | the production attestor's ed25519 seed | make a new one and re-allow-list it | remove it from `attestors` at once (`setAllowLists`) |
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

## 2. Configure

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
- `REOWN_PROJECT_ID` and `CORS_ORIGINS` (the consent page's origin).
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

## 3. Start

```sh
docker compose -f services/verifier/docker-compose.yml up -d --build
docker compose -f services/verifier/docker-compose.yml logs attestor   # "listening" with attestorKey
curl -s https://$VERIFIER_DOMAIN/healthz                                # {"ok":true}
curl -s https://$VERIFIER_DOMAIN/config                                 # keys, bureau, reownProjectId
```

At startup the attestor checks that its node is on testnet (the genesis hash). `/metrics` and the
verification service are not exposed. To read metrics, run
`docker compose -f services/verifier/docker-compose.yml exec attestor node -e "fetch('http://127.0.0.1:8080/metrics').then(r=>r.text()).then(console.log)"`.

## 4. Put the attestor keys on chain

1. Bind the production attestor key in CIS-8 with `registerExternalKey` on `<12801,0>`. It is sent
   by the Bureau agent's owner (`O4`): namespace `ccdtab:attestor-v1`, key type `ed25519`, proof
   scheme `solana-ed25519`, and the public key from `/config`.
2. Allow-list both keys with `tab_bureau.setAllowLists` (sent by `DEPLOYER`, the admin):
   `attestors = [attestorKey]` and `ci_attestors = [ciAttestorKey]`.
3. Add the ANCHOR address and both attestor public keys to `docs/provenance.md`.

## 5. Smoke test with a real proof (spikes S4 and S4b)

Open the consent page for a test line and complete the proof in Browser Wallet. Then confirm the
CCDVRA and CCDVAA transactions on a testnet explorer: each must be a `RegisterData` from ANCHOR
that decodes as CBOR `CCDVRA` or `CCDVAA`. Then `openLine` with the attestation. Record the
transaction hashes in `docs/decisions.md`.

## Operations

- **Retention.** Audit records and stored verification requests are deleted after
  `AUDIT_RETENTION_DAYS` (90). Revealed values are never stored, so nothing needs scrubbing.
- **Cost control.** `ANCHORS_PER_DAY` (500) caps the calls that make the service anchor, and
  `CREATE_PER_CLIENT_PER_HOUR` caps each client. Watch the ANCHOR balance.
- **Rotation.** For a new attestor seed: allow-list the new key next to the old one, restart with
  the new seed, then remove the old key. Keep `subject-hmac.key` stable. Rotating it starts every
  T1/T2 standing afresh, so record any rotation in `docs/decisions.md`.
- **Logs** are JSON lines holding codes, transaction hashes and tiers only.

| Code | Meaning |
|---|---|
| `anchor_not_finalized` (409) | retry after a few seconds |
| `presentation_rejected` (422) | the service's reason is in `upstreamCode` |
| `upstream_timeout` (504) | raise the timeouts above |
| `chain_unavailable` (503) | the node or a registry could not be read |
| `anchor_budget_exhausted` (429) | the daily cap was reached |
