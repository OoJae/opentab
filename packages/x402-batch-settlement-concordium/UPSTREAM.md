# Upstreaming the Concordium `batch-settlement` binding

This note maps this package and its spec onto the upstream x402 repository, and lists what an
upstream pull request would contain. The canonical repository is
[`x402-foundation/x402`](https://github.com/x402-foundation/x402); `github.com/coinbase/x402` is a
fork of it. Nothing has been proposed upstream yet.

## Where things go upstream

Upstream keeps each network's mechanisms in one package under `typescript/packages/mechanisms/`.
The Concordium package already exists there: `@x402/concordium`, with `src/exact/{client,server,facilitator}`.
The EVM package carries `batch-settlement` next to `exact`, under `src/batch-settlement/`, with the
subpath exports `./batch-settlement/client`, `./batch-settlement/server` and
`./batch-settlement/facilitator`. Its scheme specs are in `specs/schemes/batch-settlement/` (generic,
EVM, SVM, Cloudflare).

| This repository | Upstream |
|---|---|
| `spec/scheme_batch_settlement_concordium.md` | `specs/schemes/batch-settlement/scheme_batch_settlement_concordium.md` |
| `src/client/scheme.ts` | `typescript/packages/mechanisms/concordium/src/batch-settlement/client/scheme.ts` |
| `src/server/scheme.ts`, `src/server/request.ts` | `…/concordium/src/batch-settlement/server/scheme.ts`, `…/server/request.ts` |
| `src/facilitator/scheme.ts`, `src/facilitator/redeem.ts` | `…/concordium/src/batch-settlement/facilitator/scheme.ts`, `…/facilitator/redeem.ts` |
| `src/facilitator/local.ts` | not upstreamed (a test and deployment convenience) |
| `src/constants.ts`, `src/types.ts` | `…/concordium/src/batch-settlement/constants.ts`, `…/types.ts`. The network ids already live in `src/constants.ts` upstream (`CONCORDIUM_TESTNET_CAIP2`, `CONCORDIUM_MAINNET_CAIP2`). |
| `src/*/index.ts` | `…/concordium/src/batch-settlement/{client,server,facilitator}/index.ts` and `…/batch-settlement/index.ts` |
| `test/x402.test.ts`, `test/facilitator.test.ts` | `…/concordium/test/unit/batch-settlement/*.test.ts` |
| `test/tabgate.test.ts` | not upstreamed (it runs OpenTab's tab-gate); its spec-conformance check would move into the unit tests |
| — | `…/concordium/package.json`: the three subpath exports; `README.md`: a batch-settlement section; `CHANGELOG.md`: an entry |

The upstream build uses `tsup` with dual ESM and CJS output, `eslint`, `prettier` and
`vitest --coverage`. The code here is ESM-only TypeScript under stricter compiler flags
(`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`). It has not been built with upstream's
toolchain; its `node:async_hooks` use in the client would need checking against upstream's browser
targets.

## Dependencies: what has to change

Upstream mechanism packages depend only on `@x402/core` and the chain SDK (`@concordium/web-sdk`
for Concordium). This package delegates to `@opentab/client`, `@opentab/seller` and
`@opentab/codec`, which are not published, so an upstream version cannot import them. The PR would
instead contain:

1. **A ccd-tab/v1 codec subset**, ported byte for byte: `VoucherV1`, `ReceiptV1`,
   `CloseVoucherV1`, `CloseAckV1` (encode, decode, ed25519 sign and verify), `request_hash`,
   `response_hash`, and `SettleTabParams`. It would be checked against the golden vectors of
   `spec/vectors/` (ccd-tab §6), which the Rust contract tests generate. The views the facilitator
   reads (`tabOf`, `lineOf`, `check_spend`) would sit behind a port.
2. **Ports instead of OpenTab classes**, with OpenTab's packages as one implementation:
   - client: a `VoucherSigner` (keyd's role: durable lane high-water marks, `resyncLane`) and a
     `TabSettler` (`resync`, `settle`);
   - server: a `VoucherLedger` with `begin` and `complete`, the role of `SellerEngine` and its store;
   - facilitator: `BureauViews` and a `Redeemer` (`/redeem`).
   The scheme classes would keep the hook logic, the wire parsing and the receipt checks.
3. **The spec, self-contained.** Upstream cannot link to `spec/ccd-tab-v1.md` here, so the
   byte layouts of the four messages and the `settleTab` rules would be inlined or linked at a
   pinned commit. The upstream file name is the one already used here.

## What the PR would contain

- `specs/schemes/batch-settlement/scheme_batch_settlement_concordium.md`, following
  `specs/scheme_impl_template.md`: summary, payment payload, verification, settlement, appendix. It
  answers the seven network requirements of the generic scheme and includes the wire examples that
  this package's tests check.
- A proposed amendment to network requirement 7 of the generic scheme document. It adds a
  **seller-underwritten** credit profile next to "credit-backed" (a trusted intermediary
  underwrites) and "capital-backed".
- `@x402/concordium`: `src/batch-settlement/**`, the subpath exports, unit tests for the scenarios
  here (happy path, wrong network, wrong scheme, tampered voucher, replay, over-limit, mixed exact
  and batch-settlement server, corrective 402, response binding, redemption and
  `settlement_pending`), README and CHANGELOG.
- No change to `@x402/core`, `@x402/hono` or `@x402/fetch`. The interface gaps below are handled
  inside the mechanism; core changes would only simplify it.

Before the PR, `specs/CONTRIBUTING.md` asks for an issue or discussion that proposes the spec.

## Interface gaps worth raising upstream

These are handled in the mechanism today (see the README, "Fit with the x402 interfaces"). Each
would be a small, separate core change:

- `PaymentPayloadContext` could carry a request descriptor (method, URL, body digest) for schemes
  whose commitment binds the request. Today the binding needs an `AsyncLocalStorage` scope.
- `onPaymentResponse` could receive the response body, or its digest, so a client hook can verify
  a receipt that binds the response.
- `HTTPAdapter` could offer the raw request body. `getBody()` parses it.
- A `skipHandler` directive could carry raw bytes. Today a replay re-serializes the body.
- `@x402/hono` could echo a cancel settlement's `PAYMENT-RESPONSE` in the `authorization` flow too,
  so the buyer sees the zero-charge receipt of a failed handler.

## Open points for the binding

- **`PAYMENT-RESPONSE` form.** tab-gate sends the bare receipt object; the x402 path sends a
  `SettleResponse` with the receipt in `extra`. Upstream would expect the latter, and ccd-tab
  should move tab-gate to it.
- **Compact `PAYMENT-SIGNATURE`.** `@opentab/client` sends `scheme` and `network` instead of
  `accepted`. `x402ResourceServer` cannot match it.
- **Error codes.** The EVM and SVM bindings prefix codes (`invalid_batch_settlement_evm_*`). This
  binding uses tab-gate's bare codes, so prefixing them would need a ccd-tab change.
- **Facilitator `/supported`.** OpenTab's facilitator lists only `exact`. A resource server needs
  some facilitator to advertise `batch-settlement` (a local one, in this package's examples).
