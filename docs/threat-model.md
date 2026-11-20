# Threat model

A STRIDE threat model of OpenTab as built on 20 Nov 2026, on Concordium **testnet** only. For each
component it lists the threat, its impact, the mitigation in the code (with the file that implements
it), what remains with that mitigation in place, and what we would change before mainnet. It covers
the code in this repository and the services we operate. Concordium's node software, wallets,
identity providers and the CIS-8004 / CIS-8 registries are out of scope except where we depend on
them.

Labels used in this repository and here: **CI** (lines opened by the flagged CI attestor and runs of
the nightly pipeline, excluded from metrics), **STAGED** (Lapse-1/Lapse-2, our own defaulter), and
**LOCAL SIMULATION** (the Privacy Guardian step of identity disclosure, which cannot run on testnet).

STRIDE: **S**poofing, **T**ampering, **R**epudiation, **I**nformation disclosure, **D**enial of
service, **E**levation of privilege.

## 1. Trust boundaries

| Boundary | What crosses it | How it is authenticated |
|---|---|---|
| Owner's Browser Wallet ↔ web app, verifier, facilitator | line terms, V1 presentations, sponsored transactions | the owner's wallet signature; a zero-knowledge presentation bound to `hex(terms_hash)` |
| Buyer agent ↔ seller agent (HTTPS) | handshake, vouchers, receipts, closes | ed25519 signatures by session keys bound in CIS-8 under `ccdtab:session-v1` (spec §2, §5) |
| Our services ↔ the chain | view reads, dry runs, submitted transactions | TLS to `grpc.testnet.concordium.com:20000`; every write is a signed transaction |
| Service ↔ keyd | typed signing requests | a Unix socket; on Railway keyd and the service run as different users |
| Model ↔ deterministic code | structured output, strict tool calls | zod validation, deterministic gates; untrusted text reaches a model only quoted |
| Operators ↔ everything | admin calls, Railway variables, GitHub secrets, `~/opentab-keys` | operator keys and platform accounts (see §4) |

## 2. Assets

- CCD a buyer attaches to `settleTab` (forwarded to the seller in the same transaction; the bureau
  holds nothing between transactions).
- A seller's exposure: what it serves on a tab before settlement, bounded by the tab limit.
- Payment standing records (flags, defaults, ladder steps) in `tab_bureau`.
- Keys: buyer and seller session keys, the attestor and CI attestor keys (keyd); SPONSOR, SPONSOR2
  (relay), ANCHOR, DEPLOYER (bureau admin) and the agent wallets (Browser Wallet exports); the
  verifier's `k_bureau` HMAC key and audit key; the Claude API key.
- Personal data: attributes revealed during a T1/T2 attestation (in memory only), review-request
  reasons and contacts, credential evidence assembled into a DRP-1 pack.
- Integrity of the evidence: `e2e/runs/*.json`, receipts, anchored roots.

## 3. Trust limits we state

From [README.md](../README.md) and [docs/trust-notes.md](trust-notes.md), restated here because
every residual risk below sits inside them:

- **Accountable is not the same as endorsed.** A line proves an ID-backed account owns the buyer
  agent and signed the terms after an eligibility proof. It does not show the owner will pay.
- **The seller underwrites each tab.** Nobody else carries the loss. Each seller's exposure is
  bounded by the limit its session key signed, within its on-chain policy.
- **Identity is not uniqueness.** One person can hold several identities and many accounts. T0
  standing is per owner account; T1/T2 key standing to a document or company.
- **Testnet identities are test-grade.** IdP 0 issues them from typed attributes, without documents.
- **The eligibility attestor is trusted** (run by us in v1), because contracts cannot verify ZK
  proofs.
- **Operator powers exist** and are listed in §5.6. Mainnet moves the admin to a 2-of-3 multisig with
  a timelock.
- **We run single-operator services** (facilitator, sponsor, relay, verifier, attestor, indexer).
- **Session keys are hot**; a provable default is capped at the tab's settled total plus its limit.
- **Payment standing is not a credit rating**: deterministic rules, no AI scoring; models only draft
  text and people decide reviews.

## 4. Single points of failure we operate

