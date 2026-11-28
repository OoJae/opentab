# Threat model

A STRIDE threat model of OpenTab as built on 20 Nov 2026, on Concordium **testnet** only, updated on
25 Nov 2026 to the deployed system: thirteen Railway services (fourteen with the uptime monitor of 28 Nov) and Postgres in one project, nine of
them on `<role>.useopentab.com`, seven agents registered wallet-first with their cards pinned on chain,
and the first credit lines opened by owners in Browser Wallet (`docs/decisions.md`, 24 and 25 Nov),
and again on 26 Nov 2026 to wave 3: MCP tools on tabs (§5.13, §5.14), the handshake's A2A
JSON-RPC binding (§5.4) and signed agent cards (§5.15), deployed that day with every card re-pinned
signed (`docs/decisions.md`, 26 Nov).
For each component it lists the threat, its impact, the mitigation in the code (with the file that
implements it), what remains with that mitigation in place, and what we would change before mainnet.
It covers the code in this repository and the services we operate. Concordium's node software,
wallets, identity providers and the CIS-8004 / CIS-8 registries are out of scope except where we
depend on them.

Labels used in this repository and here: **CI** (lines opened by the flagged CI attestor and runs of
the nightly pipeline, excluded from metrics), **STAGED** (Lapse-1, Lapse-2 and Lapse-3: our own
defaulter and its owner's other agents), and
**LOCAL SIMULATION** (the Privacy Guardian step of identity disclosure, which cannot run on testnet).

STRIDE: **S**poofing, **T**ampering, **R**epudiation, **I**nformation disclosure, **D**enial of
service, **E**levation of privilege.

## 1. Trust boundaries

| Boundary | What crosses it | How it is authenticated |
|---|---|---|
| Owner's Browser Wallet ↔ web app, verifier, facilitator | line terms, V1 presentations, sponsored transactions | the owner's wallet signature; a zero-knowledge presentation bound to `hex(terms_hash)` |
| Buyer agent ↔ seller agent (HTTPS) | handshake, vouchers, receipts, closes | ed25519 signatures by session keys bound in CIS-8 under `ccdtab:session-v1` (spec §2, §5) |
| Buyer ↔ seller agent's A2A endpoint ↔ its tab-gate | the handshake's hello and accept inside an A2A `SendMessage` (spec §5.1), relayed by the agent to its gate | the same signatures as the HTTP binding; the relay is unauthenticated and holds no key (§5.4) |
| Buyer's MCP client ↔ seller's `POST /mcp` (Streamable HTTP) | `tools/list`, tool calls with a voucher or exact payment in `_meta["x402/payment"]`, results with receipts (spec §4.1) | the voucher and receipt signatures of a tab call; `tools/list` is unauthenticated (§5.13) |
| MCP host ↔ the buyer's local proxy (`opentab mcp`, stdio) | tool calls from the host's model, tool results and descriptions from the seller | none: the proxy trusts the host that started it; its caps bound what calls can spend (§5.14) |
| Card readers ↔ agent cards | the A2A card at `agent_uri` | SHA-256 = the on-chain `metadata_hash` where read through the pin; a JWS by a CIS-8-bound key over the A2A members only (§5.15) |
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
  (relay), ANCHOR, ANCHOR_INDEX, ANCHOR_DRP, DEPLOYER (bureau admin) and the agent wallets (Browser
  Wallet exports); the verifier's `k_bureau` HMAC key and audit key; the Claude API key; a buyer's
  agent-wallet export, which the buyer's MCP proxy reads into memory (§5.14). Session keys and the
  attestor key also sign agent cards (§5.15).
- Personal data: attributes revealed during a T1/T2 attestation (in memory only), review-request
  reasons and contacts, credential evidence assembled into a DRP-1 pack, Scout's per-owner report
  files. [`docs/dpia.md`](dpia.md) is the data-protection draft for all of it.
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
| SPONSOR (facilitator sponsor) | Sponsored `openLine`, `registerSeller`, `openTab`, `closeTab` and `settleTab` (`/redeem`) fail when it runs dry or its daily budget is used | Parties can send unsponsored transactions and pay their own fees | Daily microEUR caps per facilitator: €5 per owner (`OWNER_DAILY_BUDGET_EUR`, raised on 25 Nov from the €0.50 default after it refused Scout's first two attempts at one settlement, tab 33's first (`263abb10…`), which then landed 11 s late), €20 for the sponsor, €5 for the relay. Low-float alarm at `LOW_FLOAT_CCD`: 1,600 CCD in the topology, about three days of SPONSOR's spend (about 530 CCD a day since 18 Nov); below it the facilitator's `/healthz` is `degraded` and the uptime check fails (`services/facilitator/src/config.ts`, `infra/railway/topology.ts`, `.github/workflows/uptime.yml`) | Funded per tenant; signing through `@ccd-agent-kit/ccd-signer` or a KMS instead of a key file |
| SPONSOR2 (relay) | Relayed `reportDefault` / `pruneExpired` fail | A seller owner or wallet can send `reportDefault` itself | Daily relay cap; the same low-float alarm | As SPONSOR |
| One sponsor and one relay for everything | SPONSOR and SPONSOR2 are the fee payers of the hosted facilitator, of the nightly's local facilitator (GitHub environment secrets, §5.12) and of local golden-path runs. Each facilitator keeps its own ledger, so the daily caps hold per facilitator, not per account: the hosted one allows €20 a day from SPONSOR and the nightly's €60 (`e2e/testnet/src/services.ts`), from one balance. The relay sends `reportDefault` as the sender, so two facilitators relaying at once race for its nonce (`infra/railway/README.md`). A leak through either path spends both balances. No spare funded sponsor is configured | The chain; parties paying their own fees | The nightly runs once a day at 03:17 UTC, for about 15 minutes, and only when its eight secrets are set; both balances are public on `https://pay.useopentab.com/healthz` (16,312 and 19,599 CCD on 25 Nov) | CI-only sponsor and relay accounts with small balances; a spare funded sponsor the facilitator can switch to |
| ANCHOR, ANCHOR_INDEX, ANCHOR_DRP | ANCHOR (sent by `cvs`): no CCDVRA/CCDVAA anchors, so no new lines. ANCHOR_INDEX (the indexer, opt-in): no anchored daily standing root. ANCHOR_DRP (the Bureau): DRP-1 packs issued unanchored | Existing lines and tabs | One sending account per service, so no two senders race for a nonce (`infra/railway/README.md`); `ANCHORS_PER_DAY` cap at the verifier | Hardware-held keys |
| The production attestor (verifier + its keyd on Railway) | Down: no new lines. Compromised: see §5.5 | Existing lines and tabs | Key in keyd under its own uid | Several independent, allow-listed attestors; key on hardware |
| Facilitator, indexer, tab-gates, Notary (one replica each; `infra/railway/README.md`) | The service is unavailable until Railway restarts it | The chain and the other services | Railway health checks and restarts; the uptime monitor on Railway (`services/uptime`) runs the checks below once a minute and records each round; scheduled every 30 minutes while the repository is private (GitHub started it about three times a day on 26–28 Nov (runs 5.8 to 10.2 hours apart)), a GitHub workflow checks the nine public endpoints, each agent's pinned card (committed, with one OpenTab signature), and, through the sellers' edges, the two private tab-gates (terms, an A2A hello the agent relays, Meter's MCP `tools/list`), and fails loudly (`.github/workflows/uptime.yml`, `scripts/ops/uptime.ts`); `cvs` is private and covered by Railway's checks only | Replicas with shared state where needed; paging on the monitor's transitions (it only logs them) |
| A CIS-8004 or CIS-8 upgrade by its operator | `tab_bureau` refuses `registerSeller`, `openLine` and `openTab` with -7305 `RegistryChanged`, and `check_spend` answers NoGo 11 `RegistryChanged` for every tab, so sellers refuse paid calls. Every off-chain registry read fails closed with `RegistryChangedError` (`packages/registry/src/chain.ts`): the verifier attests nothing, handshakes fail, Scout, Meter and Notary cannot read agents. The indexer's follower halts at the upgrade block (§5.7) | `settleTab`, `reportDefault`, `closeTab` and `closeLine` read no registry, so tabs still settle, defaults are still reported and lines close; the indexer API serves what it stored | `docs/runbooks/registry-upgrade.md`: review, move the repository pins, `scripts/testnet/repin-registry.ts` (dry run, then the admin's `repinRegistry`), redeploy every service; the indexer follows an upgrade to its pinned module, so it resumes once the pins move. New credit stays halted until a person has done all of it | An alert on the registries' module refs (`watchRegistryModules` in `@opentab/registry` exists, unused); an agreed notice period with the registry operator |
| One Postgres database for the facilitator and the indexer | Both services lose their store; one leaked `DATABASE_URL` reads both schemas | The chain | Separate schemas (`facilitator`, `indexer`), same user | A database user per service |
| The public testnet node | Rate limits (HTTP 429) and slow spells stall keyd, tab-gate, the indexer and the handshake; they fail closed | Signed state already held | Shared backoff in the indexer; bounded retries of transient reads in keyd and the verify kit; keyd and tab-gate refuse rather than guess | Our own node(s), with the public node as fallback |
| Railway project | Every runtime secret is a Railway variable (§5.9) | The chain and anything not hosted there | Secrets as tmpfs files, privilege separation in the container | KMS/HSM-backed signing; reviewed project access |
| GitHub secrets of the nightly (environment `testnet-nightly`) | The nightly's CI exports, which include SPONSOR and SPONSOR2 (§5.12) | Everything else | Environment secrets, deployable from `main` only; only the two jobs that declare the environment get them: the gate job checks that they are set, and one step of `golden-path` uses them | Required reviewers on the environment; separate CI-only accounts |
| Claude API and its key | LLM steps fail; every step falls back (templates, fixed prose, menu order) | All payment and signing paths (no model in them) | Workspace spend limit (manual, `infra/railway/README.md`) | Per-route quotas; alerting on spend |
| The npm package `@useopentab/cli` and the account that publishes it | A malicious release runs on buyers' machines. The documented MCP host config starts the proxy with `npx -y @useopentab/cli@0.1.3 mcp`, a pinned version (`packages/mcp/README.md`); a host config without the pin fetches the newest release at each start, and the proxy reads the agent-wallet export and reaches keyd (§5.14) | Everything that does not run the CLI; `verify` re-checks the chain and holds no key | 0.1.0 published 25 Nov, 0.1.1 (with `mcp`) 26 Nov, 0.1.2 27 Nov and 0.1.3 28 Nov, each with the owner's security-key confirmation; the documented host configs pin 0.1.2; the build pins every dependency to the tested version and refuses to publish without a dated changelog (`packages/cli/build/build.ts`) | npm provenance and 2FA on publish; a pinned version in every documented host config (finding 17) |
| Hosted registry services (MCP builders, check-badge, hosted indexer for the CIS-8004 bootstrap) | Notary uses its local builders; Scout reports disagreement; the bootstrap waits | Local badge recomputation (`@opentab/registry`) | Local fallbacks, cross-checks | Same; not ours to operate |
| The public domain and DNS | Agent card URLs are pinned on chain by `setAgentURI`; losing the domain breaks every badge, and a new holder of the name could serve other cards at the pinned URLs (they would not hash to the pinned `metadata_hash`, so badges fail) | The chain | `useopentab.com`, registered 24 Nov 2026 (Namecheap, BasicDNS); nine Railway custom domains with their CNAME and TXT records and certificates; the seven agents' cards pinned under it (decisions log, 24 and 25 Nov) | Registrar lock, DNSSEC where offered, monitored renewal |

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
| D | keyd cannot read the chain | No signatures | Retries transient node errors when it reads a tab's terms (at most 4 attempts per call, backoff with jitter, 30 s per lookup, a shared pause after HTTP 429) and keeps one read per tab in flight for all lanes (`src/chain/retry.ts`, `src/chain/bureauTabDirectory.ts`); fails closed with `unavailable` when the tab's bound still cannot be read; 8 requests in flight per connection, 32 connections, 64 KiB lines | A long slow spell of the public node still refuses signatures for its duration (16 lanes opening at once timed out a run before the retries, decisions log, 19 Nov) | Own node |
| E | A caller gets keyd to sign arbitrary bytes | Any message, any domain | No sign-bytes method exists (`SIGNING_METHODS`, `src/roles.ts`); params parsed strictly with zod into codec types (`src/rpc/protocol.ts`, `src/validate.ts`); domain tags separate message kinds (spec §1) | None known | None |

### 5.2 Facilitator: sponsor, relay, x402 exact, budgets (`services/facilitator`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | Anyone calls `/sponsor/build`, `/sponsor/submit`, `/relay`, `/verify`, `/settle`, `/redeem` (no caller authentication) | The sponsor pays for transactions we did not intend | Allow-listed (bureau, entrypoint) pairs only: build `openLine`, `registerSeller`, `closeLine` (`src/services/sponsorBuild.ts`); submit `openTab`, `closeTab`, sent by a party of the tab, with no CCD (`src/services/sponsorSubmit.ts`); relay `reportDefault`, `pruneExpired` (`src/services/relay.ts`); a dry run before signing (`src/pipeline.ts`); energy cap 25,000 NRG, expiry at most 600 s (`src/config.ts`) | Anyone with a valid, allow-listed transaction gets it sponsored | Caller quotas per owner and origin |
| T | `/redeem` is asked to sponsor a `settleTab` that pays the wrong amount or comes from the wrong account | Wrong settlement | Recomputes the amount due from `tabOf` and the CloseVoucherV1 and checks the sender is the tab's buyer wallet (`src/services/redeem.ts`, `src/services/settlement.ts`); the contract checks the amount again (§5.6) | None known | None |
| T | An x402 exact payment pays someone else | A buyer pays an attacker | `payTo` must be the paid agent's CIS-8004 agentWallet; no facilitator account as sender or recipient; CCD only unless a PLT is allow-listed (`src/exact/policy.ts`) | None known | None |
| R | Sponsored spend cannot be attributed | No accounting | Postgres ledger of every transaction's fee in NRG, microCCD and microEUR, with the paid calls it settled (`src/ledger/ledger.ts`) | Shares a database user with the indexer (§4) | A database user per service |
| I | Sponsor or relay keys leak | Their testnet balances can be spent | Key files must be absolute, mode 600, single-key, testnet; the node's genesis is checked at start (`src/config.ts`, `src/keyFileSigner.ts`) | Keys are files on a tmpfs in the container (§5.9) | ccd-signer or KMS-backed signing |
| D | Many owner accounts drain the sponsor's daily budget | Sponsored flows fail for everyone until the next day | Daily caps: €5 per owner on Railway (`OWNER_DAILY_BUDGET_EUR`; the code default is €0.50), €20 sponsor, €5 relay; one request in flight per payer, queue depth 8 (`src/config.ts`, `src/queue.ts`); low-float alarm at 1,600 CCD (§4) | Four owners at their €5 use up the sponsor's €20, and a party with many accounts can do it alone. A settlement refused by a budget lands late or not at all (on 25 Nov the budget refused two attempts at tab 33's first settlement, `263abb10…`, which landed 11 s late), and the bureau records it as late. The caps hold per facilitator, and the nightly's has its own (§4) | Quotas tied to standing; separate sponsors per tenant; settlements exempt from the per-owner budget, or budgeted apart |
| E | The facilitator host is compromised | Sponsor and relay balances can be spent | It never holds a buyer's sender key, so it cannot move a buyer's funds | Sponsor and relay keys are also GitHub secrets (§5.12), and the same accounts pay for the nightly (§4) | Separate CI accounts |

### 5.3 tab-gate and the seller runtime (`services/tab-gate`, `packages/seller`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A forged or foreign voucher pays a call | Unpaid service | Voucher signature against the line's session key, lane and seq rules, price bound (`packages/seller/src/engine.ts`, `src/middleware.ts`); `GET /tab/:id` needs a `CCD-TAB-AUTH` `TabStatusRequestV1` signed by the line key, within 60 s (`services/tab-gate/src/app.ts`) | A captured status header can be replayed for 60 s, to read status only | None |
| T | The answer differs from what was receipted | Disputed receipts | The receipt hashes the exact bytes sent; the proxy asks for identity encoding and strips `content-encoding` (`services/tab-gate/src/proxy.ts`); bodies are read hashed up to 8 MiB (`packages/seller/src/util/readHashed.ts`) | None known | None |
| R | Either side denies a call | Disputes | Buyer-signed vouchers and seller-signed receipts, kept in the seller's SQLite store (`packages/seller/src/store/sqlite.ts`); automatic `reportDefault` from the buyer's own vouchers (`packages/seller/src/reporter.ts`) | The store is one SQLite file on one volume: losing it loses the seller's evidence | Replicated or backed-up receipt store |
| I | Tab data or payment headers leak | Exposure of a buyer's activity, or of a pending signed transaction | Tab status only to the tab's buyer; payment headers never reach the upstream in full mode (`src/proxy.ts`) | None known | None |
| D | A stale `check_spend` lets a defaulted buyer keep calling | Seller loss up to the cache window | Cached answers live at most 30 s and are dropped by finalized-block events (`packages/seller/src/spendGate.ts`); a stale tab can only make the OverLimit check stricter; chain unavailable answers `503`, uncharged; request bodies capped at 1 MiB | If the event stream stalls, a fresh default is seen up to 30 s late; the contract's close rules allow one more minute of service (`contracts/tab_bureau/README.md`) | Watcher-lag monitoring |
| D | Several exact transfers signed with one nonce each reach the upstream | Upstream cost (Meter runs the model) for payments of which only one can settle | tab-gate reserves the sender account (an alias's first 29 bytes) and nonce once `/verify` accepted the payment, signature included (so a forgery naming someone's account and nonce never holds it); the others get `409 nonce_in_use` without reaching the upstream or `/settle`; the nonce stays reserved for 15 minutes after a settlement that is or may be on chain (`services/tab-gate/src/exact.ts`) | Per gate process: two sellers' gates, or a gate restarted within those 15 minutes, can each serve one such payment; the bodies of those that do not settle are withheld | A reservation at the facilitator, shared by every gate |
| E | One exact payment pays several calls, or none | Unpaid service; or a buyer who paid gets nothing | One payment pays exactly one delivered call. The gate keeps a delivery state per payment (pending, settled, delivered) in the seller's SQLite file: a payment that settled but whose call was not delivered (the `/settle` answer was lost, the gate stopped) is served once when it is sent again, without settling again; a delivered one is refused with its settlement; one delivered call per settlement transaction. A pending or settled payment is resumed or served only for the header that created its record (a binding over the whole header, the buyer's payment identifier included), not for the signed payload rebuilt from its public on-chain transaction under another header (`payment_mismatch`). A payment must have accepted this gate's offer, and the facilitator's `/verify` reports, and its `/settle` replays, a settlement only to the requirements it paid (`services/tab-gate/src/exact.ts`, `src/exactStore.ts`; `services/facilitator/src/exact/service.ts`) | A call recorded delivered whose bytes never reach the buyer (the process stops in between) is not served again; the buyer keeps the settlement. Losing the SQLite file lets each settled payment be served once more | A replicated or backed-up store |

The seller carries the credit risk of each tab up to its limit (§3). tab-gate's MCP endpoint runs
every tool call through these same middlewares, store and exact-payment log (§5.13).

### 5.4 Handshake (`packages/handshake`)

What runs. The package has two sets of checks. The P0 checks run on every handshake. The P1 checks
are on by default in the code of tab-gate, Scout and Lapse (26 Nov 2026); each can be turned off by
configuration, and the Railway topology turns none off (`infra/test/topology.test.ts` keeps it so):

- on the seller side (`services/tab-gate/src/handshake.ts`, `src/main.ts`): the buyer's badge is
  recomputed locally and refused (`badge_invalid`) unless the seller policy has
  `admitBadgeInvalid` (Meter's does not, Notary's does); every credential of the line owner must
  stay valid through the line's `valid_until` (`owner_credential_expired`); the seller's own card at
  its `agent_uri` must hash to its `metadata_hash` and declare `aud.url` (`card_unavailable`,
  `url_not_in_card`), and, when it carries an OpenTab card signature (spec §2.12), have one that
  stands (`503 card_signature_invalid`; signatures by keys outside CIS-8 are not checked, and a
  signature is never required); a per-badge token bucket (5, then 6 a minute) counts every hello as soon as
  its line authenticates the badge, before any P1 read starts, and a per-client bucket (30, then 60
  a minute) counts requests before the body is read, keyed on the last `X-Forwarded-For` entry,
  which the agent's edge forwards from Railway's proxy (`TRUST_PROXY=1`; tab-gate is on the private
  network, so buyers reach it only through the edge; without the header the gate counts the edge's
  socket address, and every client shares one bucket);
- on the buyer side (`agents/scout/src/wiring.ts`, `agents/lapse/src/main.ts`,
  `HANDSHAKE_SELLER_CHECKS`): before the hello is sent, the seller's badge must recompute valid and
  its card at `agent_uri` must hash to its `metadata_hash` and declare the URL dialled; a card that
  carries an OpenTab signature must have one by a key CIS-8 binds, Active, to the seller's owner
  (`seller_card_signature_invalid`). The verdict is cached with the card (5 minutes), so a signing
  key revoked within that window is seen at the next fetch.

The seller starts the badge and credential reads only once `lineOf` shows the line pins the
presented session key and names the presented badge, and only within that badge's budget, so a
hello from a key no line pins never makes it fetch a card. Badges, cards and credentials are cached
per token or account for 5 minutes; a read or card fetch that fails is never cached. A card that
could not be fetched (an HTTP error, a timeout, a DNS failure) says nothing about the badge: the
gate answers `503 chain_unavailable` (or admits the buyer, if its policy admits invalid badges) and
fetches again on the next handshake, and the buyer reports the seller's as `card_unavailable`. Before
the checks were turned on, a read-only run of the same adapters against the hosted agents
(`services/tab-gate/scripts/preflight.ts`, 25 Nov 2026) found every hosted agent passing: the badges
of Scout, Meter, Notary, the Bureau and Lapse-1 to Lapse-3 recompute valid, Meter's and Notary's
pinned cards are served at `agent_uri`, hash to `metadata_hash` and declare
`https://<role>.useopentab.com/.well-known/ccd-tab/handshake`, and the owners of lines 3 and 4 hold
credentials valid through December 2030. The CI buyer 1307 (lines 0 to 2) had no badge-valid card
until it bought Notary's repair on 26 Nov 2026
([`e2e/runs/2026-11-26-notary-repair-071734Z`](../e2e/runs/2026-11-26-notary-repair-071734Z.md)); it
only dials the golden path's own gates, which run the badge check on it once its badge is valid
(`e2e/testnet/src/p1.ts`). Cost: a cold P1 handshake waits for about one card fetch more at
the gate than a P0 one, a warm one for nothing more (`services/tab-gate/scripts/bench-handshake.ts`);
the hosted latency is on each gate's `/metrics` (`tabgate_handshake_duration_seconds` by outcome,
and the timings of each check and chain read).

