# Upstreaming the Concordium `batch-settlement` binding

This note maps this package and its spec onto the upstream x402 repository. The canonical
repository is [`x402-foundation/x402`](https://github.com/x402-foundation/x402);
`github.com/coinbase/x402` is a fork of it, with issues disabled. The spec and the mechanism are ported
and pass upstream's own build, lint, format and tests. Pull request 1, the spec, is open upstream:
[x402-foundation/x402#4456](https://github.com/x402-foundation/x402/pull/4456), from the fork
`OoJae/x402`, two signed commits that GitHub shows as verified. It was opened as a draft on 26 Nov
2026 and marked ready for review on 28 Nov, once its author had reviewed it end to end, as upstream
asks of AI-assisted work. Pull request 2, the mechanism, waits for the spec.

## How upstream takes a binding

- **Spec first.** Its `CONTRIBUTING.md` asks for a scheme or chain binding as a spec-only pull
  request under `specs/schemes/`, discussed in that pull request; the implementation follows once
  the spec is merged. Mechanism pull requests must not change the core packages.
- **Signed commits.** Every commit must carry a signature GitHub shows as verified. A bot comments on
  pull requests with unverified commits, they are not reviewed, and they are closed after a week of
  inactivity. There is no DCO sign-off.
- **Changelog.** A user-facing TypeScript change adds a Changesets fragment in
  `typescript/.changeset/`.
- **AI-assisted work** is accepted when a person has reviewed it; significant AI use is disclosed in
  the pull request.
- **Tooling** (pnpm 11.1.1, Turborepo, in `typescript/`). Each package builds with `tsup` (ESM and
  CJS), lints with `eslint` (JSDoc with `@param` and `@returns` on every function, method and class;
  member ordering; complexity and file-size limits), formats with `prettier` (double quotes, width
  100) and tests with `vitest --coverage` (70 % thresholds). CI also runs `pnpm verify:exports`.

## Pull request 1: the spec

- `specs/schemes/batch-settlement/scheme_batch_settlement_concordium.md`: a self-contained version
  of [`spec/scheme_batch_settlement_concordium.md`](../../spec/scheme_batch_settlement_concordium.md)
  (its section "Upstream proposal" lists the differences). It inlines the byte layouts and the
  `tab_bureau` interface the binding relies on, keeps only the x402 v2 forms, gives two golden
  vectors, and names OpenTab once, as the reference implementation.
- `specs/schemes/batch-settlement/scheme_batch_settlement.md`: a three-line amendment that names a
  **seller-underwritten** credit model in requirement 7, next to capital-backed and credit-backed
  with an intermediary. It can be dropped or split out if the maintainers prefer.

## Pull request 2: the mechanism

Upstream keeps each network's mechanisms in one package under `typescript/packages/mechanisms/`.
The port goes next to the Concordium exact binding, in `@x402/concordium`, with the subpath exports
`./batch-settlement`, `./batch-settlement/client`, `./batch-settlement/server` and
`./batch-settlement/facilitator`, as the EVM package has them. Each subpath exports its scheme class
as `BatchSettlementConcordiumScheme`.

| This repository | Upstream (`typescript/packages/mechanisms/concordium/`) |
|---|---|
| `src/constants.ts` | `src/batch-settlement/constants.ts` |
| `@opentab/codec` (the four messages, `SettleTabParams`, hashes) | `src/batch-settlement/codec.ts` |
| `src/types.ts` | `src/batch-settlement/types.ts`, with the `BureauViews` port |
| `src/client/scheme.ts`, with `@opentab/client` lanes and receipt checks | `src/batch-settlement/client/{scheme,lanes}.ts` |
| `src/server/scheme.ts`, `src/server/request.ts` | `src/batch-settlement/server/scheme.ts` |
| `@opentab/seller`'s `SellerEngine` and store | `src/batch-settlement/server/{ledger,store}.ts` |
| `src/facilitator/scheme.ts`, `src/facilitator/redeem.ts` | `src/batch-settlement/facilitator/{scheme,redeem}.ts` |
| `src/facilitator/local.ts`, `test/tabgate.test.ts` | not ported (a deployment convenience; OpenTab's tab-gate) |
| `spec/vectors/{VoucherV1,ReceiptV1,CloseVoucherV1,CloseAckV1}.json` | `test/unit/batch-settlement/vectors/` |

Upstream packages depend only on `@x402/core` and the chain SDK, so the port does not import the
OpenTab packages. The OpenTab parts become ports, with OpenTab's packages as one implementation:

| Port | Role | Here |
|---|---|---|
| `BureauViews` | `tabOf`, `lineOf`, `check_spend` | `@opentab/seller`'s `GrpcBureauReader` and `SpendGate` |
| `VoucherSigner` (client) | signs vouchers, persists lane positions, resyncs lanes | keyd's buyer signer |
| `VoucherStore`, `ReceiptSigner` (server) | the seller's store of admitted vouchers and its session key | `SellerStore`, keyd's seller signer |
| `BatchSettlementRedeemer` (facilitator) | co-signs, submits and waits for a redemption | the facilitator's `POST /redeem` |

What differs from this package:

- **The verification rules live in the mechanism.** `BatchSettlementLedger` implements rules 2 to
  12 over the ports, so reviewers see the checks that move value. Its store has no process epochs:
  an in-flight claim is released by the 120 s pending timeout only. `InMemoryVoucherStore` is for
  tests and single-process sellers.
- **Client recovery is explicit.** A blocked lane waits for `resync(tabId, laneReceipts)` with a
  seller-signed snapshot, and `settle(tabId, settle)` runs the deployment's settlement with no
  request in flight. Here `@opentab/client`'s `Tab` fetches the snapshot and settles itself.
- **No new dependencies.** SHA-256 comes from `@concordium/web-sdk`, ed25519 verification from
  WebCrypto (Node 22 and current browsers), and wire parsing is hand-written instead of zod. The
  client still needs `node:async_hooks` for its request scope.
- **The x402 v2 forms only**: the bare-receipt `PAYMENT-RESPONSE`, the compact `PAYMENT-SIGNATURE`
  and tab-gate's `extensions["ccd-tab/v1"].corrective` are not ported.
- The default request reader handles requests without a body; a route with a body passes
  `requestOf`. Here `honoCallRequest` reads `@x402/hono`'s context.

The port's 50 tests cover the golden vectors, the facilitator's voucher and redemption checks (with
real web-sdk transactions), and the flows through `x402Client` and `x402ResourceServer`: payment,
request binding, replay, dynamic pricing, a failed handler, the corrective 402, rewind after a
refusal, past due, over limit, resync and settlement.

## Interface gaps worth raising upstream

These are handled in the mechanism today (see the README, "Fit with the x402 interfaces"). Each
would be a small, separate core change:

- `PaymentPayloadContext` could carry a request descriptor (method, URL, body digest) for schemes
  whose commitment binds the request. Today the binding needs an `AsyncLocalStorage` scope, which
  also keeps the client off browsers.
- `onPaymentResponse` could receive the response body, or its digest, so a client hook can verify
  a receipt that binds the response.
- `HTTPAdapter` could offer the raw request body. `getBody()` parses it.
- A `skipHandler` directive could carry raw bytes. Today a replay re-serializes the body.
- The framework middlewares could echo a cancel settlement's `PAYMENT-RESPONSE` in the
  `authorization` flow too, so the buyer sees the zero-charge receipt of a failed handler.

## Open points for the binding

- **`PAYMENT-RESPONSE` form.** tab-gate sends the bare receipt object; the x402 path sends a
  `SettleResponse` with the receipt in `extra`. Upstream expects the latter, and ccd-tab should move
  tab-gate to it.
- **Compact `PAYMENT-SIGNATURE`.** `@opentab/client` sends `scheme` and `network` instead of
  `accepted`. `x402ResourceServer` cannot match it.
- **Error codes.** The EVM and SVM bindings prefix codes (`invalid_batch_settlement_evm_*`). This
  binding uses tab-gate's bare codes; prefixing them would need a ccd-tab change.
- **Redemption encoding.** The exact binding carries its transaction as JSON
  (`signedTransaction`); this binding carries the hex of the serialized version 1 transaction, as
  the facilitator's `/redeem` takes it.
- **Facilitator `/supported`.** OpenTab's facilitator lists only `exact`. A resource server needs
  some facilitator to advertise `batch-settlement` (a local one, in this package's examples).