| Component | If it fails or is compromised | What still works | Now | Before mainnet |
|---|---|---|---|---|
| Project recovery phrase (`~/opentab-keys/project-wallet.json`, `docs/runbooks/testnet-accounts.md`) | Every team account in `docs/provenance.md` derives from it: DEPLOYER (bureau admin), SPONSOR, SPONSOR2, ANCHOR, every owner and agent wallet. Its compromise is a full takeover of our testnet operations | Other parties' lines, tabs and standing records; their funds were never ours to move | One file, 0600 in a 0700 directory on one machine; never printed | Separate seeds and devices per role; admin keys on hardware; no operational key derivable from an owner's seed |
| DEPLOYER, the `tab_bureau` admin (`docs/deployments/testnet.json` `admin`) | Upgrade, allow-lists, parameters, flags (§5.6) | Nothing protects against a malicious admin except events and the verifiable build | Key-file export; two-step admin transfer (`acceptAdmin`) | 2-of-3 multisig with a timelock (trust notes) |
| SPONSOR (facilitator sponsor) | Sponsored `openLine`, `registerSeller`, `openTab`, `closeTab` and `settleTab` (`/redeem`) fail when it runs dry or its daily budget is used | Parties can send unsponsored transactions and pay their own fees | Daily microEUR caps, low-float alarm (`services/facilitator/src/config.ts`) | Funded per tenant; signing through `@ccd-agent-kit/ccd-signer` instead of a key file |
| SPONSOR2 (relay) | Relayed `reportDefault` / `pruneExpired` fail | A seller owner or wallet can send `reportDefault` itself | Daily relay cap | As SPONSOR |
| ANCHOR | No CCDVRA/CCDVAA anchors, so no new lines; no daily standing root | Existing lines and tabs | `ANCHORS_PER_DAY` cap at the verifier | A dedicated account per anchoring service |
| The production attestor (verifier + its keyd on Railway) | Down: no new lines. Compromised: see §5.5 | Existing lines and tabs | Key in keyd under its own uid | Several independent, allow-listed attestors; key on hardware |
| Facilitator, indexer, tab-gates, Notary (one replica each; `infra/railway/README.md`) | The service is unavailable until Railway restarts it | The chain and the other services | Railway health checks and restarts | Replicas with shared state where needed |
| One Postgres database for the facilitator and the indexer | Both services lose their store; one leaked `DATABASE_URL` reads both schemas | The chain | Separate schemas (`facilitator`, `indexer`), same user | A database user per service |
| The public testnet node | Rate limits (HTTP 429) and slow spells stall keyd, tab-gate, the indexer and the handshake; they fail closed | Signed state already held | Shared backoff in the indexer; keyd and tab-gate refuse rather than guess | Our own node(s), with the public node as fallback |
| Railway project | Every runtime secret is a Railway variable (§5.9) | The chain and anything not hosted there | Secrets as tmpfs files, privilege separation in the container | KMS/HSM-backed signing; reviewed project access |
| GitHub repository secrets | The nightly's CI exports, which include SPONSOR and SPONSOR2 (§5.12) | Everything else | Secrets only in one step's environment | A protected environment; separate CI-only accounts |
| Claude API and its key | LLM steps fail; every step falls back (templates, fixed prose, menu order) | All payment and signing paths (no model in them) | Workspace spend limit (manual, `infra/railway/README.md`) | Per-route quotas; alerting on spend |
| Hosted registry services (MCP builders, check-badge, hosted indexer for the CIS-8004 bootstrap) | Notary uses its local builders; Scout reports disagreement; the bootstrap waits | Local badge recomputation (`@opentab/registry`) | Local fallbacks, cross-checks | Same; not ours to operate |
| The public domain (pending) and DNS | Agent card URLs are pinned on chain by `setAgentURI`; losing the domain breaks every badge | The chain | Not yet bought (decisions log) | Registrar lock, DNSSEC where offered, monitored renewal |

## 5. Threats by component

### 5.1 keyd (`packages/keyd`)

Holds the buyer and seller session keys, the attestor key and the separate CI attestor key. Signs
typed ccd-tab/v1 messages only.

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A process asks keyd to sign as another key or role | Forged vouchers, receipts or attestations | Each key has one role fixed in its key file, and each role a method allow-list (`src/roles.ts`); socket `0600` in a `0700` directory (`src/rpc/server.ts`); on Railway keyd runs as uid 1001 and the service as uid 1000 (`infra/entrypoint.mjs`); the client verifies every returned signature (`src/rpc/client.ts`) | The service's own uid can ask for anything keyd's policy allows: a compromised service is a signing oracle within the lane policy | One keyd per key holder; per-client authentication on the socket |
| T | Lane state is rolled back to re-sign an old position | A buyer could commit to more than its policy allows | A lane head is committed (fsync, generation marker) before a signature is released; a restore marks lanes unsynced until a seller-signed receipt resyncs them (`src/policy/store.ts`, `src/policy/state.ts`); exposure is clamped to the on-chain `settled_total + limit` read from `tabOf` (`src/chain/bureauTabDirectory.ts`) | Restore detection fails if the marker is restored with the state (`KEYD_MARKER_PATH` must be outside backups); the on-chain clamp still bounds the debt | Marker in separate, append-only storage |
| R | keyd's decisions cannot be reconstructed | Disputes about what was signed | Hash-chained JSONL audit log, fsynced before release, verified at start (`src/audit/log.ts`, `opentab-keyd audit-verify`) | The log is local: an attacker with keyd's uid could cut its tail | Ship audit entries to an external append-only store |
| I | Key material leaks from disk or memory | Session or attestor key compromise | Key files `0600`, symlinks refused (`src/keys/keyfile.ts`); on Railway the files are deleted once keyd holds the keys (`infra/entrypoint.mjs`); no method returns key material | Root in the container and the platform can read keyd's memory | Attestor key on hardware |
| D | keyd cannot read the chain | No signatures | Fails closed with `unavailable` when the tab's bound cannot be read; 8 requests in flight per connection, 32 connections, 64 KiB lines | During slow spells of the public node, 16 lanes opening at once timed out a run (decisions log, 19 Nov) | Own node; retries of transient reads inside keyd |
| E | A caller gets keyd to sign arbitrary bytes | Any message, any domain | No sign-bytes method exists (`SIGNING_METHODS`, `src/roles.ts`); params parsed strictly with zod into codec types (`src/rpc/protocol.ts`, `src/validate.ts`); domain tags separate message kinds (spec §1) | None known | None |

