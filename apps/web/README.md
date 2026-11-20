# @opentab/web

The OpenTab web app (Vite 8 + React 19) and the small Hono server that serves it.

| Route | What it does |
|---|---|
| `/` | What OpenTab is, how the loop works, where to check it, and what it does not promise (STAGED and LOCAL SIMULATION labels). |
| `/line/:agent` | Line terms and consent, a preview of a Human Consent Request. Shows the plain-language `LineTermsV1` and the hash of its exact bytes (computed in the browser with `@opentab/codec`) before either prompt. Prompt 1: a V1 eligibility proof in Concordium Browser Wallet, bound to `contextString = hex(terms_hash)` and `resourceId` = the buyer token, attested by the Bureau. Prompt 2: `tab_bureau.openLine` as a sponsored transaction built by the facilitator and signed in the wallet. |
| `/init` | The onboarding companion for `opentab init`: decodes an unsigned `InitRequestV1` from the URL fragment, shows exactly what each step signs, and sends the steps through the wallet in order. |
| `/dashboard` | Measured figures from the indexer, ours vs external: the three-line € ledger, paid calls per sponsored transaction, registry checks per call. A null is shown as "not measured yet". |
| `/standing`, `/standing/:key` | Payment standing of an owner account (T0) or a subject key (T1/T2), its facts and explanation, and a human review request. |
| `/verify` | "Verify this demo": the module `tab_bureau` runs against the verifiable build, with its upgrade history; every transaction of the evidence bundle with its CCDExplorer link and the indexer's decoded events, and every signed message re-verified in the browser. A bundle file can also be loaded from disk. |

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

Both are base64url (no padding) of UTF-8 JSON in the URL fragment, `#p=<payload>`, so they never
reach a server. Unknown fields are refused.

`LineProposalV1` (for `/line/:agent#p=`), amounts in microCCD, times in milliseconds:

```json
{ "v": 1, "sessionKey": "<ed25519 public key, 64 hex>", "lineLimit": "100000000", "perSellerMax": "25000000",
  "maxCycleMs": "86400000", "validUntil": "1797600000000", "credentialType": "individual", "tier": 0 }
```

`credentialType` and `tier` are optional. The page adds the owner (the agent's owner from the
indexer, which must be the connected wallet account), a random nonce and an expiry 30 minutes ahead.
Without a proposal the page offers a form and lists the owner's active `ccdtab:session-v1` keys.

`InitRequestV1` (for `/init#p=`):

```json
{ "v": 1, "network": "testnet", "role": "seller", "sender": "<owner account>", "agent": "9",
  "steps": [
    { "kind": "update", "label": "Register the session key", "contract": { "index": "12801", "subindex": "0" },
      "receiveName": "CIS-8.registerExternalKey", "maxEnergy": "30000", "parameter": "<hex>" },
    { "kind": "sponsored", "label": "Register as a seller", "entrypoint": "registerSeller", "parameter": "<hex>" },
    { "kind": "openLine", "label": "Open the line", "buyerToken": "7", "proposal": { "v": 1, "...": "LineProposalV1" } }
  ] }
```

- At most 8 steps. No step attaches CCD.
- `update` steps may call `CIS-8004.register`, `setAgentURI`, `setAgentWallet`, `setMetadata` on
  `<12802,0>`, `CIS-8.registerExternalKey` on `<12801,0>` and `tab_bureau.registerSeller` on the
  configured bureau; the energy limit is 1 to 1,000,000. The wallet signs and pays for them.
- `sponsored` steps are built by the facilitator (`/sponsor/build`) and signed in the wallet.
- `openLine` steps link to the consent page with the proposal.
- Parameters the codec can decode are shown field by field and must decode: CIS-8
  `registerExternalKey` (its `solana-ed25519` proof must verify for the sender), CIS-8004
  `setAgentWallet` and `registerSeller`. Every step also shows its raw bytes and their SHA-256.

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
  the tab or line one of its events names;
- every receipt log (`opentab-receipts/v1`) under the CLI's offline receipt rules, imported from
  `opentab/receipts` (the same code `opentab verify receipts` runs): each message names the log's
  network, bureau and tab, each receipt answers its voucher, charges at most its `max_price` and
  adds up, and each lane's calls run 1, 2, 3… with the ack and hash chain intact. The log's buyer
  key must be the session key of the tab's line and its seller key the tab's seller key, as the
  indexer decodes them (`GET /v1/bureau/tabs/:tabId`, `GET /v1/bureau/lines/:lineId`);
