# @opentab/web

The OpenTab web app (Vite 8 + React 19) and the small Hono server that serves it.

| Route | What it does |
|---|---|
| `/` | What OpenTab is, how the loop works, where to check it, and what it does not promise (STAGED and LOCAL SIMULATION labels). The hero is a stage (`src/landing/`): a tab that prints as you scroll, one paid call per step while the chain-transaction counter holds at 0, then tears off and takes the SETTLED stamp. Its figures are Scout's latest live run (`GET <SCOUT_URL>/v1/live-run/latest`), labelled with the run's date, or example figures labelled as an example. The 3D strip (`scene.ts`, three.js, a procedural strip and canvas textures, nothing loaded as a blob) loads in its own chunk where WebGL works; elsewhere the same tab is drawn in HTML, and with reduced motion it is shown whole and stamped. |
| `/brand` | The brand ([`docs/brand.md`](../../docs/brand.md)): the marks, the palette with its contrast, the three typefaces, the stamp, the motion rules, and the asset files under `/brand/`. |
| `/line/:agent` | Line terms and consent, a preview of a Human Consent Request. Shows the plain-language `LineTermsV1` and the hash of its exact bytes (computed in the browser with `@opentab/codec`) before either prompt. Prompt 1: a V1 eligibility proof in Concordium Browser Wallet, bound to `contextString = hex(terms_hash)` and `resourceId` = the buyer token, attested by the Bureau. Prompt 2: `tab_bureau.openLine` as a sponsored transaction built by the facilitator and signed in the wallet. It offers only the proofs the attestor's `GET /config` lists in `tiers` (T0 only on the hosted deployment), and shows text from the URL only once it is a valid token id. The buyer session key may be either form of spec §1.2, an ed25519 key under `ccdtab:session-v1` or an EVM key (compressed secp256k1) under `eip155:<chain id>`; the page says which, shows an EVM key's EIP-55 address, and looks the key up in CIS-8 by its whole key id (namespace, key type, key). |
| `/close/:lineId` | "Freeze this agent": the line's owner closes one line. Reads the line and its open tabs from the indexer (status, limits, what each tab settled and the most it may still owe) and says what closing does before any prompt: spending stops at once, sellers refuse new calls within a block, open tabs still settle what was used, and spending again needs a new line with a new consent. The connected account must be the line's owner; `tab_bureau.closeLine` is a sponsored transaction built by the facilitator (`POST /sponsor/build`), checked against the request and signed in the wallet, then followed until the indexer records `LineClosed`. A line that is not Active shows its status and no button. keyd's spend alerts and `opentab watch` link here. |
| `/init` | The onboarding companion for `opentab init`: decodes an unsigned `InitRequestV1` from the URL fragment, shows exactly what each step signs, titled by the call it sends (the link's label is shown only as the link's words), and sends the steps through the wallet in order. Sending the unsponsored owner calls from a real Browser Wallet has not been tried yet; `/build` says so. `opentab init` without `--owner-key` prints one such link per owner call (`packages/cli/src/commands/initLink.ts`); the page then tells the person to run `init` again with the step and the transaction hash. |
| `/build` | Build with OpenTab: what another team needs, a buyer's path (`opentab init`, the consent page and starter limits, keyd, the buyer SDK example `packages/client/examples/buyer.ts` shown as it is) and a seller's (`init --role seller`, tab-gate in full or passthrough mode, its variables), and the checks. Commands come from `src/guides/commands.ts`; `packages/cli/test/webCommands.test.ts` parses each with the CLI's options and against what npm has, and labels mark what is not on npm yet or runs from a checkout. |
| `/guides/agent-wallet` | The agentWallet guide: why the agentWallet must not be the owner, the 162-byte `setAgentWallet` message and the parameter field by field, the nonce, the hosted MCP cross-check, spike S1's transaction rebuilt and its signature verified in the browser with the codec, `opentab init`, the by-hand web-sdk code (`src/guides/agentWalletByHand.ts`, shown as it is and tested against the codec), the checks, and a dated count of Active testnet agents with a separate agentWallet (`src/guides/walletCount.ts`, from `scripts/testnet/count-agent-wallets.ts`, read-only). |
| `/dashboard` | Measured figures from the indexer, ours vs external, each saying what it counts ([below](#dashboard-dashboard)): paid calls per settlement, the facilitator's paid calls per transaction it put on chain (not per settlement), the three-line € ledger, the usage split with CI's part, and Notary's badge repairs paid and completed. A null (or a figure an older indexer does not publish) is shown as "not measured yet". The split table has an "Of which STAGED" column for the staged defaulter's part of ours ("included, not reported" until the indexer reports it). |
| `/agents` | OpenTab's agents (below): for each one, its token and badge, owner and agentWallet with CCDExplorer links, the hosted check-badge's verdict, the card signature with its signer's namespace, key and CIS-8 binding, the card's A2A endpoint, its MCP endpoint (from the card's `services`) and its handshake bindings, links to the card and the hosted check-badge, and the six checks of `opentab verify agents`. |
| `/standing`, `/standing/:key` | Payment standing of an owner account (T0) or a subject key (T1/T2), its facts and explanation, and a human review request. The form says how a review proceeds (a person decides; a change is an admin `clearFlag` or `resolveDefault` whose only trace on chain is the decision's SHA-256), that a flag ends by itself 24 hours (`flagTtlMs`) after the last default report against it, or sooner once the defaulted tabs are settled, and what the optional contact is used for and how it is kept (no web or API route returns it). |
| `/statement/:lineId` | One credit line's statement: its terms and status; each tab with its seller, limit, cycle length and status; each settlement with its cycle, amount, on time or late, and transaction, with the tab's defaults, cures and review resolutions between them; totals checked against the bureau's own settled totals (`src/lib/statement.ts`), with on-time settlements the seller did not acknowledge counted apart, as the standing record counts them; a CSV of the settlements, made in the browser (`line,tab,seller,cycle,amount_ccd,on_time,tx_hash,block_time,acked,calls`, RFC 4180 with CRLF); and per tab the verify kit command that checks it on chain. Read from the indexer (`/v1/bureau/lines/:lineId`, `/v1/bureau/tabs/:tabId`). |
| `/sellers` | Every seller registered with `tab_bureau` (`registerSeller`), with the policy the bureau holds for it (`sellerOf`: the largest tab, the buyers it admits, its billing-cycle bounds and its daily budget of new tabs), its agent in the CIS-8004 registry (status, card, badge), and its catalog: a link to the ccd-tab/v1 terms document its card names, each route with the most a call costs, and whether those prices hash to the policy's price schedule hash ("no catalog published" when it has none the server can find, never a dead link). Read from the indexer's `SellerRegistered` events and `/v1/bureau/sellers/:token`, `/v1/agents/:token`, and from `/catalogs.json` (below). |
| `/verify`, `/verify/:id` | "Verify this demo": the module `tab_bureau` runs against the verifiable build, with its upgrade history; every transaction of the evidence bundle with its CCDExplorer link and the indexer's decoded events; what only a node reports (an expected rejection, a ladder step, a DRP-1 anchor) checked against a node with the CLI verify kit's rules; each line the record lists re-derived on the node with the CLI's `verifyLine` (its attestation's signature and attestor, its anchors); and, when the record carries receipt logs (the CI golden-path records and the hosted records from 28 Nov 2026 on; not the repair or contract-operation records, nor the hosted records of 25 and 26 Nov 2026), every voucher and receipt re-verified in the browser, up to 2,000 signed messages a record, a chunk at a time; a summary of the transaction rows and one verdict for the whole record; what is left to `opentab verify demo` is named per record; and OpenTab's agents with the six checks of `opentab verify agents` (below). `/verify` shows the published bundle (the newest hosted record, else the newest default-path run record), `/verify/:id` one run record by id; a bundle file can also be loaded from disk. |

The page never asks for, sees or stores a key or a recovery phrase. Every signature happens in the
wallet, after the person approves it there.

## How the consent page checks each answer

Each service answer is checked against the terms before the next step, so a faulty or compromised
service stops the flow instead of reaching the wallet:

1. The attestor's verification request must carry exactly one `ContextString` equal to the terms
   hash, one `ResourceID` equal to the buyer token's CAIP-19 id, this page's `ConnectionID`, and
   request only `BlockHash`. It is forwarded to the wallet unchanged.
2. The attestation must decode as `ConsentAttestationV1` and name this network, bureau, owner, terms
   hash, both anchors and the chosen tier; be signed by the attestor key (or the flagged CI key) that
   the attestor publishes at `GET /config`; verify with ed25519; and not be expired.
3. `OpenLineParams` are encoded with the codec. The facilitator's sponsored transaction must be an
   `UpdateContract` from the owner to `tab_bureau.openLine` on the configured instance, carrying
   exactly those parameter bytes, no CCD, a sponsor that is not the sender, only the sponsor's
   signature, and an expiry at most 15 minutes ahead.

The `/init` page applies the same sponsored-transaction check to `registerSeller`, and refuses any
step outside its allow-list (see below).

## Hand-over formats

Both are base64url (no padding) of UTF-8 JSON in the URL fragment, `#p=<payload>`, so loading the
page does not send them to this site's server. They do not stay in the browser: the consent page
sends the terms to the Bureau attestor for the proof and to the facilitator, which builds the
sponsored `openLine` (`POST /sponsor/build`, as `/init` does for `registerSeller`), and every step's
transaction carries its parameter on chain. Unknown fields are refused.

`LineProposalV1` (for `/line/:agent#p=`), amounts in microCCD, times in milliseconds:

```json
{ "v": 1, "sessionKey": "<ed25519 public key, 64 hex>", "lineLimit": "100000000", "perSellerMax": "25000000",
  "maxCycleMs": "86400000", "validUntil": "1797600000000", "credentialType": "individual", "tier": 0 }
```

`credentialType` and `tier` are optional. For an EVM session key (spec §1.2) `sessionKey` is the
33-byte compressed secp256k1 key (66 hex, starting `02` or `03`, a point of the curve) and
`sessionKeyNamespace` names its CIS-8 namespace, `eip155:<chain id>` (1 to 32 digits, no leading
zero), e.g. `"sessionKeyNamespace": "eip155:84532"`. An ed25519 key leaves `sessionKeyNamespace` out
(or gives `ccdtab:session-v1`); any other pairing of length and namespace is refused with the
reason. The page adds the owner (the agent's owner from the indexer, which must be the connected
wallet account), a random nonce and an expiry 30 minutes ahead. Without a proposal the page offers
a form and lists the owner's active session keys of both forms: ed25519 keys under
`ccdtab:session-v1`, and EVM keys of type `secp256k1-compressed` under `eip155:<chain id>`, by
their address.

`InitRequestV1` (for `/init#p=`):

```json
{ "v": 1, "network": "testnet", "role": "seller", "sender": "<owner account>", "agent": "9",
  "steps": [
    { "kind": "update", "label": "Register the session key", "contract": { "index": "12801", "subindex": "0" },
      "receiveName": "CIS-8.registerExternalKey", "maxEnergy": "30000", "parameter": "<hex>" },
    { "kind": "sponsored", "label": "Register as a seller", "entrypoint": "registerSeller", "parameter": "<hex>" },
    { "kind": "openLine", "label": "Open the line", "buyerToken": "9", "proposal": { "v": 1, "...": "LineProposalV1" } }
  ] }
```

- At most 8 steps. No step attaches CCD.
- `update` steps may call `CIS-8004.register`, `setAgentURI`, `setAgentWallet`, `setMetadata` on
  `<12802,0>`, `CIS-8.registerExternalKey` on `<12801,0>` and `tab_bureau.registerSeller` on the
  configured bureau; the energy limit is 1 to 1,000,000. The wallet signs and pays for them.
- `sponsored` steps are built by the facilitator (`/sponsor/build`) and signed in the wallet.
- `openLine` steps link to the consent page with the proposal.
- Every parameter but `setMetadata`'s is shown field by field and must decode: CIS-8
  `registerExternalKey` (an ed25519 key under `ccdtab:session-v1` whose `solana-ed25519` proof
  must verify for the sender, or, in a buyer's link only, an EVM key, `secp256k1-compressed` under
  `eip155:<chain id>`, whose `ethereum-personal-sign` proof must verify for the sender and recover
  the key; the page shows its address), CIS-8004
  `setAgentWallet` (its token must be the link's `agent`, its wallet not the sender) and
  `registerSeller` (its seller token must be the link's `agent`) with `@opentab/codec`; CIS-8004
  `register` (the agent_uri and card hash; no external reference or initial metadata) and
  `setAgentURI` (the token, which must be the link's `agent`, the URI and the hash it pins) with
  `@opentab/onboard`'s own codecs (`packages/onboard/src/cis8004.ts`, imported by path). Every step
  also shows its raw bytes and their SHA-256.
- A link without `agent` may not carry a call that acts on an agent (`setAgentWallet`,
  `setAgentURI`, `setMetadata`, `registerSeller`, `openLine`): `opentab init` names the agent in
  every link after `register`. An `openLine` step's `buyerToken` must be the link's `agent`, and its
  proposal's session key must be one of the two forms above; the step names the key's scheme (and an
  EVM key's address).
- The card URI a `register` or `setAgentURI` pins must be an https URL in printable ASCII without
  credentials, as `@opentab/onboard` builds them, so no control, bidi or look-alike character can
  make it read as another URI.
- Each step is titled by its call (`callTitle` in `src/lib/initPayload.ts`: the words `opentab init`
  labels its links with, which a test keeps equal to `companionLabel`), never by the link's `label`,
  which the page shows only as "The link calls this step “…”" when it differs. A notice asks the
  owner to use only a link their own `opentab init` printed and to compare the decoded values with
  their terminal.

Browser Wallet's `sendTransaction` takes JSON parameters plus a schema, not bytes. The page passes the
codec's bytes as hex with the type schema `ByteArray(n)`, whose serialization is exactly those bytes
(tested against the SDK serializer the wallet uses).

## Evidence bundle (`/verify`)

The page reads the CLI's evidence bundle, `opentab-evidence/v1` (schema `evidenceBundleSchema`,
imported from `opentab/bundle`; documented in `docs/verify-kit.md`), the same file
`opentab verify demo` checks. It shows:

- the run's label (for example `STAGED: …` or `LOCAL SIMULATION`) and a marker for CI runs;
- each transaction with its CCDExplorer link, looked up at `GET /v1/tx/:hash`; `registerSeller`,
  `openLine`, `openTab`, `settleTab`, `reportDefault`, `closeTab` and `closeLine` must show their
  bureau event (`SellerRegistered`, `LineOpened`, … on `<index,subindex>`), and every `expect` value
  the bundle states must match: the sender, the CCD the transaction moved (its transfers summed) and
  the tab or line one of its events names. A transaction the bundle expects rejected
  (`expect.rejectCode`) logs no event, so the page does not look it up at the indexer;
- what the indexer does not report, read from a Concordium node (below): an expected rejection, a
  ladder step or none, and every DRP-1 anchor;
- each line the bundle lists (`lines`), re-derived from its openLine on the node with the CLI's own
  `verifyLine` ([below](#lines-and-their-attestations));
- what it carries in receipt logs, if any: the repair records, the CI contract-operation records
  and the hosted records of 25 and 26 Nov 2026 carry none, so no voucher or receipt of theirs is
  checked here, and the page says "This record carries no receipt log, so no voucher or receipt
  signature is checked here" instead of a count of zero. The CI golden-path records carry one per
  tab, and the hosted records from 28 Nov 2026 on one (400 calls each; `test/bundle.test.ts` checks
  this against `e2e/runs`):
- every receipt log (`opentab-receipts/v1`) under the CLI's offline receipt rules, imported from
  `opentab/receipts` (the same code `opentab verify receipts` runs): each message names the log's
  network, bureau and tab, each receipt answers its voucher, charges at most its `max_price` and
  adds up, and each lane's calls run 1, 2, 3… with the ack and hash chain intact. The log's buyer
  key must be the session key of the tab's line and its seller key the tab's seller key, as the
  indexer decodes them (`GET /v1/bureau/tabs/:tabId`, `GET /v1/bureau/lines/:lineId`);
- every voucher and receipt signature, re-verified in the browser: a message passes when it decodes
  as `VoucherV1` or `ReceiptV1`, names this network and bureau, and its ed25519 signature verifies
  with the log's buyer or seller key. At most 2,000 messages are checked in the page, 50 per task
  (`checkSignaturesInChunks` in `src/lib/bundle.ts`), so the page keeps painting and answering input
  while they run and counts them as it goes; the rest are counted and left to `opentab verify demo`;
- a summary of the transaction rows ("✗ 1 of 20 transactions fails a check", "! … could not be
  checked in full", "✓ All 20 transactions are on chain as the record expects") and, above every
  summary, one verdict for the whole record: the worst of the partial-record mark, whether the
  record names the deployed bureau (`<13064,0>` from `docs/deployments/testnet.json`, not the site's
  `config.json`, as `verify demo` requires), the transactions, the signatures, the receipt logs, the
  lines and the node checks. A green summary cannot sit above a failing row;
- what the page leaves to `opentab verify demo` for this record, from the kinds of its
  transactions (`leftToCli` in `src/lib/bundle.ts`): each tab's agreement and both its
  signatures, each settlement's close voucher, its transfer and the bureau's balance after it, each
  default report's vouchers, the registry events, and the views around closeLine, raiseLimit,
  pruneExpired, clearFlag and resolveDefault. An openLine counts as checked only when its hash is
  the `openTx` of a line the record lists; otherwise it is named too, with its attestation and
  anchors, and so are the CCDVRA/CCDVAA anchor transactions (as they are when a record has more
  anchors of a kind than lines). No committed record has such an openLine. For the hosted record of
  25 Nov 2026 the list is the first three.

### Lines and their attestations

An openLine's attestation is in its parameter, which the indexer does not decode. For each line of
`lines`, the page reads the node at `NODE_URL` and runs the CLI's own `verifyLine` (imported from
`opentab/browser`; `packages/cli/src/verify/line.ts`), exactly as `opentab verify demo` does: the
openLine is finalized and logged `LineOpened` with `commitment = H(terms_hash ‖ H(attestation))`;
the terms name this network and bureau, are sent by their owner and pin the stored session key;
the `ConsentAttestationV1` is for the same owner and terms, its ed25519 signature verifies, and its
attestor key is in the bureau's `attestors` (or `ciAttestors`, shown as "the flagged CI attestor")
at the block before; its CCDVRA and CCDVAA anchors are RegisterData transactions from the anchor
account `verify demo` pins by default (`TESTNET_ANCHOR_ACCOUNT`, ANCHOR in `docs/provenance.md`)
that decode and come before the line (a CI line that names no anchors says so); and `lineOf`
matches the terms. Each line shows its verdict and every check; a node error leaves it "not
checked on the node", never failed. The hosted record of 25 Nov 2026 lists lines 3 and 4 (about 5
node reads each).

### Expectations checked against the node

The indexer reports no reject codes, no views at a past block and no RegisterData payloads. For a
transaction with `expect.rejectCode`, `expect.capStepped`, `expect.drpRoot`, `expect.payeeAgent`
or a setAgentURI pin (`agentToken`, `agentUri`, `metadataHash`, `badgeValid`), and for every
`anchorDRP`, the page reads the node at `NODE_URL` directly over gRPC-web and applies the CLI verify
kit's own rules, imported from `opentab/browser` (`packages/cli/src/verify/expectRules.ts` and
`nodeReads.ts`: the functions and node reads `opentab verify demo` runs, not copies):

- `expect.rejectCode`: the transaction is finalized and failed, the call the node names as
  rejecting it is this kind's entrypoint on this bureau, and the reject code is exactly the expected
  one. For an `openLine` refused `Flagged` (-7316) the parameter is decoded (buyer token, owner,
  limit, tier) and the line owner's standing key (for T1/T2 also the subject key) must have been
  flagged at the block before the transaction's block (`standingOf` at the parent block). The row
  shows, for example, "✓ rejected on chain as expected: -7316 (Flagged) from tab_bureau.openLine;
  the line owner was flagged at the block before".
- `expect.capStepped`: `true` needs a `CapStepped` for the settled tab's line whose `k` equals the
  standing key's `k` after the block; `false` needs no `CapStepped`. The row also says whether the
  settlement carried a CloseAck (`TabSettled.acked`): a ladder step needs one.
- `anchorDRP` / `expect.drpRoot`: a `RegisterData` of exactly `"OTDRP1" ‖ root` from one of the
  pinned DRP-1 anchor accounts (`TESTNET_DRP_ANCHOR_ACCOUNTS`, ANCHOR_DRP and ANCHOR, as
  `verify demo` pins them; the account a verifier service publishes is not taken), carrying the
  root the bundle names. The row shows
  the payload, the root in it and the expected root. The page cannot recompute the root: that needs
  the DRP-1 pack and its key, which only the claimant holds (`drp verify` in `services/drp`).
- `expect.payeeAgent`: a CCD transfer to the registry agentWallet of that agent at the block
  before (CIS-8004 `agentOf` at the parent block), as a paid Notary repair must be.
- `agentToken`, `agentUri`, `metadataHash`: the setAgentURI's `URIUpdated` names exactly these.
  `badgeValid`: the indexer's badge verdict for the agent (`GET /v1/agents/:token`, its local
  recomputation first), taken only when it is about this very pin: the agent's latest URI change is
  this transaction, its URI is the pinned one and the verdict is newer than the block. A valid
  verdict must also be the local recomputation's and name no agentWallet issue, because the CLI
  requires the card's agentWallet to be the registry's and the hosted check-badge does not compare
  them. Otherwise only the badge is "not checked on this page": the pin's agent, URI and hash are
  still checked. The CLI's check is the stronger one: `opentab verify demo` recomputes the badge from
  the card served now, while the indexer's verdict is as of its last check.
- the sender, amount, tab and line expectations of the same transaction.

The node must be on testnet (its genesis is checked first). Reads that hit the public node's rate
limit (HTTP 429) or a slow spell are asked again, at most 6 times with waits from about 0.5 s up to
4 s; two transactions are checked at a time. A read that still fails marks the transaction "not
checked on the node", never failed. Reads are shared for the page's visit with the rules of the
CLI's cache (`memoChain` in `src/lib/nodeChecks.ts`, after `packages/cli/src/verify/memo.ts`): a
finalized transaction and a read at a named block are kept; a transaction not finalized yet, a view
at the last finalized block and a failed read are read again. The settlement and tab checks of the same transactions (the
close, the transfer, the agreement) need the rest of the verify kit and are left to
`opentab verify demo`; lines are checked as above. A bundle without such expectations and without
lines makes no node read.

For everything else the page relies on the indexer. `opentab verify demo` re-checks the whole bundle
against a Concordium node, including the closes, the tab agreements, the default proofs and the
settled totals.

LOCAL, 20 Nov 2026 (read-only, the public testnet node over gRPC-web): the built app, served by
`server.ts` under the production CSP in headless Chromium, opened
`/verify/2026-11-20-golden-path-extended-082242Z`; all four node expectations of that record passed
(the two cap-line settlements, the openLine rejected with -7316 `Flagged`, the DRP-1 anchor) and all
848 signatures verified. The indexer was not running in that check. `LIVE=1` runs the same node
checks from Node (`test/nodeChecks.live.test.ts`).

### Run records

The server serves the run records of one directory (`EVIDENCE_DIR`, by default the repository's
`e2e/runs`, which the image contains):

| Path | What it serves |
|---|---|
| `GET /evidence/latest.json` | the newest hosted record (`YYYY-MM-DD-hosted-HHMMSSZ`: the deployed agents' own activity, not CI, built by `scripts/evidence/hosted-bundle.ts`), else the newest default-path record (`YYYY-MM-DD-golden-path-HHMMSSZ`, the one the nightly workflow verifies); never an extended record, even a newer one (`no-cache`) |
| `GET /evidence/index.json` | `{ "format": "opentab-evidence-index/v1", "latest": "<id>" \| null, "records": [{ "id", "kind": "default" \| "extended" \| "hosted" \| "repair" \| "ops", "bytes" }] }`, newest first (`no-cache`) |
| `GET /evidence/<id>.json` | one record by run id, extended ones (`YYYY-MM-DD-golden-path-extended-HHMMSSZ`), hosted ones, badge repairs (`YYYY-MM-DD-notary-repair-HHMMSSZ`, e2e/testnet/notary-repair.ts) and CI contract operations (`YYYY-MM-DD-contract-ops-HHMMSSZ`, e2e/testnet/contract-ops.ts: closeLine, pruneExpired, raiseLimit, closeTab) included (one hour); a partial record (`…-partial.json`) is not served |

An id must match the runner's pattern and name a regular file found by listing the directory (not a
link, not a directory, at most 16 MiB, the CLI's bundle limit, which the page's fetch shares); the
file is opened without following links. Anything else
under `/evidence/` is 404, so a request cannot reach another file. When the directory does not
exist, `/evidence/*` is served from the build as before. With `EVIDENCE_URL=/evidence/latest.json`,
`/verify` shows the latest hosted record (else the latest default-path one) and lists every record
from `index.json` (next to the configured bundle), each marked hosted or CI; `/verify/<id>` opens
one. An id that is not a run id is refused without a
request.

Above the bundle, "The bureau module" shows the module the bureau runs, read from the node in the
browser (gRPC `GetInstanceInfo` at the last finalized block, after the genesis check, for the
instance `docs/deployments/testnet.json` records; it must be `init_tab_bureau`) and as the indexer
reads it (`GET /v1/bureau/module`), and whether each equals the verifiable build's module in
`docs/deployments/verifiable-build.json` (bundled at build time, `src/lib/verifiableBuild.ts`). A
site configured for another bureau gets a note saying the page checks the recorded one. It also shows the module the indexer expects
(`EXPECTED_BUREAU_MODULE`) and every module change the indexer has seen (the init module and each
upgrade, with CCDExplorer links). The admin's `upgrade` takes effect at once, without a timelock on
testnet, so this history is how a visitor sees which code ran. An indexer without that route gets a
note instead. The node checks of each bureau transaction and line also read the module the bureau
ran in that block and require one of the CLI's `TESTNET_BUREAU_MODULES`, as `verify demo` does
(`verifyBureauModule`).

## OpenTab's agents (`/agents`, `/verify`)

Both pages check OpenTab's agents as `docs/deployments/testnet.json` lists them (through the CLI's
`listedAgents`): which tokens are OpenTab's, with their names, roles, `staged` labels and
`cardSigned` flags, come from that record, and `cardSigned` changes the verdict (it makes the
signature check strict). Nothing else about them is hard-coded. They run the six checks of
`opentab verify agents`: the CLI's own `verifyAgent`, imported from `opentab/browser`
(`packages/cli/src/verify/agents.ts`), run in the browser over ports that record where each input
came from (`src/lib/agentChecks.ts`). Each check says where it was read:

| Check | Read | Checked |
|---|---|---|
| registered in CIS-8004 `<12802,0>`, Active, agentWallet set and not the owner | `agentOf` from the node (`NODE_URL`, gRPC-web) in the browser, every agent at the node's last finalized block, after both registries' module refs and init names were checked against the pins in `@opentab/registry/browser` (`src/lib/moduleRefs.ts`, as the CLI's registry reader checks them, again after 60 s; a changed registry fails the registry check of every agent, and the server's read is not used instead) | in the browser |
| the card at agent_uri hashes to the on-chain metadata_hash | the card's bytes by the server, with the CLI's SSRF-safe fetch (agent_uri may name any origin, and the page's CSP `connect-src` allows only its own services and the node) | SHA-256 in the browser, against the browser's own chain read |
| the hosted check-badge answers `badge_valid: true` | by the server, with the CLI's check-badge read | the server's verdict, as the CLI reads it |
| the card signature verifies with a CIS-8 key its owner bound (strict: every agent here is listed `cardSigned`, so an unsigned card fails) | CIS-8 `ownerOfKey` for the signing keys by the server | the JWS (`@opentab/registry/browser`, the code the CLI runs) and the binding rules (Active, the agent's owner, the same key) in the browser |

A check fails only on what was read: a card the server could not fetch, bytes that are not the
pinned card, an invalid or missing signature, a key bound to someone else, `badge_valid: false`.
What could not be read (CIS-8, the hosted check-badge, the server itself, or a server read of an
earlier pin, which the browser sees by comparing the server's `agentOf` with its own) is "not
checked", never failed; so is a card fetch the server's 45 s deadline cut (`outOfTime` in
`/agents.json`). When the browser cannot read the node, or its read of one agent fails, the server's
`agentOf` is used for that agent, the three chain checks say "read by the server", and the sources
line counts how many agents fell back to it. The card's fields (A2A endpoint, MCP endpoint,
handshake bindings) are shown only from a card whose bytes hash to the pin; the page notes which
card members the signature does not cover (`services`, `registrations`: only the metadata_hash
pins them). The A2A endpoint and the bindings are read with `@opentab/handshake/card`, as a buyer
reads them.

What the page takes on the server's word: the CIS-8 registrations it applies the binding rules to,
and the hosted check-badge's verdict (as the CLI takes the hosted service's). A server that lied
about CIS-8 could make a signature by a key the owner never bound pass the binding rules; it cannot
make other card bytes pass, because the browser hashes them against its own `agentOf`. The page
says so next to its sources. A browser could make both reads itself (`ownerOfKey` is a plain
`invokeContract` over gRPC-web, and the hosted check-badge answers any origin, once its origin is
in the page's CSP `connect-src`), but the CLI's code for them imports Node-only modules
(`@opentab/registry`'s root entry), so the page uses the server's reads, made with that code, until
browser entries for them exist. The cards stay on the server either way: an agent_uri may name any
origin, and only the server fetches it, with the CLI's SSRF-safe fetch.

### `GET /agents.json`

What the server reads for those pages (`server/agents.ts`, format `opentab-agent-reads/v1`, schema
in `src/lib/agentReads.ts`), with the CLI's own `verify agents` reads (`@useopentab/cli/agents`):
the genesis check, then per agent `agentOf` (TLS gRPC to `NODE_URL`'s host and port, both
registries' module refs checked, retried like the CLI's reads), the card at its https agent_uri
through `@opentab/registry`'s SSRF-safe fetch (the host resolved once to a public address, 64 KiB,
3 redirects; passed on byte for byte as base64url), CIS-8 `ownerOfKey` for the card's signing keys
when the bytes are the pinned card (the reads `readCardSigners` makes: at most 4 keys, stopping at
the first binding that stands), and the hosted check-badge. Only the listed tokens are read: a
request names nothing that is fetched. Each read is a value or the reason it failed; a card fetch
the refresh deadline cut says so (`outOfTime: true`).

Bounded and cached: 3 agents at a time, one 45 s deadline for every read and retry wait of a
refresh, one refresh at a time. A complete answer is reused for 2 minutes, one with a failed read
for 15 s, and after that the last answer is served while the next refresh runs, so only the first
request after a start waits. `no-cache` for the browser; 503 `agents_unavailable` when a first
refresh fails. Each refresh logs counts only (`agent_reads`: agents, failed reads per kind, ms).

LOCAL, 26 Nov 2026 (read-only: the public testnet node, the agents' cards on `*.useopentab.com`, the
hosted check-badge): the built app served by `server.ts`, `/agents` and `/verify` rendered in
headless Chrome under the production CSP. The browser read all seven agents from the node itself
(no server fallback), and all seven pass the six checks: each card hashes to its pin (Scout
`103aed47…`, Meter `69a4119c…`, Notary `b33cba6b…`, Bureau `62b8636a…`, Lapse-1 `0be22bcb…`,
Lapse-2 `87162519…`, Lapse-3 `1972b0bd…`), each signature verifies with a `ccdtab:session-v1` key
(the Bureau's with its `ccdtab:attestor-v1` key `4caeea7e…`) Active for the agent's owner in CIS-8,
and the hosted check-badge answers `badge_valid: true` for each, from the same card. Meter shows its
MCP endpoint `https://meter.useopentab.com/mcp` (MCP 2025-11-25); Meter and Notary state the
bindings `http, a2a`. The server's first refresh took 11 to 20 s on a loaded laptop (35 s under
`vite dev`).

### `GET /catalogs.json`

The sellers' catalogs for `/sellers` (`server/catalogs.ts`, format `opentab-seller-catalogs/v1`,
schema and the page's checks in `src/lib/sellerCatalogs.ts`). A seller's catalog is its ccd-tab/v1
terms document: the card at its agent_uri names it in the `termsUrl` of its `urn:ccd-tab:v1`
extension, the seller's gate serves it (`GET /.well-known/ccd-tab/terms`: each route and the most
one call costs), buyers read the same card before the handshake, and every agreement hashes the
document into its `terms_hash`. Nothing in ccd-tab/v1 names a richer catalog route (Meter's and
Notary's `GET /v1/catalog` are their own), so none is guessed. The server reads the registered
sellers from `INDEXER_URL` (`SellerRegistered`, paged; the first 200 in token order), each one's
agent_uri from `/v1/agents/:token`, then fetches the card and the terms with the CLI's SSRF-safe
fetch (https on a name RFC 2606 does not reserve only), and passes the terms bytes on (at most
16 KiB). The page parses them and checks that SHA-256 of the JCS of the price map (`"[METHOD ]PATH"`
→ microCCD) is the policy's `priceScheduleHash`, as `opentab init` registers it. A seller without
one is an answer ("no catalog published", with the reason); a read that failed is "not read" and
asked again sooner. Bounded and cached like `/agents.json`: 4 sellers at a time, one 45 s
deadline, a complete answer for 2 minutes, 15 s after a failed read; 503 `catalogs_unavailable`
when a first refresh fails; each refresh logs counts only (`catalog_reads`).

LOCAL, 6 Dec 2026 (read-only: the public indexer and the sellers' origins): the built app served by
`server.ts`, whose first refresh read the 5 registered sellers in 10.9 s, and `/sellers` rendered in
headless Chrome under the production CSP (the indexer's answers relayed with a CORS header, as the
indexer does not allow a local origin). Meter (1494):
`https://meter.useopentab.com/.well-known/ccd-tab/terms`, `GET /v1/*` at most 0.005 CCD and
`POST /v1/ask` at most 3 CCD a call, hashing to its policy's `2580dd7b…`; Notary (1495):
`https://notary.useopentab.com/.well-known/ccd-tab/terms`, `POST /v1/lint/bulk` at most 2 CCD,
hashing to `19dd854b…`; the CI run's sellers 1311, 1312 and 1317: no catalog published (their
cards are on `ci.opentab.invalid`).

## Dashboard (`/dashboard`)

Every figure comes from the indexer's `GET /v1/metrics/summary` and `/v1/metrics/ledger`
(`services/indexer/API.md`) and says what it counts. "Ours" is every account in
`docs/provenance.md`, the nightly CI run's `CI_…` accounts included; "external" is everyone else.
"Of which CI" is what the `CI_…` accounts own (sellers), send (sponsored transactions and fees) or
pay (Notary repairs); a transaction of a CI run that another team account sends counts as plain
ours.

| Figure | What it counts | CI |
|---|---|---|
| Paid calls per settlement | `settledCalls / settledCycles`: calls the close vouchers proved per settleTab | CI lines left out |
| Paid calls per transaction the facilitator put on chain | the indexer's `paidCallsPerSponsoredTx` from the hosted facilitator's ledger: its paid calls over every transaction it sponsored or relayed (openLine, openTab, closeTab, relayed reports, exact payments, settlements), rejected ones included; not per settlement. With `paidCallsSource: "tabGates"`, the tab-gates' paid calls over `ours.sponsoredTx` instead, labelled so | not split by buyer: any CI call or transaction through them is in it |
| Sellers registered | sellers by owner account | included; "of which CI" from the indexer's `ci` |
| Buyers, lines, tabs, cycles, CCD settled, paid calls settled, defaults, cures, vouchers reported | by line owner | lines opened with the flagged CI attestor left out |
| Badge repairs paid and completed | sponsored transfers into Notary's agentWallet, by payer | included, with CI's part |
| Sponsored transactions, fees paid by the sponsor | every finalized transaction a team sponsor paid the fee of, any kind, by sender | included, with CI's part (the nightly run is sponsored by the team's sponsor) |
| € ledger: exact payment | mean whole fee of every sponsored CCD transfer, whoever sent it | included (the basis says how many CI accounts sent) |
| € ledger: steady-state tab | settleTab fees after each tab's first cycle, over the calls their close vouchers proved | CI lines left out |
| € ledger: first cycle (the indexer's `firstCycleAllIn`) | openLine (once per line), openTab and first settleTab fees, over the calls the first settlements proved; not the identity proof's CCDVRA/CCDVAA anchors the verifier sends before each line, so the page does not call it all-in | CI lines left out |

An indexer deployed before `ci` and `paidCallsSource` gets "included, not reported" in the CI
column and a ratio label that names both possible sources.

"Ours" also holds the staged defaulter: the agents `docs/deployments/testnet.json` marks `staged`
(Lapse-1, Lapse-2, Lapse-3) and their owner's accounts. The split table has an "Of which STAGED"
column, read from an optional `staged` share in the summary (each metric of `ours`, by the STAGED
accounts in `docs/provenance.md`). The indexer does not report it yet, so the column reads
"included, not reported" and a note under the table names the staged agents and says to read every
default and cure in ours as possibly staged. The page has no tile for registry checks per paid
call: the indexer does not publish that figure.

## Server

`server.ts` (Hono on `@hono/node-server`):

- `GET /healthz` → `{ "status": "ok" }`;
- `GET /config.json` → the runtime configuration, from the environment (`no-store`), so one build
  serves any domain;
- `/evidence/*`: run records from the evidence directory, when it exists (above);
- `GET /agents.json`: the server's reads of OpenTab's agents (above), cached;
- `GET /catalogs.json`: the server's reads of the registered sellers' terms documents (below), cached;
- `GET /ci/cards/agent-<token>-<YYYY-MM-DD>-<HHMMSS>Z.json`: a CI agent's card, the exact bytes a
  run pinned with setAgentURI (e2e/testnet/notary-repair.ts), from `CI_CARDS_DIR` (by default the
  repository's `e2e/testnet/cards`, which the image contains). One file per repair run, never
  rewritten, so a pinned URL keeps serving what it pinned; the name must match that pattern and be
  a regular file found by listing the directory (at most 64 KiB), else 404 (one hour);
- `/assets/*` immutable for a year; other build files for an hour; every path the app has a page
  for (`src/routes.ts`, the router's own `matchRoute`) gets `index.html` (`no-store`); an
  extension-less path the app has no page for gets `index.html` with status 404, so a person still
  sees the app's "Page not found" page; a path with a segment that starts with a dot (`/.git/config`,
  `/.env`) is 404 for every method; a missing file is 404; other methods are 405;
- on every response: a Content-Security-Policy with scripts and styles from this origin only (no
  inline script, no `unsafe-eval`; `wasm-unsafe-eval` lets the wallet SDK compile its WebAssembly),
  `connect-src` limited to the configured services and the node (`NODE_URL`), `frame-ancestors 'none'`; HSTS; `nosniff`;
  `Referrer-Policy: no-referrer`; `X-Frame-Options: DENY`; COOP/CORP same-origin; a restrictive
  Permissions-Policy;
- one JSON log line per request (method, first path segment, status, time; never the full path,
  query or body).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `INDEXER_URL` | required | indexer / standing API base URL; the server reads it too, for `/catalogs.json` |
| `FACILITATOR_URL` | required | facilitator base URL (`/sponsor/build`) |
| `VERIFIER_URL` | required | Bureau attestor base URL |
| `BUREAU_INDEX` | required | `tab_bureau` instance index (subindex 0), see `docs/deployments/testnet.json` |
| `NETWORK` | `testnet` | only testnet is accepted |
| `EVIDENCE_URL` | unset | the published evidence bundle: an https URL or a same-origin path such as `/evidence/latest.json`; the record list and `/verify/<id>` read `index.json` and `<id>.json` next to it |
| `EVIDENCE_DIR` | the repository's `e2e/runs` | the run records served under `/evidence/` |
| `CI_CARDS_DIR` | the repository's `e2e/testnet/cards` | the CI agent cards served under `/ci/cards/` |
| `NODE_URL` | `https://grpc.testnet.concordium.com:20000` | the Concordium node the verify and agents pages read over gRPC-web (its origin; https, with the port); the server reads the same host and port over TLS gRPC for `/agents.json` (the public node answers both; a non-https URL makes `/agents.json` say it cannot read the node) |
| `SCOUT_URL` | unset | Scout's public base URL; when set, `/verify` shows "Watch it live" (`src/components/WatchLive.tsx`), which starts one of Scout's live runs and checks each receipt and the wallet nonce in the browser. Scout must run with `LIVE_RUN=on` and this site's origin in `LIVE_RUN_CORS_ORIGINS` |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | listen address |
| `DIST_DIR` | `apps/web/dist` | the Vite build |

Service URLs (the node's included) must be https (http only for `localhost`) without credentials,
query or fragment. They become the CSP `connect-src`, and each service must allow this site's
origin in CORS (the public testnet node allows any origin for gRPC-web). A same-origin evidence path
is served from `EVIDENCE_DIR` when that directory exists, else from the build (put the file under
`public/evidence/` before `vite build`). `.env.example` lists the variables.

## Running

```sh
pnpm --dir apps/web dev          # Vite dev server; /config.json from the same variables (local defaults), /evidence/* from e2e/runs, /agents.json and /catalogs.json live (read-only)
pnpm --dir apps/web build        # dist/
pnpm --dir apps/web start        # tsx server.ts, serves dist/ (needs the variables above)
pnpm --dir apps/web exec vitest run
LIVE=1 pnpm --dir apps/web exec vitest run test/nodeChecks.live.test.ts   # read-only testnet node
pnpm --dir apps/web typecheck
docker build -f apps/web/Dockerfile -t opentab-web .   # from the repository root
```

Deployment on Railway: [docs/runbooks/web.md](../../docs/runbooks/web.md).

## Mocked vs live

The wallet (`src/wallet/port.ts`), the indexer, the attestor, the facilitator and the node
(`src/api/*`) sit behind small interfaces. Tests use fakes (`test/fakes.ts`): the fake attestor signs
real `ConsentAttestationV1` bytes with a test key, the fake facilitator returns the same JSON shape as
web-sdk `Transaction.toJSON`, the evidence bundles are signed with test keys, and the fake node
answers the verify kit's chain port from codec-encoded transactions and views in the shapes of the
extended run record (`test/extended.ts`: synthetic keys and accounts). The real wallet
adapter is tested against a fake `window.concordium` with the real SDK (JSON to SDK objects, the
`ByteArray` parameter path). A smoke run of the built app in Chromium under the production CSP
verified bundle signatures, loaded the SDK chunk and computed an anchor hash with its WebAssembly.

Proven on testnet: the consent page with a real Browser Wallet (2.12.2), a V1 proof through the
hosted attestor and a sponsored zero-amount `openLine` signed in the wallet (spikes S4 and S6,
`docs/decisions.md`, 25 Nov 2026): line 3 (Scout, openLine `a4c151de…3781b79`) and line 4 (Lapse-1,
`1cb74369…1bebd054`), both passing `opentab verify line`, and line 5 (Lapse-3, `a6f34107…98319fa`,
26 Nov 2026). Not shown on testnet yet: `/init` sending an owner's unsponsored calls from a real
Browser Wallet (`sendTransaction` with the `ByteArray` parameter schema), which `/build` says. Opening
a line needs a funded sponsor, the ANCHOR account for the proof anchors, an allow-listed attestor
key, and a testnet identity in the owner's Browser Wallet. The custom domain only changes the
environment and the services' CORS lists.