### 5.2 Facilitator: sponsor, relay, x402 exact, budgets (`services/facilitator`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | Anyone calls `/sponsor/build`, `/sponsor/submit`, `/relay`, `/verify`, `/settle`, `/redeem` (no caller authentication) | The sponsor pays for transactions we did not intend | Allow-listed (bureau, entrypoint) pairs only: build `openLine`, `registerSeller`, `closeLine` (`src/services/sponsorBuild.ts`); submit `openTab`, `closeTab`, sent by a party of the tab, with no CCD (`src/services/sponsorSubmit.ts`); relay `reportDefault`, `pruneExpired` (`src/services/relay.ts`); a dry run before signing (`src/pipeline.ts`); energy cap 25,000 NRG, expiry at most 600 s (`src/config.ts`) | Anyone with a valid, allow-listed transaction gets it sponsored | Caller quotas per owner and origin |
| T | `/redeem` is asked to sponsor a `settleTab` that pays the wrong amount or comes from the wrong account | Wrong settlement | Recomputes the amount due from `tabOf` and the CloseVoucherV1 and checks the sender is the tab's buyer wallet (`src/services/redeem.ts`, `src/services/settlement.ts`); the contract checks the amount again (§5.6) | None known | None |
| T | An x402 exact payment pays someone else | A buyer pays an attacker | `payTo` must be the paid agent's CIS-8004 agentWallet; no facilitator account as sender or recipient; CCD only unless a PLT is allow-listed (`src/exact/policy.ts`) | None known | None |
| R | Sponsored spend cannot be attributed | No accounting | Postgres ledger of every transaction's fee in NRG, microCCD and microEUR, with the paid calls it settled (`src/ledger/ledger.ts`) | Shares a database user with the indexer (§4) | A database user per service |
| I | Sponsor or relay keys leak | Their testnet balances can be spent | Key files must be absolute, mode 600, single-key, testnet; the node's genesis is checked at start (`src/config.ts`, `src/keyFileSigner.ts`) | Keys are files on a tmpfs in the container (§5.9) | ccd-signer or KMS-backed signing |
| D | Many owner accounts drain the sponsor's daily budget | Sponsored flows fail for everyone until the next day | Daily caps: €0.50 per owner, €20 sponsor, €5 relay; one request in flight per payer, queue depth 8 (`src/config.ts`, `src/queue.ts`); low-float alarm | A party with many accounts can use up the shared daily cap | Quotas tied to standing; separate sponsors per tenant |
| E | The facilitator host is compromised | Sponsor and relay balances can be spent | It never holds a buyer's sender key, so it cannot move a buyer's funds | Sponsor and relay keys are also GitHub secrets (§5.12) | Separate CI accounts |

### 5.3 tab-gate and the seller runtime (`services/tab-gate`, `packages/seller`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A forged or foreign voucher pays a call | Unpaid service | Voucher signature against the line's session key, lane and seq rules, price bound (`packages/seller/src/engine.ts`, `src/middleware.ts`); `GET /tab/:id` needs a `CCD-TAB-AUTH` `TabStatusRequestV1` signed by the line key, within 60 s (`services/tab-gate/src/app.ts`) | A captured status header can be replayed for 60 s, to read status only | None |
| T | The answer differs from what was receipted | Disputed receipts | The receipt hashes the exact bytes sent; the proxy asks for identity encoding and strips `content-encoding` (`services/tab-gate/src/proxy.ts`); bodies are read hashed up to 8 MiB (`packages/seller/src/util/readHashed.ts`) | None known | None |
| R | Either side denies a call | Disputes | Buyer-signed vouchers and seller-signed receipts, kept in the seller's SQLite store (`packages/seller/src/store/sqlite.ts`); automatic `reportDefault` from the buyer's own vouchers (`packages/seller/src/reporter.ts`) | The store is one SQLite file on one volume: losing it loses the seller's evidence | Replicated or backed-up receipt store |
| I | Tab data or payment headers leak | Exposure of a buyer's activity, or of a pending signed transaction | Tab status only to the tab's buyer; payment headers never reach the upstream in full mode (`src/proxy.ts`) | None known | None |
| D | A stale `check_spend` lets a defaulted buyer keep calling | Seller loss up to the cache window | Cached answers live at most 30 s and are dropped by finalized-block events (`packages/seller/src/spendGate.ts`); a stale tab can only make the OverLimit check stricter; chain unavailable answers `503`, uncharged; request bodies capped at 1 MiB | If the event stream stalls, a fresh default is seen up to 30 s late; the contract's close rules allow one more minute of service (`contracts/tab_bureau/README.md`) | Watcher-lag monitoring |
| E | One exact payment pays several calls | Unpaid service | One payment pays one call: a payment reported as settled, one being served, or a settlement transaction already used is refused (`services/tab-gate/src/exact.ts`) | None known | None |