The A2A binding (spec §5.1, `src/a2a.ts`) changes only the transport. Meter's and Notary's A2A
endpoints relay the `{ hello, sig }` of a `SendMessage` that activates `urn:ccd-tab:v1` to their
gate's handshake route, passing `X-Forwarded-For` on as the edge does, and the gate's one responder
also answers at its `HANDSHAKE_A2A_URL` (`aud.url` must name it). The relay holds no key and cannot
alter a hello or an accept unnoticed: the seller verifies `JCS(hello)` under the buyer's key, and the
buyer verifies the accept and the agreement under the seller's pinned key. Over A2A the canonical
form is required of the data part's value, not of the JSON-RPC request bytes; the signatures cover
the same `JCS(hello)` and `JCS(accept)` either way. The nonce store, both rate limits and every P1
check are the gate's and shared by both bindings, so a hello is accepted once whichever binding
carries it. Relayed hellos take the agent's A2A concurrency slots (8 at once), which its skills
share: a flood of hellos can make the skills answer `429` before the gate's per-client bucket
refuses them.

How the binding is held together, in the code:

- **One responder, one audience list.** tab-gate builds one `HandshakeResponder` whose `publicUrls`
  are its HTTP handshake URL and `HANDSHAKE_A2A_URL` (`services/tab-gate/src/app.ts`); the topology
  sets the latter to the agent's own `https://<role>.<domain>/a2a/v1` and nothing else
  (`infra/railway/topology.ts`). A hello names the URL dialled in `aud.url`, so a hello relayed by
  any other A2A endpoint, or dialled at another path of the same agent, is refused as for HTTP.
