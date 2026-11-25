# Data protection impact assessment (DRAFT)

**Status: draft, 25 Nov 2026. Not reviewed by counsel.** Every lawful basis, retention period and
conclusion below is a proposal to confirm with counsel before OpenTab processes data of anyone
outside the team, and before any mainnet use. Nothing here is a statement that OpenTab complies
with any law.

It covers OpenTab as deployed on Concordium **testnet** on 25 Nov 2026 (the services in
[`infra/railway/README.md`](../infra/railway/README.md), the agents, the `tab_bureau` contract) and
notes what would change for mainnet. Its structure follows Article 35(7) GDPR: what is processed and
why, whether it is necessary and proportionate, the risks to the people concerned, and the measures
against them. The threat model ([`docs/threat-model.md`](threat-model.md)) covers the same system
from the security side; this document points to it rather than repeating it.

## 1. Who and why

**Controller.** The operator of OpenTab. No company is registered yet; registration is planned for
December 2026 ([`docs/path-to-production.md`](path-to-production.md)). Until then the team members
who run the services act for it. *To confirm: the controller entity, its establishment, and any
national law that applies besides the GDPR.*

**Framework.** The GDPR is assumed, because the service is offered to people in the EU (Concordium's
identity providers issue identities to EU residents) and owners may be natural persons. *To
confirm.*

**People concerned.**

- **Owners**: the person or company behind a buyer agent, who opens a credit line with a
  zero-knowledge proof from their Concordium identity. An owner can be a natural person (an
  individual identity) or a company (a company identity from Global FinReg, IdP 4 on testnet).
- **Seller owners**: the people or companies that run seller agents and their tab-gates.
- **Operators of other agents** in the CIS-8004 Agent Registry, whom Scout's report and Notary's
  lint describe from public data and their public Agent Cards.
- **People who ask for a review** of a standing record, and anyone named in a review request.
- **Visitors** of the web app and callers of the public APIs (IP addresses at the edge).

**Purposes.**

1. Let an owner approve a credit line once, with an eligibility proof bound to the line's terms.
2. Let agents pay per call on that line, and settle each cycle on chain.
3. Keep payment standing (flags, defaults, ladder steps) so that sellers can refuse an owner who
   did not pay; let owners cure a default or ask for a human review.
4. On a seller's request, assemble the public evidence of a pattern of defaults across accounts
   (DRP-1) for the lawful disclosure route, which needs an Authority and a court order.
5. Publish a readiness report on the Agent Registry (aggregates per owner), and give each owner
   the detail about their own agents privately.
6. Keep the system secure and accountable: audit records, logs, rate limits.

**Why a DPIA.** Processing that evaluates payment behaviour and can lead to refusals by others,
identity attributes (for T1/T2: document and business numbers), data written to a public ledger
that cannot be erased, and new technology (zero-knowledge proofs, autonomous agents, LLM steps)
together make a DPIA prudent, whether or not one is strictly required. *To confirm whether it is
required.*

## 2. What is processed

"Personal data" below includes pseudonymous data. An account address, an HMAC standing key and a
line id are not names, but they relate to a person who can be identified with other information.