The seller carries the credit risk of each tab up to its limit (§3).

### 5.4 Handshake (`packages/handshake`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A party impersonates a buyer or seller agent | A tab opened with the wrong party, or paying the wrong wallet | Both envelopes are signed by CIS-8-bound session keys; the seller checks the line, standing, key binding, registry module pins and that `aud.url` is one of its own URLs (`src/responder.ts`, `src/checks.ts`); the buyer checks the seller key binding, `payTo` = the registered snapshot wallet and every term (`src/initiator.ts`) | None known | None |
| T | A term is changed in transit | Wrong limit, wallet or price schedule in the agreement | Bodies must be the exact RFC 8785 serialization; strict schemas (`src/wire.ts`); the agreement carries a transcript hash; both parties sign it | None known | None |
| R | A party denies the agreement | Disputes | Both sign the `TabAgreementV1`; `openTab` records it | None | None |
| D | Handshake floods turn into chain reads | Seller unavailable; load on the public node | Per-source and per-badge token buckets (`src/rateLimit.ts`); bodies 16 KiB; 30 s cache of the seller's own records (`src/cache.ts`) | Each accepted handshake costs several chain reads | Own node |
| T | A hello is replayed | A second agreement from one hello | Nonce store (in memory, 100,000 entries, `src/replay.ts`); `iat`/`exp` within 10 s; hello TTL at most 60 s | The default store is lost on restart; the buyer must still sign any agreement | A durable store shared across instances |
| I | The buyer's transport is pointed at a private address | SSRF from the buyer's network | `fetchTransport` refuses http, redirects and private IP literals (`src/transport.ts`) | It does not pin DNS answers (README) | Use the DNS-pinning fetch of `@opentab/registry` (`src/safeFetch.ts`) |

### 5.5 The Bureau attestor and verifier (`services/verifier`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A line is attested without a valid V1 proof | Lines without eligibility | Ten ordered checks (`src/flows/attest.ts`): the request is ours, live and verified through us; `ContextString = hex(terms_hash)` and `ResourceID` = the buyer token; CCDVRA and CCDVAA are finalized `RegisterData` from ANCHOR with matching hashes; `verifyWithNode` passes and the credential is Active; the credential is on the owner account from an allowed IdP | The live V1 path is not proven yet (spikes S4 and S4b pending, `docs/decisions.md`) | Run S4/S4b; an external review of the attest flow |
| S | A production request is attested with the CI key, or the reverse | CI lines that look real | The CI mode needs a bearer token whose SHA-256 matches `CI_TOKEN_SHA256`, is limited to `CI_OWNERS`, and is never downgraded; a request made in one mode cannot be attested in the other (`src/mode.ts`); keyd's CI attestor signs only for `KEYD_CI_OWNERS` | On chain, `openLine` accepts a CI attestor key for any owner and only flags the line `ci` (`contracts/tab_bureau/src/contract.rs`, `open_line`); the owner restriction is off-chain only | Do not allow-list a CI attestor on a mainnet instance |
| E | The attestor key is compromised | Lines without proofs, any tier and any `subject_key`. A forged T1 line keyed to someone else's subject key that then defaults would flag that person's standing (cross-tier rules, `contracts/tab_bureau/README.md`) | Key in keyd under its own uid; the admin can remove it (`setAllowLists`); `clearFlag` and `resolveDefault` after human review | Detection depends on someone noticing | Several attestors; hardware keys; monitoring of `LineOpened` per attestor |
| I | Revealed attributes leak | Document numbers of T1/T2 owners | Raw values live only inside the attest call and are never stored or logged; `subject_key = HMAC-SHA256(k_bureau, normalized values)` (`src/subjectKey.ts`); audit records hold no revealed values and are sealed with AES-256-GCM, kept 90 days (`src/audit.ts`); secret files must not be group- or other-readable (`src/secrets.ts`) | Document numbers have little entropy: anyone holding `k_bureau` can test candidates against on-chain subject keys. Rotating the key changes every subject key | `k_bureau` on hardware; a rotation plan |
| R | An attestation is disputed | No record | One sealed audit record per decision; CCDVRA/CCDVAA anchors on chain | Records are deleted after the retention period | Retention set by legal review |
| D | Anchor spend or the verification service is exhausted | No new lines; ANCHOR drained | Per-client hourly limits and `ANCHORS_PER_DAY` (`src/rateLimit.ts`, `src/config.ts`); the verification service is private | Behind a proxy, rate limits key on the last `X-Forwarded-For` entry (`TRUST_PROXY`) | Per-owner quotas |

