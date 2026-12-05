# @opentab/verifier

The Bureau consent attestor and its deployment next to Concordium's self-hosted
[credential-verification-service](https://github.com/Concordium/concordium-misc-tools/tree/main/credential-verification-service)
0.3.1 (Verify & Access V1).

A buyer agent's owner opens a credit line once. Before `tab_bureau.openLine` accepts the line, an
allow-listed attestor must sign `ConsentAttestationV1` (spec §2.2). Its signature says that the
owner proved eligibility with a V1 zero-knowledge presentation bound to these exact line terms.
This service:

1. builds the verification request for the credential type and tier, binds it to the terms, and has
   the verification service anchor it (CCDVRA);
2. forwards the wallet's presentation to the service, which verifies it and anchors the audit
   record (CCDVAA);
3. re-checks everything independently against the chain and signs the attestation.

```
consent page ──HTTPS──> Railway edge ──> attestor (this package) ──> credential-verification-service 0.3.1
                        (self-host: Caddy)  │                           │ RegisterData anchors from ANCHOR
                                            ├── keyd (holds the attestor key)
                                            └── gRPC (read-only) ──> grpc.testnet.concordium.com:20000
```

The hosted attestor runs on Railway (`verify.useopentab.com`, service `verifier` in
[`infra/railway/topology.ts`](../../infra/railway/topology.ts)), with keyd beside it holding the
attestor key. Only the attestor is public. The verification service (`cvs`) sits on the private
network, because every anchor it writes spends CCD from the ANCHOR account. The Docker Compose
stack with Caddy and seed files is for self-hosting and development
([docs/runbooks/verifier.md](../../docs/runbooks/verifier.md)).

## Consent-page flow

1. `GET /config`: the attestor keys, the bureau and the tiers this attestor offers.
2. `POST /verifiable-presentations/create-verification-request` with the `LineTermsV1` bytes, the
   credential type and an offered tier. The response holds `verificationRequest`.
3. Ask the wallet for a presentation of `verificationRequest` (Browser Wallet
   `requestVerifiablePresentationV1`).
4. `POST /verifiable-presentations/verify` with the presentation and the request. The response holds
   `auditRecordId` and `anchorTransactionHash` (the CCDVAA).
5. `POST /consent/attest` with the terms, the presentation and the three references. The response's
   `attestationBody`, `attestorKey` and `signature` go into `OpenLineParams`.

## API

Every error is `{ "error": "<snake_case_code>", "message": "...", "upstreamCode"?: "..." }`, with
the status listed. Bodies are JSON (`content-type: application/json`), at most 512 KiB, and strict:
an unknown field is a `400 bad_request`.

### `POST /verifiable-presentations/create-verification-request`

```json
{ "terms": "<hex LineTermsV1, 184 bytes>", "credentialType": "individual" | "company", "tier": 0 | 1 | 2,
  "connectionId": "<wallet connection id, printable ASCII, at most 128 chars>" }
```

Before anchoring, the attestor checks the terms (this network and bureau, `now < expiry`,
`now < valid_until`, a positive limit), that the tier exists for the credential type
(`tier_not_supported`) and is offered here (`tier_not_offered`, see `OFFERED_TIERS`), that the
buyer agent is Active and owned by `terms.owner` (CIS-8004 `agentOf`), and that the owner account
is not an identity's initial account. It then spends one request of the terms' hourly quota
(`CREATE_PER_TERMS_PER_HOUR`) and of the owner's (`CREATE_PER_OWNER_PER_HOUR`), both counted per
client address, and one anchor of the daily budget (`ANCHORS_PER_DAY`, of which
`ANCHORS_RESERVED_FOR_NEW_OWNERS` is kept for owners with no request today), asks the service for a request with
`contextString = hex(terms_hash)` and `resourceId` = the buyer token's CAIP-19 id (spec §2.1), checks
that the answer is exactly that request, and stores it.

`200`:

```json
{ "verificationRequest": { "type": "ConcordiumVerificationRequestV1", "context": {...}, "subjectClaims": [...],
    "transactionRef": "<CCDVRA tx>" },
  "termsHash": "<hex>", "resourceId": "ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:<token address>",
  "statementsHash": "<hex>", "credentialType": "individual", "tier": 1, "expiresAt": 1795012345678 }
```

The request stays usable for verify and attest for `REQUEST_TTL_MINUTES` (30).

Statements by credential type and tier. Every claim asks for an **account credential**, so the
proof names a credential the attestor can find on the owner account. The attestor offers T0 only
unless `OFFERED_TIERS` names more. The hosted attestor offers T0 only: T1 and T2 have run in tests,
never on testnet.

| Type | Tier | Identity providers | Statements |
|---|---|---|---|
| individual | T0 | 0, 3, 5 | `dob` in [18000101, tomorrow − 18 y); `idDocExpiresAt` in [YYYYMMDD(valid_until), 99990101); `countryOfResidence` ∈ EEA |
| individual | T1 (not offered by default) | 0, 3, 5 | T0 + reveal `idDocNo`, `idDocIssuer` |
| company | T0 | 4 | `legalCountry` ∈ EEA |
| company | T2 (not offered by default) | 4 | T0 + reveal `businessNumber`, `registrationAuth` |

### `POST /verifiable-presentations/verify`

```json
{ "presentation": { "type": ["VerifiablePresentation", "ConcordiumVerifiablePresentationV1"], ... },
  "verificationRequest": { ...exactly as returned by create... } }
```

The request must be one this attestor created, still live, unchanged, and for a tier it still
offers. The attestor chooses the audit record id, forwards its own stored copy of the request to the service, and records the
CCDVAA. A request allows `MAX_VERIFY_ATTEMPTS` (3) calls to the service. A request that was
already verified returns its recorded references without anchoring again.

`200`: `{ "result": "verified", "auditRecordId": "opentab-<uuid>", "anchorTransactionHash": "<CCDVAA tx>" }`.
A presentation the service refuses is `422 presentation_rejected` (with the service's failure code
in `upstreamCode`).

### `POST /consent/attest`

```json
{ "terms": "<hex LineTermsV1>", "presentation": { ... }, "vraTx": "<hex>", "vaaTx": "<hex>",
  "auditRecordId": "opentab-<uuid>" }
```

Checks, in order. The first failure decides the code.

| # | Check | Refusal |
|---|---|---|
| 1 | terms decode; this network and bureau; not expired | `bad_terms` 400, `wrong_domain`, `terms_expired` |
| 2 | key choice: production, or the flagged CI key (see below) | `ci_owner`/`not_ci_owner`/`ci_disabled` 403, `unauthorized` 401 |
| 3 | the request is ours, for these terms, live, in the same key mode, verified through us with these references, for a tier still offered | `unknown_request` 404, `request_expired` 409, `terms_mismatch`, `mode_mismatch` 403, `not_verified` 409, `audit_mismatch`, `tier_not_offered` |
| 4 | request context: `ContextString = hex(terms_hash)`, `ResourceID` = buyer token, `[BlockHash]` requested; claims are exactly the tier's claims | `context_mismatch`, `statements_mismatch` |
| 5 | the presentation answers the request: same given context, one account credential, the requested statements, an allowed identity provider | `bad_presentation` 400, `context_mismatch`, `statements_mismatch`, `issuer_not_allowed` |
| 6 | CCDVRA: finalized `RegisterData` from ANCHOR whose CBOR anchor hash matches the request; the presentation's BlockHash is that block | `anchor_not_found`, `anchor_not_finalized` 409, `anchor_wrong_type`, `anchor_wrong_sender`, `anchor_mismatch`, `context_mismatch` |
| 7 | `verifyWithNode` succeeds and the credential is **Active** (`verifyWithNode` alone accepts Expired) | `proof_invalid`, `credential_not_active` |
| 8 | CCDVAA: finalized `RegisterData` from ANCHOR whose hash matches the audit record of exactly this request, presentation and id | as in 6 |
| 9 | the buyer agent is Active and owned by the owner; the owner account is not an initial account | `agent_not_owned`, `initial_account`, `owner_not_found` |
| 10 | the credential id is a normal credential on the owner account, from the identity provider the presentation names | `credential_not_on_owner`, `initial_account`, `issuer_not_allowed` |

Refusals without a status are 422. Node or registry failures are `503 chain_unavailable`.

Then the attestor builds `ConsentAttestationV1` with `@opentab/codec`:

- `statements_hash = H(JCS(subjectClaims))`, over the claims exactly as anchored in the CCDVRA
  (statements, issuers and source);
- `tier` and `subject_key`: 32 zero bytes for T0;
- `valid_until = min(terms.expiry, now + ATTESTATION_TTL_MINUTES)`.

It signs with the attestor key, verifies its own signature, stores the result and audits the
decision. A retry of the same request returns the stored attestation unchanged.

`200`:

```json
{ "attestation": "<hex: tag ‖ body, the signed bytes>", "attestationBody": "<hex: OpenLineParams.attestation>",
  "signature": "<hex 64 B>", "attestorKey": "<hex 32 B>",
  "attestorKeyId": { "namespace": "ccdtab:attestor-v1", "keyType": "ed25519", "publicKey": "<hex>" },
  "ci": false, "tier": 1, "validUntil": "<ms>", "termsHash": "<hex>", "statementsHash": "<hex>",
  "vraTx": "<hex>", "vaaTx": "<hex>" }
```

### `GET /config`, `GET /healthz`, `GET /metrics`

`/config` returns `{ network, bureau, anchorAccount, attestorKey, ciAttestorKey, tiers }`.
`tiers` lists only the offered tiers for each credential type (hosted:
`{ "individual": [0], "company": [0] }`). Since 29 Nov 2026 it no longer carries `reownProjectId`
(the consent page has no mobile path, and `REOWN_PROJECT_ID` is not read).

`/healthz` answers `503 unhealthy` only when the database is down. Otherwise it answers `200` with
`{ ok: true, commit?, status, alarms, cvs, keyd, anchor, checkedAt }`. `commit` is the commit the
image was built from (`OPENTAB_COMMIT`, 7 to 64 hex characters), left out when unknown. `status` is
`ok`, or `degraded` with each failed check named in `alarms`:

| Alarm | Meaning |
|---|---|
| `cvs_unreachable` | the verification service did not answer its health check (`CVS_HEALTH_URL`, or any HTTP answer from `CVS_URL`) |
| `keyd_unavailable` | keyd did not answer `status`, has stopped signing, or does not hold the attestor key |
| `anchor_low_float` | ANCHOR's available balance is below `ANCHOR_LOW_FLOAT_CCD` (a public node read) |
| `anchor_balance_unknown` | no read of ANCHOR's balance has succeeded for 5 minutes |
| `anchor_budget_exhausted` | the daily anchor budget (`ANCHORS_PER_DAY`) is used up, so no request anchors until its window ends |

A degraded answer stays `200`, so Railway's deploy check is not blocked by a dependency that starts
later, while the uptime monitor (`scripts/ops/uptime.ts`) counts any status other than `ok` as
down. Results are reused for 30 s, and each probe has 5 s. A failed balance read (the public node
often answers one read with HTTP 429) reuses the last balance read within 5 minutes;
`anchor.balanceReadAt` says when that read was made.

`/metrics` is Prometheus text. It answers only a request straight from a loopback peer (for example
from a shell in the container, through `docker compose exec` or `railway ssh`) or a request with
`Authorization: Bearer <token>` whose SHA-256 is `METRICS_TOKEN_SHA256`. A loopback request that
carries `Forwarded`, `X-Forwarded-For` or `X-Real-IP` came through a reverse proxy on the same host,
so it needs the token. Anyone else gets `404 not_found`, as for an unknown path.

Every answer carries `Strict-Transport-Security: max-age=31536000; includeSubDomains`,
`X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.

### Rate limits

| Limit | Default | Key |
|---|---|---|
| `CREATE_PER_CLIENT_PER_HOUR` | 10 | the client address (an IPv6 client by its /48) |
| `CREATE_PER_CLIENT_PER_DAY` | 40 | the client address (an IPv6 client by its /48) |
| `CALLS_PER_CLIENT_PER_HOUR` | 120 | the client address (verify and attest) |
| `CREATE_PER_TERMS_PER_HOUR` | 5 | `terms_hash` and the client address |
| `CREATE_PER_OWNER_PER_HOUR` | 20 | the owner account and the client address |
| `ANCHORS_PER_DAY` | 500 | the whole attestor (calls that make the service anchor) |
| `ANCHORS_RESERVED_FOR_NEW_OWNERS` | 100 | the part of `ANCHORS_PER_DAY` kept for owners with no request anchored today (one each); requests for other owners stop at the budget less this. Must be less than `ANCHORS_PER_DAY` |

A per-client limit is taken once the body parsed, so a malformed body spends nothing. The terms'
and owner's quotas are taken after the checks above and before anchoring. They are counted per
client address because the terms are not signed by the owner: requests from other addresses that
name an owner never use up that owner's own quota. Each refusal is `429 rate_limited`
(`anchor_budget_exhausted` for the daily budget).

The client address depends on `TRUST_PROXY`:

| `TRUST_PROXY` | Client address |
|---|---|
| `railway` | `X-Real-IP`, which Railway's edge sets to the client's address (replacing any copy the client sent), then the leftmost `X-Forwarded-For` entry |
| `caddy`, `last-hop` | the last `X-Forwarded-For` entry, which the self-hosted Caddyfile sets to the client |
| `1`, `true` | `railway` when Railway runs the process (`RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PRIVATE_DOMAIN` is set), else `caddy` |
| `0`, `none`, `false`, `off` | the socket's peer; no header is trusted |

`last-hop`, `true`, `false` and `off` are the names the indexer and the Bureau use for the same
rules. Each mode falls back to the socket's peer. An IPv6 client is keyed on its /64 (on its /48
for verification requests, which spend anchors), and an IPv4-mapped IPv6 address on its IPv4
address.

**Known limit.** Creating a verification request needs no sign-in, and owner accounts and their
agents are public. So these limits bound what one address can spend, not what many addresses
can. With the defaults, about 10 IPv4 addresses (or /48s) for a day use up the anchors open to
everyone, and then only an owner with no request today gets one, from the reserve of 100.
Someone who also names a given owner once uses up that owner's reserved request, so a targeted
owner can still be refused until the budget's window ends. `/healthz` reports
`anchor_budget_exhausted` once the whole budget is used.

One way to close this is for the owner to sign the request before it anchors (the consent page
already has the Browser Wallet connected); that is not decided. Until then, an operator who sees
`anchor_budget_exhausted` can raise `ANCHORS_PER_DAY`; it takes effect on restart, which also
clears every window.

## Subject keys (T1, T2)

```
subject_key = HMAC-SHA256(k_bureau, "CCD-TAB/v1/subject" ‖ tier: u8 ‖ (len: u32 LE ‖ UTF-8 value)*)
```

The values are (idDocNo, idDocIssuer) for T1 and (businessNumber, registrationAuth) for T2. The
normalisation is:

- **Identifiers** (document number, issuer, business number): NFKC, default-ignorable characters
  (such as zero-width spaces) removed, full case folding, NFKC again. Whitespace, dashes, dots,
  slashes and underscores are then removed. Only letters, marks and digits may remain.
- **Names** (registration authority): the same folding, with whitespace runs collapsed to one space
  and trimmed.

So `AB 123-456`, `ab123456` and `ＡＢ１２３４５６` give the same key. The raw values live only
inside the attest call. They are never stored, logged or returned, and the HMAC message buffer is
zeroed.

## CI key separation

A request with `Authorization: Bearer <token>`, whose SHA-256 is `CI_TOKEN_SHA256`, is a CI
request. Its owner must be in `CI_OWNERS`, and it is signed by the flagged CI attestor key
(`ci_attestors` in `tab_bureau`, so the indexer leaves its lines, and their tabs and settlements,
out of the usage figures; CI's sponsored transactions are still counted). Without a token, the
production key signs and refuses CI owners. A wrong token is refused (`401`) and is never
downgraded to production. A request made in one mode cannot be attested in the other.

## Audit records and retention

Every attest decision (issued or refused) writes one audit record. A record holds ids, hashes,
public addresses, the tier, the subject key HMAC and a SHA-256 of the presentation; it never holds
revealed values or the presentation itself. Records are sealed with AES-256-GCM: a 256-bit key from
`AUDIT_KEY_FILE`, a random 96-bit IV, and the record id and time as associated data. Only
ciphertext is stored. Audit records and stored verification requests are deleted after
`AUDIT_RETENTION_DAYS` (90), at startup and then hourly. The database runs with
`PRAGMA secure_delete = ON`, so a deleted row's bytes are overwritten, and a purge that deleted rows
checkpoints and truncates the write-ahead log (`wal_checkpoint(TRUNCATE)`), so no earlier copy of
the rows stays on disk. `AuditLog.read`/`readAll` decrypt for operators.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `BUREAU_CONTRACT` | required | `tab_bureau` as `<index,subindex>` |
| `ANCHOR_ACCOUNT` | required | base58 address of the ANCHOR account; anchors from any other sender are refused |
| `KEYD_SOCKET` | unset | production: the keyd daemon's socket; the attestor keys never enter this process |
| `KEYD_ATTESTOR_KEY`, `KEYD_CI_ATTESTOR_KEY` | `attestor`, unset | keyd key names of the production and the flagged CI attestor |
| `ATTESTOR_SEED_FILE` | required without `KEYD_SOCKET` | dev and CI only: 32-byte ed25519 seed (raw or hex), chmod 600, outside the repo |
| `CI_ATTESTOR_SEED_FILE` | unset | dev and CI only: the flagged CI attestor seed; must differ from the production seed |
| `SUBJECT_HMAC_KEY_FILE` | required | 32-byte `k_bureau` |
| `AUDIT_KEY_FILE` | required | 32-byte AES-256-GCM key |
| `CI_TOKEN_SHA256`, `CI_OWNERS` | unset | SHA-256 hex of the CI bearer token; comma-separated CI owner addresses |
| `OFFERED_TIERS` | `0` | comma-separated tiers this attestor offers (`0`, `1`, `2`); others are refused with `tier_not_offered` and left out of `/config` |
| `CORS_ORIGINS` | none | comma-separated browser origins allowed to call the API |
| `CVS_URL`, `CVS_TIMEOUT_MS` | `http://cvs:8000`, 100000 | the verification service; the timeout must exceed the service's own |
| `CVS_HEALTH_URL` | unset | the service's monitoring `GET /health` (for example `http://cvs:8001/health`), which `/healthz` needs to answer 2xx; unset, any HTTP answer from `CVS_URL` counts |
| `ANCHOR_LOW_FLOAT_CCD` | 200 | `/healthz` reports `anchor_low_float` below this ANCHOR balance (CCD, up to 6 decimals) |
| `METRICS_TOKEN_SHA256` | unset | SHA-256 hex of a bearer token that may read `/metrics` from outside the host; unset, loopback only |
| `GRPC_HOST`, `GRPC_PORT`, `GRPC_TIMEOUT_MS` | testnet, 20000, 15000 | read-only node access |
| `DB_PATH` | `/data/verifier.sqlite` | SQLite (node:sqlite) |
| `REQUEST_TTL_MINUTES`, `ATTESTATION_TTL_MINUTES`, `MAX_VERIFY_ATTEMPTS` | 30, 60, 3 | |
| `AUDIT_RETENTION_DAYS` | 90 | |
| `INDIVIDUAL_IDPS`, `COMPANY_IDPS` | `0,3,5`, `4` | accepted identity providers |
| `RESIDENCE_COUNTRIES`, `COMPANY_COUNTRIES`, `MIN_AGE` | EEA, EEA, 18 | |
| `TRUST_PROXY` | `0` | which proxy names the client address: `railway`, `caddy` (`last-hop`), `1` (`true`) or `0`/`none` (`false`, `off`) (see Rate limits) |
| `CREATE_PER_CLIENT_PER_HOUR`, `CALLS_PER_CLIENT_PER_HOUR` | 10, 120 | per client address |
| `CREATE_PER_TERMS_PER_HOUR`, `CREATE_PER_OWNER_PER_HOUR` | 5, 20 | verification requests per `terms_hash` and per owner account, from any address |
| `ANCHORS_PER_DAY` | 500 | caps calls that make the service anchor |
| `VERIFIER_HOST`, `VERIFIER_PORT` | `0.0.0.0`, 8080 | |
| `OPENTAB_COMMIT` | unset | the commit the image was built from (set by the image and its entrypoint); `/healthz` reports it when it is 7 to 64 hex characters |

Every secret is read, and its permissions checked, before the first network call. A key that is
readable by group or others stops the process.

## Running

```sh
pnpm --dir services/verifier test        # tests
pnpm --dir services/verifier typecheck
pnpm --dir services/verifier start       # needs the variables above
```

The hosted deployment is the `verifier` and `cvs` services on Railway, generated from
[`infra/railway/topology.ts`](../../infra/railway/topology.ts) ([`infra/railway/README.md`](../../infra/railway/README.md)).
To self-host or run it for development (Docker Compose with Caddy, seed files and the 0.3.1 image),
see [docs/runbooks/verifier.md](../../docs/runbooks/verifier.md).

## What is mocked and what is live

Chain access goes through `ChainPort` (`GrpcChain`: web-sdk 12.0.2 gRPC plus `@opentab/registry`)
and service access through `VerificationServicePort` (`HttpVerificationService`). The tests use fakes
for both. The anchor checks still run the SDK's real hashing (`computeAnchorHash` for requests and
audit records, through the SDK's wasm) over CCDVRA/CCDVAA payloads the fakes build with the SDK's
own `createAnchor`. The tests do not exercise `verifyWithNode` over real ZK proofs, real node
responses or the real verification service; the testnet runs below did.

## Proven on testnet

- **Spike S4** (25 Nov 2026): a Browser Wallet 2.12.2 V1 account-credential proof through the
  hosted attestor and our own 0.3.1 verification service (`cvs` on Railway), with our ContextString
  and CAIP-19 ResourceID,
  T0, signed by the production attestor key. Lines 3 (Scout) and 4 (Lapse-1) were opened with it,
  and line 5 (Lapse-3) on 26 Nov 2026; each has its CCDVRA and CCDVAA from ANCHOR and passes
  `opentab verify line` ([docs/decisions.md](../../docs/decisions.md), the S4 row and the 25 and
  26 Nov 2026 entries). So the service's audit-record hash equals the SDK's for a real
  presentation, and strict parsing accepts the wallet's presentation JSON and the service's answer.
- **ANCHOR** is funded and sends the anchors through `cvs` on Railway.
- **The attestor key** `4caeea7e…` is allow-listed in `tab_bureau` (`attestors[0]` in
  [docs/deployments/testnet.json](../../docs/deployments/testnet.json)) and bound in CIS-8 under
  `ccdtab:attestor-v1` by the Bureau's owner. The hosted attestor signs with it through keyd
  (`KEYD_SOCKET`).

Not proven on testnet:

- **Spike S4b** (RevealAttribute for T1 and T2): not pursued (decision of 25 Nov 2026). No T1 or T2
  line exists, and the hosted attestor offers T0 only (`OFFERED_TIERS`).
- The flagged CI attestor through this service: the CI golden path signs its line's
  `ConsentAttestationV1` with a local keyd `ci-attestor` key, not through this service, and anchors
  no identity proof for it ([e2e/testnet](../../e2e/testnet/README.md)).