| # | Data | Whose | Where it lives | Who can read it | Kept |
|---|---|---|---|---|---|
| D1 | **V1 proof** (verifiable presentation) bound to `hex(terms_hash)`. At T0 it proves, without revealing them, adult age, a document valid through the line's `valid_until` and residence in an allowed set (individuals), or the registration country (companies) (`services/verifier/src/policy.ts`) | Owner | In memory of the verifier and Concordium's credential-verification-service (`cvs`) during the attest call; its SHA-256 in the audit record (D4); the verification request (owner account, terms hash, tier, credential type, the requested statements) in the verifier's SQLite on its volume | The operator | Request rows and audit rows are deleted after 90 days (`AUDIT_RETENTION_DAYS`, `src/store.ts` `purgeBefore`) |
| D2 | **Revealed attributes**, T1/T2 only: document number and issuer (T1), business number and registration authority (T2) | Owner | Only inside the attest call: normalised, turned into D3, then discarded; never stored, logged or returned (`services/verifier/src/subjectKey.ts`). T1/T2 are not used on testnet: `RevealAttribute` (spike S4b) is not proven and no T1/T2 line exists | Nobody after the call | Duration of the call |
| D3 | **Keyed HMAC standing key** `subject_key = HMAC-SHA256(k_bureau, tier ‖ normalised values)` (T1/T2); T0 standing is keyed by the owner account | Owner | On chain in the line and standing records, permanently; in the indexer's copy; in the audit record | Everyone (on chain). Only a holder of `k_bureau` can test a candidate document number against it | Permanent on chain |
| D4 | **Attestation audit record**: outcome or refusal code, owner account, terms hash, tier, credential type, statements hash, credential id, presentation hash, subject key, attestation hash, attestor key, anchor transactions. No revealed values (`services/verifier/src/audit.ts`) | Owner | The verifier's SQLite on its Railway volume, sealed with AES-256-GCM under a key held apart from the database | The operator, with the audit key | 90 days |
| D5 | **On-chain public data**: owner accounts as senders of `openLine` and other calls; agent tokens and wallets; line terms and limits; tabs, settlements and amounts; defaults, flags, cures and ladder steps; CCDVRA/CCDVAA anchors; anchored hashes of reports, standing roots and DRP-1 roots | Owners, sellers | The Concordium chain, and the indexer's copy (Postgres) | Everyone | Permanent. Flags stop counting after their TTL (24 h on the testnet instance), but the records stay |
| D6 | **Standing review requests**: standing key, free-text reason, optional contact | Requester, and anyone the reason names | The indexer's Postgres (schema `indexer`, table `reviews`), in plain text; no read route in the API; the Bureau never logs them | The operator | No deletion yet |
| D7 | **Facilitator ledger**: each sponsored transaction, its sender and fee (NRG, microCCD, microEUR), the owner's daily sponsorship total, the paid calls it settled | Owners, sellers | The facilitator's Postgres (schema `facilitator`) | The operator | No deletion yet |
| D8 | **Seller receipt stores**: buyer-signed vouchers and seller-signed receipts (tab, lane, amounts, hashes of the exact response bytes), exact-payment states | Buyers' owners | Each tab-gate's SQLite file on its volume | The seller's operator (for Meter and Notary: us) | No deletion yet |
| D9 | **keyd audit logs**: per signature the method, key id and the hash of the signed message; never keys or messages (`packages/keyd/src/audit/log.ts`) | Owners (through their agents' keys) | A hash-chained file per keyd, on the service's volume | The operator | No deletion yet |
| D10 | **Report files per owner**: Scout's `private/<owner>.json` and `.md`, the per-agent detail for one owner (badge validity, wallet, keys, recent changes, card facts, Notary lint) | Operators of the agents in scope | Scout's volume, in a `0700` directory with `0600` files; never served or published (`agents/scout/README.md`) | The operator; meant to be shared with that owner only | No deletion yet; no delivery process yet |
| D11 | **Public Agent Cards and registry records** that Scout and Notary fetch; cards can carry names, e-mail addresses and URLs of their operators | Operators of other agents | Fetched per run; excerpts quoted to the model (D12); facts in D10; aggregates in the public report | Public at the source | Per run, and in D10 |
| D12 | **Text sent to the Claude API**: quoted card excerpts (Scout, Notary), buyers' questions to Meter's `ask`, standing explanations and review memos (the Bureau, only with `LLM_DRAFTS=on`), Lapse's STAGED plan | As D11; Meter's buyers; owners | Anthropic, as a processor; Meter keeps recent questions in an in-memory cache for up to 10 minutes | Anthropic, under its API terms | *To confirm: Anthropic's retention under the account's terms; no zero-retention arrangement is in place* |
| D13 | **DRP-1 pack**: public chain data about the defaults of a pattern of at least two owner accounts, each value a salted Merkle leaf (`services/drp`) | Defaulting owners | Built on request and returned to the claimant seller only; the Bureau keeps only the request nonce (SQLite on its volume); the root is anchored on chain | The claimant seller | Nonce: until it expires; the pack is not kept by the Bureau |
| D14 | **Logs and rate limits**: JSON log lines without secrets; the web server logs only the first path segment (`apps/web/server/log.ts`); per-IP rate-limit buckets in memory | Visitors, API callers | Railway's log store; process memory | The operator, Railway | *To confirm: Railway's log retention for the plan in use* |
| D15 | **Consent proposals**: session key and proposed terms in the URL fragment of the consent link | Owner | The owner's browser only; a fragment is never sent to the server | The owner | — |

What OpenTab never receives: names, dates of birth, addresses or document images. Concordium's
identity providers hold those; the zero-knowledge proof shows statements about them without
revealing them. Identity disclosure needs an Authority, a court order, two of three Privacy
Guardians and the identity provider. OpenTab cannot do it, and at most shows a LOCAL SIMULATION of
that step.

## 3. Lawful bases (to confirm with counsel)

| Purpose | Data | Proposed basis | Open points |
|---|---|---|---|
| 1. Opening a credit line | D1, D2, D3, D4, D5, D15 | Contract (Art. 6(1)(b)): the owner asks for the line and signs its terms | Whether a document number (T1) is a national identification number under Art. 87 and national law; whether a company owner's data is personal data at all |
| 2. Paying and settling | D5, D7, D8, D9 | Contract with the owner (lines) and the seller (tabs) | Whether the facilitator and the sellers act as separate controllers |
| 3. Payment standing, refusals by sellers, cures, reviews | D3, D5, D6 | Legitimate interests (Art. 6(1)(f)) of sellers in not extending credit to owners who did not pay, and of the system in deterring fraud; for review requests, the requester's request | Whether a seller's automatic refusal on a flag is an automated decision under Art. 22 (compare CJEU C-634/21, *SCHUFA*, on scores a third party relies on), and whether the human review (`clearFlag`, `resolveDefault`) is enough; whether national rules on credit reference data apply |
| 4. DRP-1 packs | D13 | Legitimate interests: establishing or defending legal claims of the claimant seller | Whether assembling public data into one pack needs more than the public origin of the data; the notice to the people in it (Art. 14) |
| 5. Readiness report and per-owner detail | D10, D11 | Legitimate interests: information about public agents for counterparties | Art. 14 notice to agent operators; whether per-owner detail needs that owner's agreement before it is sent |
| 6. Security and accountability | D4, D9, D14 | Legitimate interests; Art. 5(2) accountability | Retention periods |
| Model steps | D12 | Processing by a processor (Art. 28) for purposes 3, 5 and Meter's `ask` | A data processing agreement with Anthropic; transfers outside the EU (Art. 44 onwards) |
| Hosting | All off-chain data | Processor (Art. 28): Railway, region `sfo` (United States) | A data processing agreement; transfers outside the EU |

## 4. Necessity and proportionality

- **Minimisation by design.** T0 proves statements without revealing attributes. T1/T2 reveal two
  values each, which exist only during the attest call and leave only an HMAC. Nothing directly
  identifying is written on chain. Audit records hold hashes and ids, not presentations.
- **Purpose limits in code.** The verifier attests one line per proof (`ContextString` =
  `hex(terms_hash)`); DRP-1 packs need a signed, single-use request from a seller with a proven
  default and a pattern across at least two owner accounts (`services/drp/src/legal.ts`); review
  data has no read route in the API.
- **Accuracy.** A default is proven only from the buyer's own signed vouchers, and only after the
  settle window; a cure returns the line to Active and logs `DefaultCured`; a person can clear a
  wrong flag after a review.
- **Storage limits.** Only the verifier's records have a retention purge today (90 days). §5 lists
  the gaps.
- **Transparency.** The trust notes ([`docs/trust-notes.md`](trust-notes.md)) and the README state
  what is public and permanent. *Open: a privacy notice on the consent page, and Art. 14 notices for
  people whose data comes from public sources (D10, D11, D13).*

## 5. Retention

| Data | Now | Proposed (to confirm) |
|---|---|---|
| D1 verification requests, D4 audit records | 90 days, purged by the verifier | The dispute window of a line plus a margin, set by counsel |
| D2 revealed values | The attest call | Unchanged |
| D3, D5 on-chain records | Permanent; flags expire after their TTL | Cannot be erased. Rotating or destroying `k_bureau` unlinks every T1/T2 standing key from future proofs, which is the only erasure-like measure for D3, and it also ends that standing |
| D6 review requests | Kept | Contact deleted once the review is decided; the request after a fixed period |
| D7 facilitator ledger | Kept | The accounting period required by law |
| D8 receipt stores | Kept | Until the tab is closed and the report window has passed, then aggregates only |
| D9 keyd audit logs | Kept | As D4 |
| D10 per-owner report files | Kept, every run | The latest run only, deleted after a fixed period; sent to each owner on request |
| D12 model inputs | Anthropic's terms; Meter's cache 10 minutes | A zero-retention arrangement where available |
| D13 DRP-1 nonces | Until expiry | Unchanged; the claimant keeps the pack under its own obligations |
| D14 logs | Railway's retention | A fixed period, IP addresses not logged beyond the rate limiter |

## 6. Rights of the people concerned

- **Access and rectification**: owners can read their lines, tabs and standing through the
  standing API and the web app; the operator can answer for D1, D4, D6 to D10. *Open: a contact
  point and a process.*
- **Erasure**: on-chain records cannot be erased (D3, D5). Off-chain data can, once retention
  periods exist (§5). *Open: how Art. 17 applies to the chain records; the trust notes disclose
  the limit before an owner signs.*
- **Objection and Art. 22**: an owner can cure a default by paying, or ask for a human review; a
  person decides reviews. *Open: whether this meets Art. 22(3).*
- **Information**: *open*, see §4.

## 7. Risks and measures

Likelihood and severity are first estimates for the mainnet design, not measured.

| # | Risk to people | Likelihood | Severity | Measures in place | Residual | Further measures |
|---|---|---|---|---|---|---|
| R1 | Someone holding `k_bureau` tests candidate document numbers against on-chain T1/T2 standing keys and links a line to a person | Low (key held by the operator only) | High | HMAC with a 32-byte key read from a file, never logged; T1/T2 not used on testnet | Document numbers have little entropy; the key is a Railway variable; a leak re-identifies every T1/T2 line | Key on hardware; a rotation plan; access review |
| R2 | On-chain records (accounts, defaults) are permanent and public | Certain | Medium | No directly identifying data on chain; flags stop counting after their TTL; limits disclosed before signing | Account histories can be linked by others, forever | Counsel on Art. 17 for ledger data; keep identifying data off chain |
| R3 | A wrong default flag leads sellers to refuse an owner | Low | Medium | Defaults proven from the buyer's own signed vouchers only; cure by payment; human review; flags expire | Refusals happen automatically until the flag clears | Notify owners of a report; a time limit for reviews |
| R4 | DRP-1 assembles public data about a person into one document | Low | Medium | Claimant-only, signed single-use requests; a pattern across at least two owner accounts; salted leaves; no identity disclosure without an Authority and a court order | The pack exists with the claimant | Counsel review of contents and retention; per-claimant quotas |
| R5 | Audit records leak | Low | Medium | AES-256-GCM, key apart from the database; 90-day purge; no revealed values | Key and database are in the same Railway project | Key on a KMS; separate access |
| R6 | Per-owner report files about other agents' operators are kept without limit or notice | Medium | Low | Never served or published; `0600` files on one volume | No retention, no notice, no delivery process | §5 retention; Art. 14 notice; delivery only to the verified owner |
| R7 | Personal data in Agent Cards or questions reaches the model provider | Medium | Low | Only public cards and buyers' own questions; quoted as untrusted data; links and addresses removed from published output | Card text with names or e-mail addresses is sent to Anthropic | DPA; strip e-mail addresses and names before extraction where not needed |
| R8 | Review contacts are read by someone with database access | Low | Medium | No API read route; never logged | Plain text in a database shared with the facilitator, under one user | Encrypt at rest with a separate key; a database user per service |
| R9 | Data hosted or processed outside the EU | Certain | Low to medium | — | Railway region `sfo`; the Claude API | Transfer mechanism per processor; an EU region where available |
| R10 | Testers put real personal data into testnet identities | Low | Low | Testnet identities from IdP 0 are typed in, without documents; the docs say testnet identities are test-grade | Whatever a tester types is proven, not revealed, at T0 | A note on the consent page for testnet |

## 8. Questions for counsel

1. The controller entity and the applicable law besides the GDPR; whether this DPIA is required.
2. The lawful bases in §3, in particular for standing (purpose 3) and DRP-1 (purpose 4).
3. Whether a seller's refusal on a flag is an Art. 22 decision, and what review is needed.
4. Whether national rules on credit reference data or on national identification numbers apply
   to T1 (document numbers) and T2 (business numbers).
5. How Art. 17 and Art. 16 apply to the on-chain records, and whether destroying `k_bureau` counts
   as erasure for D3.
6. Retention periods for D1, D4, D6 to D10 and D14.
7. Art. 13 and 14 notices: what the consent page and the report must say.
8. Data processing agreements and transfers for Railway and Anthropic.
9. The reveal tiers (T1/T2) and consumer lines before any mainnet launch (the roadmap keeps
   consumer lines for after counsel confirms).

## 9. Sign-off

| Role | Name | Date | Decision |
|---|---|---|---|
| Owner of the processing | | | |
| Counsel | | | |
| Data protection officer, if one is appointed | | | |