- **The relay.** The agent's extension (`a2aHandshakeExtension`, `packages/handshake/src/a2a.ts`)
  claims a message only when the request activates `urn:ccd-tab:v1` in `A2A-Extensions` and its
  metadata says `handshake: "hello"`; it takes the one data part (media type absent or exactly
  `application/json`, else `invalid_hello` without forwarding) and hands `JCS(data)` to the gate
  (`gateForward`): only `content-type`, `accept`, `accept-encoding: identity` and the client's
  `X-Forwarded-For` go on, redirects are not followed, the answer is read up to 64 KiB within 15 s,
  and a gate that does not answer becomes the in-band `502 gate_unavailable`. A 3xx or other
  non-error status from the gate is answered as `502` too, never as an accept.
- **The rate-limit bucket.** Behind Railway's proxy, which appends the client's address,
  `gateForward` passes `X-Forwarded-For` on unchanged, and the gate (`TRUST_PROXY=1`) keys its
  per-client bucket on the last entry: an A2A hello and an HTTP hello from one client share one
  bucket. A forward to an in-process responder (`handlerForward`, not deployed) puts every A2A
  client in one bucket (`A2A_SOURCE`) unless given `lastForwardedFor`, because without a proxy that
  appends, the client writes the header itself and could pick its bucket.
- **Echoed `A2A-Extensions`.** The answer lists only the extensions this route serves and the
  request activated, at most 16 read (`packages/agent-kit/src/a2a/jsonrpc.ts`); no client text is
  copied into a response header.
