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
consent page ──HTTPS──> Caddy ──> attestor (this package) ──> credential-verification-service 0.3.1
                                     │                               │ RegisterData anchors from ANCHOR
                                     └── gRPC (read-only) ──> grpc.testnet.concordium.com:20000
```

Only the attestor is public. The verification service sits on the internal network, because every
anchor it writes spends CCD from the ANCHOR account.

## Consent-page flow

1. `GET /config`: the attestor keys, the bureau and the Reown project id for WalletConnect.
2. `POST /verifiable-presentations/create-verification-request` with the `LineTermsV1` bytes, the
   credential type and the tier. The response holds `verificationRequest`.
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
`now < valid_until`, a positive limit), that the tier exists for the credential type, that the
buyer agent is Active and owned by `terms.owner` (CIS-8004 `agentOf`), and that the owner account
is not an identity's initial account. It then asks the service for a request with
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
proof names a credential the attestor can find on the owner account.

| Type | Tier | Identity providers | Statements |
|---|---|---|---|
| individual | T0 | 0, 3, 5 | `dob` in [18000101, tomorrow − 18 y); `idDocExpiresAt` in [YYYYMMDD(valid_until), 99990101); `countryOfResidence` ∈ EEA |
| individual | T1 | 0, 3, 5 | T0 + reveal `idDocNo`, `idDocIssuer` |
| company | T0 | 4 | `legalCountry` ∈ EEA |
| company | T2 | 4 | T0 + reveal `businessNumber`, `registrationAuth` |

### `POST /verifiable-presentations/verify`

```json
{ "presentation": { "type": ["VerifiablePresentation", "ConcordiumVerifiablePresentationV1"], ... },
  "verificationRequest": { ...exactly as returned by create... } }
```

The request must be one this attestor created, still live, and unchanged. The attestor chooses the
audit record id, forwards its own stored copy of the request to the service, and records the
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
| 3 | the request is ours, for these terms, live, in the same key mode, verified through us with these references | `unknown_request` 404, `request_expired` 409, `terms_mismatch`, `mode_mismatch` 403, `not_verified` 409, `audit_mismatch` |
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

`/config` returns `{ network, bureau, anchorAccount, attestorKey, ciAttestorKey, reownProjectId, tiers }`.
`/metrics` is Prometheus text and is not routed by the public proxy.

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
(`ci_attestors` in `tab_bureau`, so its lines are excluded from metrics). Without a token, the
production key signs and refuses CI owners. A wrong token is refused (`401`) and is never
downgraded to production. A request made in one mode cannot be attested in the other.

## Audit records and retention

Every attest decision (issued or refused) writes one audit record. A record holds ids, hashes,
public addresses, the tier, the subject key HMAC and a SHA-256 of the presentation; it never holds
revealed values or the presentation itself. Records are sealed with AES-256-GCM: a 256-bit key from
`AUDIT_KEY_FILE`, a random 96-bit IV, and the record id and time as associated data. Only
ciphertext is stored. Audit records and stored verification requests are deleted after
`AUDIT_RETENTION_DAYS` (90), at startup and then hourly. `AuditLog.read`/`readAll` decrypt for
operators.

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
| `REOWN_PROJECT_ID` | unset | published in `/config` for the consent page's WalletConnect |
| `CORS_ORIGINS` | none | comma-separated browser origins allowed to call the API |
| `CVS_URL`, `CVS_TIMEOUT_MS` | `http://cvs:8000`, 100000 | the verification service; the timeout must exceed the service's own |
| `GRPC_HOST`, `GRPC_PORT`, `GRPC_TIMEOUT_MS` | testnet, 20000, 15000 | read-only node access |
| `DB_PATH` | `/data/verifier.sqlite` | SQLite (node:sqlite) |
| `REQUEST_TTL_MINUTES`, `ATTESTATION_TTL_MINUTES`, `MAX_VERIFY_ATTEMPTS` | 30, 60, 3 | |
| `AUDIT_RETENTION_DAYS` | 90 | |
| `INDIVIDUAL_IDPS`, `COMPANY_IDPS` | `0,3,5`, `4` | accepted identity providers |
| `RESIDENCE_COUNTRIES`, `COMPANY_COUNTRIES`, `MIN_AGE` | EEA, EEA, 18 | |
| `TRUST_PROXY` | `0` | `1` behind Caddy: rate-limit on the last `X-Forwarded-For` entry |
| `CREATE_PER_CLIENT_PER_HOUR`, `CALLS_PER_CLIENT_PER_HOUR`, `ANCHORS_PER_DAY` | 10, 120, 500 | `ANCHORS_PER_DAY` caps calls that make the service anchor |
| `VERIFIER_HOST`, `VERIFIER_PORT` | `0.0.0.0`, 8080 | |

Every secret is read, and its permissions checked, before the first network call. A key that is
readable by group or others stops the process.

## Running

```sh
rtk proxy pnpm --dir services/verifier exec vitest run   # tests
pnpm --dir services/verifier typecheck
pnpm --dir services/verifier start                       # needs the variables above
```

To deploy (Docker Compose with Caddy and the 0.3.1 image), see
[docs/runbooks/verifier.md](../../docs/runbooks/verifier.md).

## What is mocked and what is live

Chain access goes through `ChainPort` (`GrpcChain`: web-sdk 12.0.2 gRPC plus `@opentab/registry`)
and service access through `VerificationServicePort` (`HttpVerificationService`). The tests use fakes
for both. The anchor checks still run the SDK's real hashing (`computeAnchorHash` for requests and
audit records, through the SDK's wasm) over CCDVRA/CCDVAA payloads the fakes build with the SDK's
own `createAnchor`. What the tests do not exercise is `verifyWithNode` over real ZK proofs, real
node responses, and the real verification service. Those need funded testnet accounts.

## Needs funded testnet accounts

- **ANCHOR** funded, with its key export mounted into the verification service. Each CCDVRA and
  CCDVAA costs about €0.02.
- **Spike S4**: a Browser Wallet V1 account-credential proof through the self-hosted 0.3.1 service,
  with our ContextString and CAIP-19 ResourceID. It also confirms:
  - that the service's audit-record hash equals the SDK's for a real presentation;
  - the service's exact `result` JSON;
  - that strict parsing accepts the wallet's presentation JSON.
- **Spike S4b**: RevealAttribute of `idDocNo`/`idDocIssuer`, and of `businessNumber`/`registrationAuth`
  with IdP 4.
- The attestor key bound in CIS-8 under `ccdtab:attestor-v1`, and both attestor keys allow-listed
  with `tab_bureau.setAllowLists`.
- The attestor signing through keyd (`KEYD_SOCKET`) against a running daemon that holds the
  `attestor` and `ci-attestor` keys.