- every voucher and receipt signature, re-verified in the browser: a message passes when it decodes
  as `VoucherV1` or `ReceiptV1`, names this network and bureau, and its ed25519 signature verifies
  with the log's buyer or seller key. At most 2,000 messages are checked in the page; the rest are
  counted and left to `opentab verify demo`.

The page relies on the indexer for chain data. `opentab verify demo` re-checks the whole bundle
against a Concordium node, including closes, attestations, anchors and the settled totals.

Above the bundle, "The bureau module" shows the module the bureau runs, as the indexer reads it at
the last finalized block (`GET /v1/bureau/module`), and whether it equals the verifiable build's
module in `docs/deployments/verifiable-build.json` (bundled at build time,
`src/lib/verifiableBuild.ts`). It also shows the module the indexer expects
(`EXPECTED_BUREAU_MODULE`) and every module change the indexer has seen (the init module and each
upgrade, with CCDExplorer links). The admin's `upgrade` takes effect at once, without a timelock on
testnet, so this history is how a visitor sees which code ran. An indexer without that route gets a
note instead.

## Server

`server.ts` (Hono on `@hono/node-server`):

- `GET /healthz` → `{ "status": "ok" }`;
- `GET /config.json` → the runtime configuration, from the environment (`no-store`), so one build
  serves any domain;
- `/assets/*` immutable for a year; other build files for an hour; any extension-less path gets
  `index.html` (`no-store`); a missing file is 404; other methods are 405;
- on every response: a Content-Security-Policy with scripts and styles from this origin only (no
  inline script, no `unsafe-eval`; `wasm-unsafe-eval` lets the wallet SDK compile its WebAssembly),
  `connect-src` limited to the configured services, `frame-ancestors 'none'`; HSTS; `nosniff`;
  `Referrer-Policy: no-referrer`; `X-Frame-Options: DENY`; COOP/CORP same-origin; a restrictive
  Permissions-Policy;
- one JSON log line per request (method, first path segment, status, time; never the full path,
  query or body).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `INDEXER_URL` | required | indexer / standing API base URL |
| `FACILITATOR_URL` | required | facilitator base URL (`/sponsor/build`) |
| `VERIFIER_URL` | required | Bureau attestor base URL |
| `BUREAU_INDEX` | required | `tab_bureau` instance index (subindex 0), see `docs/deployments/testnet.json` |
| `NETWORK` | `testnet` | only testnet is accepted |
| `EVIDENCE_URL` | unset | the published evidence bundle: an https URL or a same-origin path such as `/evidence/demo.json` |
| `PORT`, `HOST` | `8080`, `0.0.0.0` | listen address |
| `DIST_DIR` | `apps/web/dist` | the Vite build |

Service URLs must be https (http only for `localhost`) without credentials, query or fragment. They
become the CSP `connect-src`, and each service must allow this site's origin in CORS. A
same-origin evidence path is served from the build: put the file under `public/evidence/` before
`vite build`. `.env.example` lists the variables.

## Running

```sh
pnpm --dir apps/web dev          # Vite dev server; /config.json from the same variables (local defaults)
pnpm --dir apps/web build        # dist/
pnpm --dir apps/web start        # tsx server.ts, serves dist/ (needs the variables above)
rtk proxy pnpm --dir apps/web exec vitest run
pnpm --dir apps/web typecheck
docker build -f apps/web/Dockerfile -t opentab-web .   # from the repository root
```

Deployment on Railway: [docs/runbooks/web.md](../../docs/runbooks/web.md).

## Mocked vs live

The wallet (`src/wallet/port.ts`), the indexer, the attestor and the facilitator (`src/api/*`) sit
behind small interfaces. Tests use fakes (`test/fakes.ts`): the fake attestor signs real
`ConsentAttestationV1` bytes with a test key, the fake facilitator returns the same JSON shape as
web-sdk `Transaction.toJSON`, and the evidence bundles are signed with test keys. The real wallet
adapter is tested against a fake `window.concordium` with the real SDK (JSON to SDK objects, the
`ByteArray` parameter path). A smoke run of the built app in Chromium under the production CSP
verified bundle signatures, loaded the SDK chunk and computed an anchor hash with its WebAssembly.

Not exercised without testnet and the extension: a real Browser Wallet V1 proof and
`sendSponsoredTransaction` (spikes S4 and S6), `sendTransaction` with the `ByteArray` parameter
schema, and the live indexer, attestor and facilitator. Opening a line needs a funded sponsor, the
ANCHOR account for the proof anchors, an allow-listed attestor key, and a testnet identity in the
owner's Browser Wallet. The custom domain only changes the environment and the services' CORS lists.