### 5.6 `tab_bureau` (`contracts/tab_bureau`)

Admin powers, all behind `require_admin` in `src/contract.rs` and all logging an event:
`setParams` (tier bases, ladder steps, lanes, settle window, flag TTL, minimum identity age, and a
proposed admin), `acceptAdmin`, `setAllowLists` (allowed IdPs, attestors, CI attestors),
`repinRegistry` (CIS-8004 and CIS-8 module refs), `clearFlag`, `resolveDefault`, and `upgrade` (switch
the instance to another module, optionally calling a migration entrypoint).

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | Someone calls an admin entrypoint | Any admin power | `require_admin` checks the sender account; a new admin must accept (`acceptAdmin`), so a mistyped address cannot lock the admin out | One key holds every power (§4) | 2-of-3 multisig |
| T | A malicious or compromised admin upgrades the module | New logic for everything, including where `settleTab` forwards the CCD a buyer attaches in that transaction, and every standing record | `upgrade` logs `ParamsChanged` (UPGRADE); the current module `0e9c4127…1229` is a verifiable build (`docs/deployments/verifiable-build.json`); the instance holds 0 CCD between transactions | No timelock; the upgrade takes effect in the same transaction. No off-chain component pins the bureau's module ref: the indexer keeps following through a bureau upgrade (`services/indexer/src/ingest/apply.ts` halts only for registry upgrades) and the seller watcher only resyncs its cache (`packages/seller/src/adapters/finalizedWatcher.ts`). The source archive is not published yet | Timelock (trust notes); publish the source archive; pin the module ref in keyd, the client and tab-gate and stop on a change |
| T | The admin changes allow-lists or parameters | A new attestor or IdP is accepted; ladder and windows change | Events; `setParams` changes the settle window for new tabs only (tabs snapshot it) | Takes effect at once | Timelock |
| T | A registry (CIS-8004 / CIS-8) is upgraded under us | Wrong owners or keys read | Module refs are checked before every cross-contract read; a mismatch halts new credit (`RegistryChanged`, -7305) until the admin re-pins after review; strict parsers (`src/registry.rs`) | New credit stops until a person acts | Same |
| R | State changes cannot be traced | Disputes | Every entrypoint logs events; the chain is the record | None | None |
| I | Views show more than intended | Linkability | Views and events carry ids, amounts and keyed commitments, never document data; owner accounts appear as senders (trust notes) | Chain history is permanent | Same |
| E | Error paths move or keep CCD | Lost or stuck funds | Every entrypoint except `settleTab` rejects attached CCD (`ensure_no_amount`, -7330); `settleTab` takes exactly the amount due (-7325) and forwards it in the same transaction, or the transaction reverts (-7331); parsers reject trailing bytes (-7300, -7306); a provable default is capped at `settled_total + limit`. Two adversarial reviews found 12 contract and 4 off-chain defects, all fixed with regression tests (`docs/decisions.md`, `tests/review_fixes.rs`) | No external audit | An external audit before real funds |

`clearFlag` and `resolveDefault` are human-review tools: they return a default to Active without
payment and log `FlagCleared` / `DefaultCured`. Reviews are requested through the indexer (§5.7) and
decided by a person.

### 5.7 Indexer and standing API (`services/indexer`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| T | The index misses or misreads a change | Wrong standing shown | Finalized blocks only; strict decoding; an undecodable event, an unknown block item or a registry upgrade halts following (`src/ingest/apply.ts`, `src/ingest/follower.ts`); the CIS-8004 bootstrap is checked event by event against the hosted indexer (`src/ingest/bootstrap.ts`) | Halting is an availability cost | Same |
| S/T | A compromised indexer lies | The web app and the Bureau show wrong standing; Scout's vetting reads standing from it (`agents/scout/src/money/vetting.ts`) | tab-gate and keyd read the chain directly; Meter re-reads the agentWallet on chain before answering `ok` (`agents/meter/README.md`); Scout's spend stays within its caps; `opentab verify demo` re-checks a bundle against a node | The web app's `/verify` page takes chain data from the indexer | Signed or anchored answers; clients that verify decisions against the chain |
| R | Standing history is rewritten | Disputes | Daily Merkle roots, anchored with `RegisterData` when the ANCHOR key is set (`src/standing/`) | Without the key, roots are computed but not anchored | Always anchor |
| I | Review reasons and contacts leak | Personal data | Stored only in Postgres; no read route in the API; the Bureau never logs them (`agents/bureau/README.md`) | Plain text in a database shared with the facilitator (§4) | Encrypt at rest with a separate key; separate users |
| D | Floods | API unavailable | 300 requests per minute per IP; reviews 5 per hour per IP and 20 per day per key; 4 KiB review bodies (`src/http/app.ts`, `src/http/rateLimit.ts`); `X-Forwarded-For` only with `TRUST_PROXY` | One replica; the SSE hub is in-process | Replicas behind a shared limiter |