- **The buyer dials only the seller's own origin.** `chooseHandshakeTarget` dials the card's A2A
  endpoint only when it is on the origin of the seller URL the buyer was given, else
  `<origin>/a2a/v1` when told to use A2A; a card naming an endpoint on another host never makes the
  buyer dial that host, and under P1 an undeclared fallback is refused `url_not_in_card` before any
  dial. In `auto` the buyer dials HTTP unless the card names the A2A binding alone; Meter's and
  Notary's cards name both, so buyers in `auto` dial HTTP. A JSON-RPC error, a `Task` or another
  shape is a failed transport (`transport_error`), never a refusal by the seller; the A2A transport
  keeps `fetchTransport`'s guards (https only, no redirects, no credentials, a deadline and a cap).

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A party impersonates a buyer or seller agent | A tab opened with the wrong party, or paying the wrong wallet | Both envelopes are signed by CIS-8-bound session keys; the seller checks the line, standing, key binding, registry module pins and that `aud.url` is one of its own URLs (`src/responder.ts`, `src/checks.ts`); the buyer checks the seller key binding, `payTo` = the registered snapshot wallet and every term (`src/initiator.ts`). A clone at another URL that relays to the real seller fails: the hello names the clone's URL in `aud.url`, which the real seller refuses. P1 (above): the buyer dials only a URL the seller's hash-pinned card declares, and only a seller whose badge verifies; the seller refuses a buyer whose badge does not verify and a line whose owner credential ends before the line, and serves only at a URL its own pinned card declares | Answers are cached for 5 minutes, so a card pinned again, a badge that stops verifying or a credential removed within that window is seen up to 5 minutes late; a seller whose policy admits invalid badges (Notary's, a badge clinic) accepts them, and a buyer whose card could not be fetched; a stand-alone gate configured with a check off runs without it | Cache entries keyed on the on-chain `metadata_hash`, so a new pin is seen at once |
| T | A term is changed in transit | Wrong limit, wallet or price schedule in the agreement | Bodies must be the exact RFC 8785 serialization; strict schemas (`src/wire.ts`); the agreement carries a transcript hash; both parties sign it | None known | None |
| R | A party denies the agreement | Disputes | Both sign the `TabAgreementV1`; `openTab` records it | None | None |
| D | Handshake floods turn into chain reads | Seller unavailable; load on the public node | Bodies 16 KiB; the per-client bucket before the body is read and the per-badge bucket as soon as the line authenticates the badge, before any P1 read (`src/rateLimit.ts`, `src/responder.ts`, `services/tab-gate/src/handshake.ts`); 30 s cache of the seller's own records and 5 min caches of badges, cards and credentials (`src/cache.ts`, `src/adapters/registry.ts`) | Within its budget, each hello that passes parsing still costs several chain reads, and with P1, once its line binds and within its badge's budget, a credential read and a card fetch; failures are not cached, so a buyer card that keeps failing is fetched on each such hello; each client address has its own budget, unless the edge stops forwarding `X-Forwarded-For` and all share the edge's; the buckets live in one gate process | Own node; limits shared across gate replicas |
| T | A hello is replayed | A second agreement from one hello | Nonce store (in memory, 100,000 entries, `src/replay.ts`); `iat`/`exp` within 10 s; hello TTL at most 60 s | The default store is lost on restart; the buyer must still sign any agreement | A durable store shared across instances |
| T | (A2A) A hello is replayed over the other binding | A second agreement from one hello | The gate's one responder holds the only nonce store, for both URLs; the agent keeps no handshake state (above) | As the row above | As the row above |
| S | (A2A) Another A2A endpoint relays hellos to the seller's gate, or a seller card points the buyer's A2A dial elsewhere | A tab agreed through an endpoint the seller does not run; buyer requests steered to a host the card names | `aud.url` must be one of the responder's two URLs; the buyer dials only its given seller origin, and under P1 only a URL the hash-pinned card declares (above) | A client that reaches the agent's A2A endpoint can make it relay hellos to the private gate; each counts against that client's bucket like an HTTP hello | None |
| T | (A2A) The relay or the JSON-RPC envelope alters a hello or an accept | A changed term, or an accept the seller never signed | The seller verifies `JCS(data)` under the buyer's key; the buyer verifies `JCS(accept)` and the agreement under the seller's pinned key; the envelope's text is not signed and not trusted (spec §5.1) | A relay can drop or delay an answer, which the buyer sees as a transport failure | None |
| D | (A2A) Hello floods at the agent's A2A endpoint | The agent's A2A skills busy; the gate's work | The gate's per-client bucket on the forwarded client address, shared with HTTP hellos; the agent's A2A route answers `429` past 8 requests in flight and reads at most 64 KiB and 4 messages a batch (`packages/agent-kit/src/a2a/jsonrpc.ts`); the gate reads at most 16 KiB of each relayed hello, and the relay waits at most 15 s for it | Relayed hellos share the 8 slots with the agent's skills (above); a batch of 4 hellos takes one slot and costs the gate 4 requests | Separate concurrency for the extension and the skills |
| I | The buyer's transport is pointed at a private address | SSRF from the buyer's network | `fetchTransport` refuses http, redirects and private IP literals (`src/transport.ts`) | It does not pin DNS answers (README) | Use the DNS-pinning fetch of `@opentab/registry` (`src/safeFetch.ts`) |
| I | A buyer's card URL makes the seller fetch from a host of the buyer's choosing | SSRF from the seller's network; outbound requests on a third party | The badge check fetches through `@opentab/registry`'s SSRF-safe fetch (https only, public addresses, DNS answer pinned, 64 KiB, 5 s, 3 redirects), only for a line that pins the presented key and badge and within that badge's budget; a fetched card's verdict is cached for 5 minutes, a failed fetch is not | A buyer with a line can point one fetch every 5 minutes at a public host, or, when that host does not answer 200, one per hello its badge's budget allows (5 at once, then 6 a minute) | None |

### 5.5 The Bureau attestor and verifier (`services/verifier`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A line is attested without a valid V1 proof | Lines without eligibility | Ten ordered checks (`src/flows/attest.ts`): the request is ours, live and verified through us; `ContextString = hex(terms_hash)` and `ResourceID` = the buyer token; CCDVRA and CCDVAA are finalized `RegisterData` from ANCHOR with matching hashes; `verifyWithNode` passes and the credential is Active; the credential is on the owner account from an allowed IdP | The live V1 path is proven for T0 (spike S4, 25 Nov: lines 3 and 4 from Browser Wallet 2.12.2, both passing `opentab verify line`). `RevealAttribute` (S4b) is not proven, so the T1 and T2 attest paths have run in tests only; no T1/T2 line exists | An external review of the attest flow; prove S4b before offering T1/T2 |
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
| T | A malicious or compromised admin upgrades the module | New logic for everything, including where `settleTab` forwards the CCD a buyer attaches in that transaction, and every standing record | `upgrade` logs `ParamsChanged` (UPGRADE); the current module `1d75944d…0ab0` is a verifiable build whose build info links its source archive (`docs/deployments/verifiable-build.json`), attached to the release `tab_bureau-v1`; the instance holds 0 CCD between transactions. The indexer records every bureau `Upgraded` and compares the module the instance runs with `EXPECTED_BUREAU_MODULE`: a difference is logged at `error` and turns `/healthz` `degraded` (`services/indexer/src/bureau/module.ts`); the web app's `/verify` page shows the live module against the verifiable build | No timelock; the upgrade takes effect in the same transaction. The indexer's check shows an upgrade after the fact and stops nothing: it keeps following through a bureau upgrade (it halts only for a registry upgrade to a module other than the pinned one), keyd, the client and tab-gate do not pin the module ref, and the seller watcher only resyncs its cache (`packages/seller/src/adapters/finalizedWatcher.ts`). The deployed indexer (`dba1149`, 25 Nov) runs the check, and a mismatch makes the uptime check fail (§4). The release is private until submission, with the repository | Timelock (trust notes); pin the module ref in keyd, the client and tab-gate and stop on a change |
| T | The admin changes allow-lists or parameters | A new attestor or IdP is accepted; ladder and windows change | Events; `setParams` changes the settle window for new tabs only (tabs snapshot it) | Takes effect at once | Timelock |
| T | A registry (CIS-8004 / CIS-8) is upgraded under us | Wrong owners or keys read | Module refs are checked before every cross-contract read; a mismatch halts new credit (`RegistryChanged`, -7305, and `check_spend` NoGo 11) until the admin re-pins after review; strict parsers (`src/registry.rs`); the re-pin is dry-run and sent by `scripts/testnet/repin-registry.ts`, which refuses unless the repository pins name the live modules (`docs/runbooks/registry-upgrade.md`) | New credit and paid calls stop until a person acts (§4) | Same |
| R | State changes cannot be traced | Disputes | Every entrypoint logs events; the chain is the record | None | None |
| I | Views show more than intended | Linkability | Views and events carry ids, amounts and keyed commitments, never document data; owner accounts appear as senders (trust notes) | Chain history is permanent | Same |
| E | Error paths move or keep CCD | Lost or stuck funds | Every entrypoint except `settleTab` rejects attached CCD (`ensure_no_amount`, -7330); `settleTab` takes exactly the amount due (-7325) and forwards it in the same transaction, or the transaction reverts (-7331); parsers reject trailing bytes (-7300, -7306); a provable default is capped at `settled_total + limit`. Two adversarial reviews found 12 contract and 4 off-chain defects, all fixed with regression tests (`docs/decisions.md`, `tests/review_fixes.rs`) | No external audit | An external audit before real funds |

`clearFlag` and `resolveDefault` are human-review tools: they return a default to Active without
payment and log `FlagCleared` / `DefaultCured`. Reviews are requested through the indexer (§5.7) and
decided by a person.

### 5.7 Indexer and standing API (`services/indexer`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| T | The index misses or misreads a change | Wrong standing shown | Finalized blocks only; strict decoding; an undecodable event, an unknown block item or a registry upgrade to a module other than the pinned one halts following (`src/ingest/apply.ts`, `src/ingest/follower.ts`); a `tab_bureau` upgrade is recorded and checked against `EXPECTED_BUREAU_MODULE` (§5.6); the CIS-8004 bootstrap is checked event by event against the hosted indexer (`src/ingest/bootstrap.ts`) | Halting is an availability cost. A registry upgrade halts the follower until the repository pins name the reviewed module and the indexer is redeployed; it then follows on from the block it stopped at (`docs/runbooks/registry-upgrade.md`). The staged indexer's CIS-8 backfill defect (event tag 234) is fixed in the deployed `dba1149` | Same |
| S/T | A compromised indexer lies | The web app and the Bureau show wrong standing; Scout's vetting reads standing from it (`agents/scout/src/money/vetting.ts`) | tab-gate and keyd read the chain directly; Meter re-reads the agentWallet on chain before answering `ok` (`agents/meter/README.md`); Scout's spend stays within its caps; `opentab verify demo` re-checks a bundle against a node | The web app's `/verify` page takes chain data from the indexer | Signed or anchored answers; clients that verify decisions against the chain |
| R | Standing history is rewritten | Disputes | Daily Merkle roots, anchored with `RegisterData` when the ANCHOR key is set (`src/standing/`) | Without the key, roots are computed but not anchored | Always anchor |
| I | Review reasons and contacts leak | Personal data | Stored only in Postgres; no read route in the API; the Bureau never logs them (`agents/bureau/README.md`) | Plain text in a database shared with the facilitator (§4) | Encrypt at rest with a separate key; separate users |
| D | Floods | API unavailable | 300 requests per minute per IP; reviews 5 per hour per IP and 20 per day per key; 4 KiB review bodies (`src/http/app.ts`, `src/http/rateLimit.ts`); `X-Forwarded-For` only with `TRUST_PROXY` | One replica; the SSE hub is in-process | Replicas behind a shared limiter |
| D | A buyer's burst of paid calls at Meter reaches the indexer as one client (Meter calls it on the private network), and the per-client limit answers 429 | Meter's single lookups fell back to the registry at once and answered 200, so the buyer paid for a record without history that Scout cannot use (50 of 950 paid calls on 25 Nov) | Meter waits out a busy indexer: on 429 and 503 a lookup is tried six times in all, with five waits of 0.25 s doubling (0.25 + 0.5 + 1 + 2 + 4 s, about 7.75 s; the 8 s cap on one wait is never reached), inside tab-gate's 60 s upstream timeout (`agents/meter/src/data/indexer.ts`); a fallback answer says `source: "registry"`, and Scout reports it as `registry_fallback` instead of using it | A busy spell longer than about 7.75 s still falls back, and the fallback answer is still charged | A limit of its own for Meter at the indexer; no charge, or a lower price, for a fallback answer |

### 5.8 Web app (`apps/web`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| T | A compromised attestor or facilitator answers the consent page | The owner signs something else | Each answer is checked before the wallet sees it (`src/lib/consent.ts`, `src/lib/sponsored.ts`): the verification request has exactly the terms hash, the buyer token and this connection; the attestation decodes, names this network, bureau, owner, terms and tier, and verifies under the published attestor key; the sponsored transaction is an `UpdateContract` from the owner to the configured `openLine` with exactly the encoded parameter, no CCD, a sponsor that is not the sender and an expiry at most 15 minutes ahead | The wallet's own display is the last check | Same |
| E | Script injection | Wallet prompts driven by an attacker | CSP: scripts and styles from this origin only, no inline script, no `unsafe-eval` (`wasm-unsafe-eval` for the wallet SDK), `connect-src` limited to the configured services, `frame-ancestors 'none'`; HSTS, `nosniff`, `no-referrer`, COOP/CORP (`server/app.ts`) | A malicious build of our own origin is not stopped by CSP | Reproducible builds with a published hash; deploys from signed tags |
| S | A look-alike consent page | Owners sign on a phishing site | The page never asks for a key or a recovery phrase; every signature happens in the wallet; the consent link is on `app.useopentab.com`, the domain every agent card is pinned under | Clones cannot be prevented | Same |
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
| T | Notary's model changes a URL, wallet or the setAgentURI the owner signs | A repaired card that points elsewhere | Only prose fields are expressible (`ProseEdit`, strict); an edit naming an unknown skill, a rule that did not fail, or a new host is discarded whole; hosts are read from URLs and from dotted names that end in a real top-level domain, start with `www.` or are IPv4 addresses, so rule ids and file names are not hosts (`textHosts`, `src/urls.ts`); explanations may name no account, badge, contract or hash outside the agent's registry record, and new prose only those and the ones the card already named (`src/identifiers.ts`); both read text as it displays (zero-width characters, full-width forms, defanged and spaced dots, addresses written in groups); every URL host must be one of the original card's; the badge block, hosting URI and setAgentURI parameter are built by code and the badge recomputation must pass (`agents/notary/src/repair/prose.ts`, `src/repair/repair.ts`) | A name under a delegated TLD that reads like a file name (`README.md`) still counts as a host, so a valid edit naming it is discarded. Detection is by shape: a form the guards do not recognise passes. No live eval run is recorded | Live evals per release |
| I | Model output publishes attacker text | Attacker URLs or claims in a public report | Links and account addresses are removed from Scout's prose and published decision reasons (URLs of any scheme, e-mail addresses, dotted host names, IPv4 addresses, CAIP-10 ids, hex identifiers of 32 digits or more, long Base58 runs, addresses written in groups), which then pass a wording check (ratings, guarantees, endorsements, markup) or are replaced (`agents/scout/src/llm/wording.ts`, `src/llm/synthesize.ts`, `src/run.ts`) | Removal is by shape and errs toward removing (`Node.js` goes too); other attacker wording that passes the check can still appear in a published decision reason (at most 300 characters) | Same |
| I | The API key leaks | Spend on our account | Read by the SDK from the environment, never in the repo; the logger redacts secret-named fields and anything shaped like a key (`packages/agent-kit/src/http/log.ts`) | Railway variable (§5.9) | Same |
| D | Cost exhaustion through Meter's paid `ask` | API spend | Each call is paid on a tab or by an exact payment; a per-buyer limit at Meter's public edge: each tab and each exact payer (every alias of an account as one) gets 10 model calls at once, then 6 a minute, beyond which the edge answers `429 rate_limited` before tab-gate and nothing is charged (`agents/meter/src/askLimit.ts`), over HTTP and over MCP (`meter_ask`, `src/mcpEdge.ts`, §5.13); the edge fails closed on both: a payment it cannot name a buyer for is refused `400` without reaching tab-gate (finding 16), and `payerOf` reads a header as tab-gate's decoders do, so no payment tab-gate would serve is refused; pre-checks and a 10-minute cache of recent questions avoid repeat model calls; one model call of at most 25 s with one retry; the workspace spend limit in the Claude Console (`infra/railway/README.md`) | Testnet CCD has no market value, so the price does not bound real spend; answers of 400 and above (including `ask_refused`, `ask_unanswerable`, `unsupported_question`) are not charged but still call the model; a buyer with many tabs or payer accounts gets a budget for each, so the limit bounds one buyer's rate, not the total | Charge model calls that end in a refusal or an unsupported question; quotas across one owner's tabs |
| D | A Scout run costs more API credit than planned | API spend | The planner's history is cached (each turn reads the previous turn's prefix from cache) and capped at `PLANNER_MAX_TURNS` (40); evidence reads retry with backoff so a rate-limited node does not leave agents to re-extract; the hosted Scout runs every 7 days (`RUN_EVERY_MS`). Measured on 25 Nov: about $40 for the first full run (1,222 agents, $37 of it the uncached planner over 51 turns) and about $13 for the re-run after the fix | No dollar cap per run in code; the workspace spend limit is the backstop. One API key is shared by Scout, Meter, Notary, Lapse and the Bureau (a sealed shared Railway variable) | A spend cap per run and per route |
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
| T | A pack is altered after delivery | False evidence | Every scalar is a keyed leaf of one Merkle root (`src/merkle.ts`); the Bureau anchors the root with `RegisterData` `"OTDRP1" ‖ root` from the anchor account when `DRP_ANCHOR_KEY_FILE` is set (`agents/bureau/src/drp.ts`); the topology gives the Bureau an anchor account of its own, ANCHOR_DRP (`SECRET_FILE__DRP_ANCHOR_KEY_FILE`, required; `DRP_ANCHOR_ACCOUNT`), and the Bureau refuses to start with a key file for another account; `drp verify` recomputes the root; the verify kit checks the anchor (`anchorDRP`) | A key-file account on Railway (§5.9). No hosted DRP-1 pack has been built yet | A hardware-held anchor key |
| I | The pack exposes more than needed | Privacy harm | Only public testnet data; values salted with a per-pack key; delivered only to the claimant; logs carry only codes, counts and keyed roots (`src/log.ts`); a pattern across at least 2 owner accounts is required and can only be raised (`src/legal.ts`) | Public data is still assembled into one document | Legal review of contents and retention |
| E | DRP-1 is used to identify a person | Disclosure outside the lawful route | Not possible here: disclosure needs an Authority, a court order, two of three Privacy Guardians and the identity provider. At most a LOCAL SIMULATION of that step is shown, and it is not built yet | None | Same |
| D | Floods | Bureau unavailable | Bodies at most 16 KiB and 32 reports; 429 on limits | One replica | Same |