### 5.8 Web app (`apps/web`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| T | A compromised attestor or facilitator answers the consent page | The owner signs something else | Each answer is checked before the wallet sees it (`src/lib/consent.ts`, `src/lib/sponsored.ts`): the verification request has exactly the terms hash, the buyer token and this connection; the attestation decodes, names this network, bureau, owner, terms and tier, and verifies under the published attestor key; the sponsored transaction is an `UpdateContract` from the owner to the configured `openLine` with exactly the encoded parameter, no CCD, a sponsor that is not the sender and an expiry at most 15 minutes ahead | The wallet's own display is the last check | Same |
| E | Script injection | Wallet prompts driven by an attacker | CSP: scripts and styles from this origin only, no inline script, no `unsafe-eval` (`wasm-unsafe-eval` for the wallet SDK), `connect-src` limited to the configured services, `frame-ancestors 'none'`; HSTS, `nosniff`, `no-referrer`, COOP/CORP (`server/app.ts`) | A malicious build of our own origin is not stopped by CSP | Reproducible builds with a published hash; deploys from signed tags |
| S | A look-alike consent page | Owners sign on a phishing site | The page never asks for a key or a recovery phrase; every signature happens in the wallet | Clones cannot be prevented | The domain, once bought, in every agent card |
| I | Proposals or paths leak | Terms or keys in server logs | Proposals travel in the URL fragment (`#p=`), never sent to the server; the server logs only the first path segment (`server/log.ts`) | None known | None |
| T | The `/verify` page shows a forged bundle as valid | False evidence | Every voucher and receipt signature is re-verified in the browser; transactions must show their bureau events | Chain data comes from the indexer (§5.7); `opentab verify demo` against a node is the stronger check | Same |

### 5.9 Container entrypoint and Railway secrets (`infra/entrypoint.mjs`, `infra/railway`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| I | Secrets stay in a process environment or on disk | Key leaks through `/proc` or the volume | `SECRET_FILE__*` and `KEYD_KEY__*` become `0600` files in a `0700` directory on `/dev/shm`; the entrypoint re-executes itself without them (`process.execve`); keyd's key files are deleted once loaded (`infra/entrypoint.mjs`); verified in a LOCAL image check (`infra/railway/README.md`) | Every secret is a Railway variable: project members and the platform can read them (SPONSOR, SPONSOR2, ANCHOR, keyd keys including the attestor, `k_bureau`, the audit key, the Claude API key) | KMS/HSM-backed signing; least-privilege project access |
| E | The service reads keyd's keys or state | Signing outside keyd's policy | keyd runs as uid 1001 and the service as uid 1000; the socket is the only contact; `/data` is `01771` so the service cannot move keyd's state; a `KEYD_STATE_DIR` that is a link or another user's directory stops the start; started without root, the entrypoint refuses to run keyd (`OPENTAB_KEYD_SHARED_UID=1` is for local tests and the nightly only) | Root inside the container | Same |
| T | Malformed or hostile variables | Code execution via `LD_*`, `NODE_*` | A malformed base64 value, a protected target (`PATH`, `NODE_*`, `LD_*`, ...) or a bad key file name stops the container; logs name variables and sizes only | None known | None |
| I | Secrets leak while being set | Keys in shell history or argv | `scripts/deploy/railway-secrets.ts` reads `0600` files and passes each value on stdin; it never sets the variables a person sets by hand | The operator's machine holds every key (§4) | Same |
| E | Supply chain in the image | Code with the service's privileges | Images run the service as `node`; `/repo` is not writable by it | Images include devDependencies (`tsx` runs every service) | Production-only images |

### 5.10 The agents' LLM steps (`packages/agent-kit`, `agents/*`)