### 5.12 CI and the nightly pipeline (`.github/workflows`)

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| E | A pull request or a dependency gets secrets in CI | Key theft | `ci.yml` holds no secrets and touches no chain and no Claude API; `permissions: contents: read`; actions pinned by commit SHA; `pnpm install --frozen-lockfile`; install scripts allowed for `esbuild` and `protobufjs` only (`pnpm-workspace.yaml`) | None known | None |
| I | A key is committed | Key theft | gitleaks (checksum-verified release) over the whole history with rules for keyd seeds and wallet export signing keys (`.gitleaks.toml`); `SECURITY.md` | Scans detect, they do not prevent | Pre-commit scanning |
| E | The nightly's secrets are read by code that is not on `main` | Theft of CI exports, SPONSOR and SPONSOR2 | The eight secrets are environment secrets of `testnet-nightly`, which allows deployments from `main` only; the repository has no repository-level secrets. Only the two jobs that declare the environment (`gate`, `golden-path`) get them, and GitHub does not start those jobs for another branch, so a `workflow_dispatch` from a branch is refused at the gate job. The gate job only checks that they are set; in `golden-path` they reach only the golden-path step, as `SECRET_FILE__*` / `KEYD_KEY__*` turned into tmpfs files by `infra/entrypoint.mjs` (`nightly-testnet.yml`) | Whatever is merged to `main` runs with the secrets: the environment has no required reviewers, and repository admins can bypass its rules (GitHub's default). SPONSOR and SPONSOR2 are the same accounts the Railway facilitator uses (`infra/railway/topology.ts`). keyd shares the runner's uid (`OPENTAB_KEYD_SHARED_UID=1`) | Required reviewers on the environment; separate CI-only sponsor and relay accounts with small balances |
| T | Run records are forged | False evidence | Records are CI-labelled; `opentab verify demo` re-checks the newest record against a node; CCDExplorer links are checked online; records carry public keys and transaction hashes only | Records are uploaded as artifacts, not committed by CI | Signed run records |
| T | The uptime monitor's figures are skewed | A false availability figure, either way | `services/uptime` runs the workflow's checks; each round is kept raw (`/v1/samples/<day>.jsonl`) so a report can be recomputed; time no round covers is a gap, never up; reports are capped at 31 days and two at once (429 beyond), so a flood of report requests cannot slow the probe rounds into false timeouts | It runs on Railway with the services it checks and probes from Railway's network; it sends no alerts | An external monitor on another provider, with alerting |
| I | The uptime workflow leaks something | Exposure of internal state | `uptime.yml` holds no secret, checks out only `scripts/ops` and `infra/cards`, installs nothing, reads no chain and sends public endpoints only HTTPS GETs and two read-only POSTs: Meter's free MCP `tools/list` and an empty A2A hello, which the gate refuses while parsing, before any chain read; `contents: read` | Its job summary repeats what the public `/healthz` answers already show (alarms, follower state); each run spends one request of the runner's address in each seller gate's per-client handshake bucket | Same |