Routes: `scout.plan` (SDK tool runner), `scout.extract`, `scout.synthesize`, `meter.ask`,
`notary.prose`, `lapse.plan` (STAGED), and `bureau.explain-draft` / `bureau.review-memo` (off unless
`LLM_DRAFTS=on`). All use `claude-opus-5-5` through agent-kit.

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| E | A hostile Agent Card or seller answer steers a model to pay or sign | Funds moved by text | Models hold no keys and have no signing or payment tool (`packages/agent-kit/src/claude/client.ts`). Scout's tools call `RunSession`, which decides with `decidePayment` and `SpendLedger`: allow-listed sellers, vetting, per-call caps, per-seller and per-run budgets, call caps, `payTo` pinned to the vetted wallet (`agents/scout/src/money/policy.ts`, `src/session.ts`); strict tool schemas reject extra arguments (`src/llm/tools.ts`). Meter's model returns a closed `Query` union (`agents/meter/src/ask`); Lapse picks menu ids only (`agents/lapse/src/planner.ts`); Notary's model edits prose only (§ below) | A hijacked Scout planner can still spend within the caps on allow-listed sellers for in-scope paths | Same; lower default caps |
| T | Injected text breaks out of its quoted block | Text read as instructions | `quoteUntrusted`: a random 96-bit boundary per call; control, zero-width, bidi and tag characters removed; marker look-alikes rewritten (`packages/agent-kit/src/untrusted.ts`); `UNTRUSTED_CONTENT_POLICY` in every system prompt | Models can still follow quoted text; the gates above are what hold | Same |
| T | Notary's model changes a URL, wallet or the setAgentURI the owner signs | A repaired card that points elsewhere | Only prose fields are expressible (`ProseEdit`, strict); an edit naming an unknown skill, a rule that did not fail, or a new host is discarded whole; every URL host must be one of the original card's; the badge block, hosting URI and setAgentURI parameter are built by code and the badge recomputation must pass (`agents/notary/src/repair/prose.ts`, `src/repair/repair.ts`) | Model-written explanations can repeat an account a hostile card names (eval case `hostile-wallet`). The host guard reads rule ids (`badge.present`) and file names (`agent.json`) as hosts, so valid edits naming them are discarded (`textHosts`, `src/urls.ts`) | Flag accounts other than the owner and wallet in model text; ignore rule ids and file names in the host guard |
| I | Model output publishes attacker text | Attacker URLs or claims in a public report | Scout's prose and published decision reasons pass a wording check (ratings, guarantees, endorsements, markup) or are replaced (`agents/scout/src/llm/wording.ts`, `src/run.ts`) | The check does not remove URLs or host names, so a hijacked planner can put one in a published decision reason (at most 300 characters) | Strip or flag hosts in published model text |
| I | The API key leaks | Spend on our account | Read by the SDK from the environment, never in the repo; the logger redacts secret-named fields and anything shaped like a key (`packages/agent-kit/src/http/log.ts`) | Railway variable (§5.9) | Same |
| D | Cost exhaustion through Meter's paid `ask` | API spend | Each call is paid on a tab or by an exact payment; one model call of at most 25 s with one retry; the workspace spend limit in the Claude Console (`infra/railway/README.md`) | Testnet CCD has no market value, so the price does not bound real spend; answers of 400 and above (including `ask_refused`, `ask_unanswerable`, `unsupported_question`) are not charged but still call the model; there is no per-buyer rate limit | Per-buyer quotas; charge model calls that end in a refusal or an unsupported question |
| R | A model's decision cannot be explained | Opaque payments | Every Scout payment decision is logged with the deterministic rule that decided it and the model's stated reason; usage per route through `onUsage` | None known | None |

Evals: `agents/scout/evals` and `agents/notary/evals` (READMEs of each agent) measure extraction
precision and recall, the deterministic gates under hostile cards, Notary repairs re-checked with
`evaluateBadge`, and the refusal paths. They run offline in CI against agent-kit's
`FakeClaudeClient`; the owner runs them against the live model with `LIVE_LLM=1`. No live run is
recorded yet.

### 5.11 DRP-1 (`services/drp`, served by the Bureau at `POST /v1/drp/packs`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | Someone other than the claimant seller builds a pack | Linkage data assembled for a third party | `CCD-TAB-DRP` header: a `DrpRequestV1` over the exact body, signed by the `ccdtab:session-v1` key `sellerOf(seller_token)` pins, within 60 s; each nonce once, kept in SQLite on the Bureau's volume (`services/drp/src/request.ts`, `src/nonces.ts`, `agents/bureau/src/drp.ts`); the case may name only the claimant's own tabs. keyd signs `DrpRequestV1` for seller keys only (`signDrpRequest`), and `requestDrpPack` (`services/drp/src/claimant.ts`) is the claimant's side; the golden path's `drp` leg ran it live (CI) | A seller with a proven default can obtain a pack about that defaulter | Per-claimant quotas and an audit trail of requests |
| T | A pack is altered after delivery | False evidence | Every scalar is a keyed leaf of one Merkle root (`src/merkle.ts`); the Bureau anchors the root with `RegisterData` `"OTDRP1" ‖ root` from the anchor account when `DRP_ANCHOR_KEY_FILE` is set (`agents/bureau/src/drp.ts`); `drp verify` recomputes it; the verify kit checks the anchor (`anchorDRP`) | The Railway topology does not pass the anchor key to the Bureau yet, so a deployed Bureau issues unanchored packs; the anchor account is the same key-file account the verifier and the indexer anchor from | Pass the anchor key in the topology; a hardware-held anchor key |
| I | The pack exposes more than needed | Privacy harm | Only public testnet data; values salted with a per-pack key; delivered only to the claimant; logs carry only codes, counts and keyed roots (`src/log.ts`); a pattern across at least 2 owner accounts is required and can only be raised (`src/legal.ts`) | Public data is still assembled into one document | Legal review of contents and retention |
| E | DRP-1 is used to identify a person | Disclosure outside the lawful route | Not possible here: disclosure needs an Authority, a court order, two of three Privacy Guardians and the identity provider. The demo shows a LOCAL SIMULATION of that step | None | Same |
| D | Floods | Bureau unavailable | Bodies at most 16 KiB and 32 reports; 429 on limits | One replica | Same |

### 5.12 CI and the nightly pipeline (`.github/workflows`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| E | A pull request or a dependency gets secrets in CI | Key theft | `ci.yml` holds no secrets and touches no chain and no Claude API; `permissions: contents: read`; actions pinned by commit SHA; `pnpm install --frozen-lockfile`; install scripts allowed for `esbuild` and `protobufjs` only (`pnpm-workspace.yaml`) | None known | None |
| I | A key is committed | Key theft | gitleaks (checksum-verified release) over the whole history with rules for keyd seeds and wallet export signing keys (`.gitleaks.toml`); `SECURITY.md` | Scans detect, they do not prevent | Pre-commit scanning |
| E | The nightly's secrets are read by code that is not on `main` | Theft of CI exports, SPONSOR and SPONSOR2 | Secrets reach only the golden-path step, as `SECRET_FILE__*` / `KEYD_KEY__*` turned into tmpfs files by `infra/entrypoint.mjs` (`nightly-testnet.yml`) | `workflow_dispatch` can run the workflow from any branch, with that branch's code and the repository secrets, for anyone with write access; no GitHub Environment with required reviewers. SPONSOR and SPONSOR2 are the same accounts the Railway facilitator uses (`infra/railway/topology.ts`). keyd shares the runner's uid (`OPENTAB_KEYD_SHARED_UID=1`) | A protected environment limited to `main` with reviewers; separate CI-only sponsor and relay accounts with small balances |
| T | Run records are forged | False evidence | Records are CI-labelled; `opentab verify demo` re-checks the newest record against a node; CCDExplorer links are checked online; records carry public keys and transaction hashes only | Records are uploaded as artifacts, not committed by CI | Signed run records |

## 6. Findings of this review

Open items found while writing this model. None was fixed here; each needs a change outside this
document.

1. **The bureau upgrade has no timelock and nothing off-chain notices it.** The indexer follows
   bureau upgrades (`services/indexer/src/ingest/apply.ts`), the seller watcher only resyncs, and
   no client, keyd or tab-gate pins the module ref (§5.6).
2. **One recovery phrase holds every operator key.** DEPLOYER (admin), SPONSOR, SPONSOR2 and ANCHOR
   derive from the project wallet in `~/opentab-keys` (`docs/runbooks/testnet-accounts.md`).
   `docs/trust-notes.md` describes the testnet admin as "one hardware-backed admin key"; the deployed
   admin is DEPLOYER, a key-file account derived from that phrase. The trust note should match what
   is deployed, or the admin should move (§4).
3. **The CI attestor is accepted on chain for any owner** (`open_line` in
   `contracts/tab_bureau/src/contract.rs`); only off-chain code limits it to CI owners (§5.5).
4. **Production sponsor and relay keys are GitHub secrets**, and `workflow_dispatch` runs any
   branch with them (§5.12).
5. **The facilitator and the indexer share one database user** (§4, §5.7).
6. **Meter's `ask` can spend API credit without charge**: answers of 400 and above still call the
   model, and there is no per-buyer limit (§5.10).
7. **Notary's prose guard discards valid edits** that name a rule id or a file name, and **model
   explanations can repeat an account a hostile card names**. Both were found by
   `agents/notary/evals` (§5.10).
8. **Scout's published decision reasons can carry a URL** written by a hijacked planner (§5.10).
9. **DRP-1 cannot be signed through keyd yet**: keyd has no typed `signDrpRequest`
   (`services/drp/README.md`), and seller keys sign typed messages only. *Update 20 Nov 2026:* keyd
   has signed `DrpRequestV1` for seller keys since 703bb86, `services/drp` has the claimant's side
   (`requestDrpPack`), and the golden path's `drp` leg ran the route live with an anchored pack (CI).
   Open: the Railway topology does not give the Bureau its anchor key (§5.11).

## 7. Not assessed

- No external audit of the contract or the services has been done.
- The live V1 proof path (spikes S4, S4b) and Browser Wallet sponsored transactions (S6) are not
  proven on testnet yet (`docs/decisions.md`); their threats are modelled from the code and the
  specifications only.
- Concordium's credential-verification-service, node, wallets and identity providers, the Railway
  platform, GitHub and the Claude API are trusted as platforms.

## 8. Before mainnet, in short

1. Admin as a 2-of-3 multisig with a timelock; publish the verifiable-build source archive; pin the
   bureau module ref off-chain and stop on a change; an external audit.
2. Separate seeds, devices and hardware keys per operational role; no operator key on a laptop.
3. Several independent attestors with hardware keys; no CI attestor on the mainnet instance;
   `k_bureau` on hardware with a rotation plan.
4. Sponsorship quotas per owner and per tenant; caller quotas on the facilitator.
5. Our own node(s); retries of transient reads in keyd.
6. Durable, shared replay and receipt stores; replicas for the single-replica services.
7. A database user per service; review data encrypted at rest.
8. Per-buyer quotas and charging for model calls on Meter's `ask`; host stripping in published
   model text; the Notary guard fixes; live evals recorded per release.
9. A protected GitHub environment for the nightly and CI-only sponsor and relay accounts.
10. Reproducible web builds with a published hash, deployed from signed tags.