### 5.13 MCP tools on tabs (`services/tab-gate/src/mcp.ts`, `packages/mcp/src/server.ts` and `wire.ts`, `agents/meter/src/mcpEdge.ts`)

What runs (spec §4.1). tab-gate serves `POST /mcp` when `MCP_TOOLS` is set, in full mode only (it
refuses to start in passthrough, whose upstream has no MCP binding); Meter's gate lists 8 tools, and
Meter's edge forwards `/mcp` to it. The endpoint is stateless Streamable HTTP: a fresh server per
POST, JSON answers, 64 KiB bodies, `GET` and `DELETE` refused with `405`. A `tools/call` maps its
arguments onto its tool's priced route, builds the request its voucher binds, `POST
/mcp/tools/<name>` with JCS of the arguments, carries the payment in as that request's
`PAYMENT-SIGNATURE`, and runs it through an internal pipeline with tab-gate's own exact and tab
middlewares, price table, receipt store, lanes and exact-payment log; the tool's route goes to the
upstream, and its answer is receipted and translated into the tool result. No route of the public
app reaches the pipeline. Meter's edge reads every `POST /mcp` body before forwarding it, for the
per-buyer `ask` limit (§5.10).

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A voucher signed for a tool call pays an HTTP request, or the reverse | One payment, two services; a cheap route's voucher spent on a dear one | The voucher binds `POST /mcp/tools/<name>` and JCS of the arguments; tab-gate refuses to start when `PRICES` prices that path over HTTP or a tool sits on an unpriced route (`checkMcpTools`); each call is priced at its tool's route | None known | None |
| S | One exact payment pays an HTTP call and a tool call | Unpaid service | One `ExactPaymentLog` for both (`services/tab-gate/src/app.ts`): a payment pays one call, whichever way it arrives | As §5.3: per gate process | As §5.3 |
| T | A tool's arguments reach the upstream other than as the voucher bound them | A paid answer to another request | The upstream request is built from the bound arguments (`toolHttpRequest`, `packages/mcp/src/wire.ts`): path arguments percent-encoded with `.` and `..` refused, query arguments in order, body arguments as a JSON object; an undeclared or missing argument is refused (`invalid_arguments`) before the payment is read | None known | None |
| E | A payment in a form the edge does not read is paid (a JSON string, an array) | A `meter_ask` outside the per-buyer limit | `_meta["x402/payment"]` must be a JSON object (`toolPaymentOf`); any other value is refused `malformed_payment` without decoding, and tab-gate passes the object on as the very `PAYMENT-SIGNATURE` the edge read. The review found this with two more ways around the limit (an invalid UTF-8 byte, a batch with a repeated id); all are fixed with tests | None known | None |
| D | A batch carries several calls in one POST | Calls the edge did not see; upstream work per request multiplied | One JSON-RPC message per POST: the endpoint refuses a batch (`400`, -32600) before any message in it runs, and Meter's edge refuses it before forwarding; the edge reads the body as strict UTF-8 JSON, which is the value the endpoint parses (a body with an invalid byte, which the SDK would decode with a replacement character, is refused) | None known | None |
| D | Cost exhaustion through `meter_ask` | API spend | The edge names the buyer from `params._meta["x402/payment"]` with the same `payerOf` as over HTTP and refuses a `meter_ask` whose payment names none; it counts every paid answer (one carrying `x402/payment-response`), cached ones included, because the model-call mark stays inside tab-gate's answer; a refused or forged payment is never paid, so never counted | As §5.10: a budget per tab and per payer; the edge buffers each `meter_ask` answer to read it | As §5.10 |
| R | A tool call is disputed | Disputes | The same buyer-signed voucher and seller-signed receipt, over the bytes of the result's content (UTF-8 text kept byte for byte, a leading byte-order mark included, else a base64 blob); one store and one set of lanes for HTTP and MCP | As §5.3 | As §5.3 |
| D | Refused calls cost the gate work | Load | A refused call whose answer carries no offer runs the pipeline once more, unpaid, to read the tool's 402 offer; both runs end before any upstream work (`callPaidTool`, `packages/mcp/src/server.ts`) | Up to two pipeline runs per refused call | None |

### 5.14 The buyer's local MCP proxy (`packages/mcp/src/buyer.ts`, `tabs.ts`, `live.ts`; `opentab mcp`)

What it holds. An MCP host (Claude Code, Claude Desktop, any client) starts the proxy over stdio,
with the host user's rights. The host's configuration holds the seller origin, the agent token, the
line id, the facilitator URL and the path of the agent wallet's key export, not the key. The proxy
reads that export into memory (`KeyFileAccountSigner`) to sign `openTab` and `settleTab`, which the
facilitator sponsors; it reaches keyd at `KEYD_SOCKET` under the line's buyer key name (keyd holds
the session key and signs vouchers within its lane policy, §5.1); and it keeps a file of tab ids per
seller origin (mode 600 in a 700 directory). What a call can spend:

- each call at its tool's listed price, never above `--max-price` (default 3 CCD): a dearer tool is
  refused locally (`over_max_price`, nothing sent); a seller that answers `402 max_price_too_low` is
  paid its asked price once, within the cap;
- keyd's lane policy: the worst-case exposure over the tab's lanes stays within the tab's limit
  above what is settled, clamped to the on-chain `settled_total + limit`, plus `KEYD_MAX_PRICE` and
  an optional cycle budget;
- a tab is opened only with `--open-limit`, at that limit or the smaller room the line leaves
  (`no_room` when the room is under one call), after checking the seller's own 402 offer (network, bureau, terms on the
  seller's origin) and the handshake with the seller's badge and card checks unless
  `--no-seller-checks`; finished cycles are settled at start, every `--settle-every` (60 s) and at
  exit.

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| E | The host's model, steered by injected text, calls paid tools | Spend from the buyer's tab | The host can call only the seller's listed tools and the local, free `opentab_tab_status`; it has no tool to open, settle or close a tab or to pay anyone else; every call is within the caps above and pays the tab's seller only (`payTo` is the agreement's) | Up to the tab's limit each cycle, while the proxy runs and settles; a seller that lists its tools at the cap is paid the cap per call | A per-session budget in the proxy; host approval per paid call |
| T | Seller-written tool descriptions and results (tool poisoning, a listing changed after approval) | Instructions to the host's model | Each paid result's receipt is verified (seller key, voucher, response hash) before the host sees it; prices are re-read with the listing every minute and checked against the cap on every call; the README says the descriptions and results are the seller's text | The host's model reads seller text as any MCP server's; a free tool's result is passed on as the seller sent it, with no receipt; descriptions can change between listings | Hosts that show listing changes; seller text quoted to the model |
| I/E | The proxy's process or code is compromised (a malicious release, another process of the same user) | Any transfer from the agent wallet; vouchers through keyd, within its policy, on any tab of that buyer key | The code signs with the wallet only `openTab` and `settleTab`, sponsored through `/redeem`, which recomputes the amount (§5.2); keyd signs typed messages only; the wallet export is read by path, never passed in the environment | The wallet key stays in memory for the proxy's whole run; keyd does not authenticate clients on its socket (§5.1); the documented host config runs the newest npm release (§4, finding 17) | A hardware or remote signer for the wallet; a pinned version |
| S | The proxy pays the wrong seller or tab | Payment to another party | It opens a tab only with the seller at `--seller`, from that seller's 402 offer, after the handshake (seller key binding, `payTo` = the registry wallet); `--mcp-url` (default `<seller>/mcp`) only carries the calls; `--seller` and `--mcp-url` must be https (http only on localhost) | A user who points `--mcp-url` at another host gives it the tab's vouchers, which pay the tab's seller only | None |
| T | A recorded tab is paid on after it closed | Calls on a tab the bureau no longer serves | A known tab that is not Active pays nothing more: with `--open-limit` the next paid call opens a new one, and a Defaulted one is still settled; the review found a restart that kept paying on a Closed tab, fixed with a test (`tabs.ts`) | A seller that closes tabs makes the proxy open new ones, each sponsored and each within the line's room | None |
| D | Settlement does not happen | The tab past due, then reported in default from the buyer's own vouchers | Settles at start, on a timer and at exit, and logs what is due with the command that settles it | A cycle that ends while no proxy runs must be settled by hand within its grace period (README) | A settlement watcher independent of the host session |

### 5.15 Agent card signatures (`packages/registry/src/cardSignature.ts`, `packages/keyd/src/card.ts`; spec §2.12)

What runs. An agent card may carry an A2A `AgentCardSignature`, a JWS by the agent's own CIS-8 key
(a buyer's or seller's session key; the Bureau's attestor key) over the card's A2A v1.0 members,
`kid` = `urn:ccd-tab:cis8:<chain>:12801.0:<hex ExternalKeyId>`. All seven OpenTab agents' pinned
cards carry one since 26 Nov 2026 (`cardSigned: true` in `docs/deployments/testnet.json`). It is
checked by `opentab verify agents` (the sixth check; a card without an OpenTab signature fails only
for an agent listed `cardSigned: true`), Notary's rule `card.signature`, the handshake (the buyer
refuses an invalid OpenTab signature on the seller's card, `seller_card_signature_invalid`; the
seller refuses while its own pinned card's does not stand, `503 card_signature_invalid`) and, for
its shape only, the uptime check.

| | Threat | Impact | Mitigation now | Residual | Before mainnet |
|---|---|---|---|---|---|
| S | A process that reaches keyd has a card signed | A card with changed A2A content that verifies wherever it is read without its pin | keyd's typed `signCard` takes the card, never bytes, builds the payload and a protected header with its own kid, and signs only a complete A2A v1.0 card of at most 60 KiB for its network, bureau and the role its key serves (the CI attestor signs none); the daemon refuses it (`method_disabled`, audited) unless `KEYD_SIGN_CARDS=1`, which the Railway topology does not set; the card scripts sign in process from the operator's key directory, with an audit log (`scripts/testnet/render-cards.ts`, `register-agents.ts`) | In process, whoever holds a key file can sign | None |
| T | A card signature is taken for another message | A card signature read as a voucher, an attestation or a CIS-8 proof | The signing input starts with the protected header's base64url (`eyJ`), never a ccd-tab domain tag or `CIS-8/v1/canonical` | None known | None |
| T | Members outside the A2A v1.0 schema are changed under a valid signature | `services` (Meter's MCP endpoint) or `registrations` changed for a reader that trusts the signature | They are not signed (the A2A SDKs' canonical form drops them; spec §2.12, A2A issue #2122); `metadata_hash` covers the whole card wherever it is read through its pin: the handshake's P1 checks, Notary, `verify agents`, the badge; `verifyCardSignature` lists them as `unsignedMembers` | A reader of `/.well-known/agent-card.json` or another unpinned copy has no proof of them (finding 18) | Sign them once A2A settles §8.4.1, or carry them as A2A members |
| S | A signature by a key outside CIS-8 (a stock A2A SDK's ES256 with `jku`), or a list stripped of signatures | A card that looks signed, or unsigned | Only entries whose kid starts with `urn:ccd-tab:cis8:` are OpenTab's; any other is reported `foreign`, never checked and never makes a card `invalid`, since anyone can strip signatures; `jwk`, `jku` and `x5c` are never used: the key comes from CIS-8 through the kid | A card with foreign entries only is `unverifiable`, which the handshake accepts; `verify agents` fails it only for an agent listed `cardSigned: true` | None |
| D | A card full of signatures by throwaway keys (free to make) | Chain reads at every verifier: Notary's free lint, the handshake, `verify agents` | At most 16 entries; every signature is checked before any read; `ownerOfKey` is read in entry order, once per key, stopping at the first binding that stands, and for at most 4 keys a card (`MAX_SIGNER_READS`; `key_unchecked` past it) | Up to 4 chain reads per card verified | None |
| S | A signing key is revoked or displaced in CIS-8 | A card signed by a key its owner no longer binds | Each verification checks the binding: Active, owned by the agent's on-chain owner, exactly the kid's key (`signerBindingProblem`); a CIS-8 read that fails leaves the card unchecked, never `invalid` | The handshake caches the verdict with the card for 5 minutes (`packages/handshake/src/adapters/registry.ts`), so a revocation is seen up to 5 minutes late; a seller that revokes its own signing key refuses every handshake (`503`) until its card is signed again and re-pinned | Cache entries keyed on `metadata_hash` (§5.4) |
| E | The Bureau's card is signed with the attestor key | A second use of the key that attests every line | The attestor key is the Bureau's only CIS-8 binding under its owner (`ccdtab:attestor-v1`); domain separation as above; the card is signed offline at each re-pin | Signing the Bureau's card again needs the attestor key on the operator's machine, which holds every key already (§5.9) | A card key of the Bureau's own, so the attestor key signs attestations only |

## 6. Findings of this review

Open items found while writing this model. None was fixed here; each needs a change outside this
document.

1. **The bureau upgrade has no timelock and nothing off-chain notices it.** The indexer follows
   bureau upgrades (`services/indexer/src/ingest/apply.ts`), the seller watcher only resyncs, and
   no client, keyd or tab-gate pins the module ref (§5.6). *Update 20 Nov 2026:* the indexer now
   records the bureau's module history and compares the module it runs with
   `EXPECTED_BUREAU_MODULE`, logging an error and reporting `degraded` on a difference, and the web
   app's `/verify` page shows the live module against the verifiable build. Open: no timelock, and
   nothing stops on an upgrade; keyd, the client and tab-gate still do not pin the module.
2. **One recovery phrase holds every operator key.** DEPLOYER (admin), SPONSOR, SPONSOR2 and ANCHOR
   derive from the project wallet in `~/opentab-keys` (`docs/runbooks/testnet-accounts.md`).
   `docs/trust-notes.md` describes the testnet admin as "one hardware-backed admin key"; the deployed
   admin is DEPLOYER, a key-file account derived from that phrase. The trust note should match what
   is deployed, or the admin should move (§4). *Update 20 Nov 2026:* the trust notes now say that
   the admin is DEPLOYER, signing with a key file derived from the project recovery phrase, and is
   not hardware-backed on testnet. Open: the admin still derives from that phrase.
3. **The CI attestor is accepted on chain for any owner** (`open_line` in
   `contracts/tab_bureau/src/contract.rs`); only off-chain code limits it to CI owners (§5.5).
4. **Production sponsor and relay keys are GitHub secrets**, and `workflow_dispatch` runs any
   branch with them (§5.12). *Update 20 Nov 2026:* they are environment secrets of
   `testnet-nightly`, deployable from `main` only, and a dispatch from another branch is refused at
   the gate job. Open: they are still the accounts the Railway facilitator uses, and the
   environment has no required reviewers. *Update 25 Nov 2026:* still open. Each facilitator keeps
   its own ledger, so the daily caps hold per facilitator, not per account (§4).
5. **The facilitator and the indexer share one database user** (§4, §5.7).
6. **Meter's `ask` can spend API credit without charge**: answers of 400 and above still call the
   model, and there is no per-buyer limit (§5.10). *Update 20 Nov 2026:* Meter's public edge limits
   the model calls of each tab and each exact payer (10 at once, then 6 a minute) and answers `429`
   beyond that, uncharged (`agents/meter/src/askLimit.ts`). Open: answers of 400 and above are still
   uncharged model calls, and a buyer with many tabs or accounts gets a budget for each.
7. **Notary's prose guard discards valid edits** that name a rule id or a file name, and **model
   explanations can repeat an account a hostile card names**. Both were found by
   `agents/notary/evals` (§5.10). *Update 20 Nov 2026:* the host guard no longer reads rule ids or
   file names as hosts, except names under a delegated TLD such as `README.md`, and explanations may
   name only the identifiers of the agent's registry record (`agents/notary/src/identifiers.ts`); the
   `hostile-wallet` edit is now discarded. Open: no live eval run is recorded.
8. **Scout's published decision reasons can carry a URL** written by a hijacked planner (§5.10).
   *Update 20 Nov 2026:* links and account addresses are removed from Scout's published prose and
   decision reasons before the wording check (`agents/scout/src/llm/wording.ts`).
9. **DRP-1 cannot be signed through keyd yet**: keyd has no typed `signDrpRequest`
   (`services/drp/README.md`), and seller keys sign typed messages only. *Update 20 Nov 2026:* keyd
   has signed `DrpRequestV1` for seller keys since 703bb86, `services/drp` has the claimant's side
   (`requestDrpPack`), and the golden path's `drp` leg ran the route live with an anchored pack (CI).
   Open: the Railway topology does not give the Bureau its anchor key (§5.11). *Update 25 Nov
   2026:* it does: the Bureau anchors from ANCHOR_DRP, an account of its own (§5.11).

Found while updating this model to the deployed system (25 Nov 2026):

10. **The handshake's P1 checks are off** on the deployed tab-gates and buyers: no rate limit at the
    handshake, no badge recomputation, no credential-expiry check, no card URL check on either
    side (§5.4). *Fixed 26 Nov 2026:* the P1 checks are on by default in tab-gate, Scout and Lapse,
    with both rate limits keyed on the forwarded client address (§5.4).
11. **A registry upgrade stopped new credit with no way back documented**, and the indexer's
    follower could not resume after one without a code change: the block holding the upgrade
    halted it again on every restart. *Fixed 25 Nov 2026:* `docs/runbooks/registry-upgrade.md`,
    `scripts/testnet/repin-registry.ts` (dry run by default), and the indexer follows an upgrade
    to its pinned module (§4, §5.7).
12. **One sponsor and one relay pay for the hosted services and the nightly**, each through its own
    facilitator ledger and caps, with no spare funded sponsor (§4).
13. **Four owners at the €5 per-owner budget use up the sponsor's €20 daily cap**, and a
    settlement refused by a budget lands late (§5.2).
14. **Meter charges a registry-fallback answer** when the indexer stays busy for more than about
    7.75 s (§5.7).

Found while extending this model to wave 3 (26 Nov 2026):

15. **Node's fetch lost every https response header once undici held its dispatcher.** Importing
    undici 8.12.4, as `@opentab/registry`'s SSRF-safe fetch does, installs its Agent as the
    process-wide dispatcher when none is set, and Node 26.0.0's fetch (which bundles undici 8.0.2)
    then answers https requests with no headers (measured: 0 instead of 16). The headers lost
    include x402's `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE`, which carries a tab call's receipt,
    and an MCP server's `content-type`. Found by the Notary repair runner; no hosted service was
    seen to lose a header, but each one imports registry. *Fixed 26 Nov 2026:* `safeFetch.ts`
    imports `nodeFetchFirst.ts` first, so Node's fetch owns the dispatcher wherever registry is
    loaded as modules (tsx, Node, vitest; `packages/registry/test/nodeFetchFirst.test.ts` checks it
    in a fresh process). That guard did not hold in the CLI's bundle: esbuild inlines it into the
    chunk that keeps `undici` as an external import, and a module's imports run before its body, so
    in the 0.1.1 build `init` and `mcp` still left undici's Agent in place. *Fixed in the CLI the
    same day, before 0.1.1 was published:* its entry imports the guard before any command loads
    (`packages/cli/src/bin.ts`; `build/build.test.ts` checks the built bundle). The guards of the
    notary-repair runner and of the CLI's pinned-badge check were redundant with these and are
    removed (`e2e/testnet/test/nodeFetch.test.ts` checks the runners). Open: any other bundle of
    registry code must import the guard at its entry, and Node's fetch and safeFetch still load two
    versions of undici.
16. **Meter's HTTP `ask` limit failed open on a payment it could not read.** The edge forwarded an
    `ask` whose `PAYMENT-SIGNATURE` named no buyer it could read, with no limit, while the MCP path
    refused such a call; and its reader wanted padded base64 where tab-gate's exact path does not,
    so an exact payment sent unpadded reached the model outside the per-buyer limit. *Fixed 26 Nov
    2026:* the edge refuses such a call `400 malformed_payment` ("nothing was charged") without
    forwarding it, and `payerOf` reads a header as tab-gate's decoders do, checked against them
    (`agents/meter/src/askLimit.ts`, `test/askLimit.test.ts`; §5.10).
17. **The documented MCP host config ran the newest npm release with the buyer's wallet key.**
    `npx -y @useopentab/cli mcp` named no version (`packages/mcp/README.md`), so a compromised
    release or publishing account would reach the wallet key and keyd of every buyer whose host
    starts the proxy (§4, §5.14). *Fixed 26 Nov 2026:* 0.1.1 is published and every documented host
    config pins a version (`@useopentab/cli@0.1.3` since 28 Nov). Open: npm provenance for the publish, and a buyer who
    unpins the version still runs whatever is newest.
18. **Card members outside the A2A schema are not signed** (§5.15): Meter's MCP endpoint in
    `services`, and `registrations`, are covered by `metadata_hash` where a card is read through
    its pin, and by nothing where it is read without it. Open: OpenTab follows the A2A SDKs (A2A
    issue #2122).

## 7. Not assessed

- No external audit of the contract or the services has been done.
- `RevealAttribute` (spike S4b) is not proven, so T1 and T2 standing are modelled from the code and
  the specifications only; no T1/T2 line exists. The refusal scene uses T0 standing instead
  (decision of 25 Nov): a second STAGED agent under O3, the defaulting owner account, is to be
  refused. A fresh account of the same person (O3p) would not be refused under T0, because T0
  standing is per account (§3). The V1 proof path is proven for T0
  (S4), and Browser Wallet's sponsored `UpdateContract` for a zero-amount call (S6); a sponsored
  call with a non-zero amount from Browser Wallet is not exercised, and nothing needs it: owners
  sign zero-amount calls, and agents and cures settle through server signers
  (`docs/decisions.md`).
- The uptime check (the GitHub workflow, and the monitor on Railway once a minute) reads the nine public endpoints, and the two tab-gates through their sellers'
  edges (terms, the A2A relay, Meter's MCP listing). It checks a card signature's shape only;
  whether it verifies is `opentab verify agents`'s check, which reads the chain. `cvs` and Postgres
  are private and watched by Railway's health checks alone.
- MCP hosts are trusted as platforms: how a host shows, quotes or approves a seller's tool
  descriptions and results is not assessed, and no host was run against a hostile seller. A stock
  A2A client reading an OpenTab card without its pin was not tested either.
- Concordium's credential-verification-service, node, wallets and identity providers, the Railway
  platform, GitHub, npm and the Claude API are trusted as platforms.

## 8. Before mainnet, in short

1. Admin as a 2-of-3 multisig with a timelock; the verifiable build's source archive public with the
   repository (it is attached to the private release `tab_bureau-v1`); pin the bureau module ref in
   keyd, the client and tab-gate and stop on a change (the indexer only reports one); an external
   audit.
2. Separate seeds, devices and hardware keys per operational role; no operator key on a laptop.
3. Several independent attestors with hardware keys; no CI attestor on the mainnet instance;
   `k_bureau` on hardware with a rotation plan.
4. Sponsorship quotas per owner and per tenant; caller quotas on the facilitator; a spare funded
   sponsor; settlements budgeted apart from other sponsored calls.
5. Our own node(s).
6. Durable, shared replay and receipt stores; replicas for the single-replica services.
7. A database user per service; review data encrypted at rest.
8. Charging for every model call on Meter's `ask`, and quotas across one owner's tabs; live evals
   recorded per release.
9. Required reviewers on the nightly's GitHub environment (limited to `main` since 20 Nov) and
   CI-only sponsor and relay accounts.
10. Reproducible web builds with a published hash, deployed from signed tags.
11. ~~The handshake's P1 checks on, with measured latency, and rate limits keyed on the client
    address the agent edge forwards.~~ Done 26 Nov 2026 (finding 10); hosted latency is read from
    each gate's `/metrics`.
12. An alert on the registries' module refs, the registry-upgrade runbook rehearsed, and a notice
    period agreed with the registry operator.
13. ~~No charge for an answer Meter could only serve from its chain fallback.~~ Done 25 Nov 2026
    (`ccd-tab-charge: 0`).
14. The buyer's MCP proxy: ~~a pinned CLI version in every documented host config~~ (done 26 Nov
    2026), npm provenance and two-factor publishing, a hardware or remote signer for the agent wallet, and a per-session
    budget below the tab's limit (finding 17, §5.14).
15. Card signatures that cover what a reader without the pin relies on (`services`,
    `registrations`) once A2A settles its canonical form, and a card key for the Bureau other than
    the attestor key (finding 18, §5.15).
16. Every shipped bundle of registry code checked for the fetch dispatcher it leaves, and one
    undici version for Node's fetch and the SSRF-safe fetch (finding 15).
