# @opentab/x402-batch-settlement-concordium

The x402 `batch-settlement` scheme on Concordium. The spec is
[`spec/scheme_batch_settlement_concordium.md`](../../spec/scheme_batch_settlement_concordium.md),
and the bytes are those of [`spec/ccd-tab-v1.md`](../../spec/ccd-tab-v1.md).

This package implements the three scheme interfaces of `@x402/core` 2.31.0 for scheme
`batch-settlement` on `ccd:4221332d34e1694168c2a0c0b3fd0f27`. Mainnet,
`ccd:9dd9ca4d19e9393877d2c44b70f89acb`, has the same CAIP-2 form, but `tab_bureau` is not
deployed there. The schemes reuse the OpenTab packages:

| x402 role | Class | Delegates to |
|---|---|---|
| `SchemeNetworkClient` | `BatchSettlementConcordiumClientScheme` | @opentab/client: lanes, receipt and snapshot checks, `Tab.resync`, `Tab.settle`. Voucher signing goes through keyd. |
| `SchemeNetworkServer` | `BatchSettlementConcordiumServerScheme` | @opentab/seller: `SellerEngine.begin` and `complete` (all voucher checks, idempotency, receipts) and `batchSettlementRequirement` |
| `SchemeNetworkFacilitator` | `BatchSettlementConcordiumFacilitatorScheme` | @opentab/seller's `SpendGate` and `parseTabPayment` for voucher checks; the facilitator's `/redeem` (`services/facilitator/API.md`) for redemption |

Imports are `@opentab/x402-batch-settlement-concordium`, or the subpaths `/client`, `/server` and
`/facilitator`, which also export the class as `BatchSettlementConcordiumScheme`.

[`UPSTREAM.md`](UPSTREAM.md) describes the port to `@x402/concordium` in the x402 repository: the
same schemes over ports instead of the OpenTab packages, and the self-contained spec.

## Buyer

```ts
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { OpenTabClient } from '@opentab/client';
import { BatchSettlementConcordiumClientScheme, preferBatchSettlement } from '@opentab/x402-batch-settlement-concordium';

const opentab = new OpenTabClient({ genesis, bureau, buyerToken, lineId, signer, wallet, chain, facilitator, handshakeChain });
const { tab } = await opentab.openTab({ url, sellerToken, payTo, limit, cycleMs, maxLanes: 16, maxPricePerCall });

const scheme = new BatchSettlementConcordiumClientScheme({ genesis, bureau, signer });   // keyd's buyer signer
scheme.addTab(tab, { origin: 'https://api.seller.example', maxPricePerCall: 5_000n });
const client = new x402Client()
  .register('ccd:4221332d34e1694168c2a0c0b3fd0f27', scheme)
  .registerPolicy(preferBatchSettlement)            // a voucher before an exact payment
  .setSpendControls({ allowedAssets: [{ network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', asset: 'CCD', maxAmountPerPayment: '5000' }] });

const pay = scheme.bindFetch(wrapFetchWithPayment(fetch, client));
const res = await pay('https://api.seller.example/v1/quote');   // one voucher, no chain transaction
await scheme.settle(tab);                                        // once per cycle: one sponsored settleTab
```

- CCD is not one of x402's USD-pegged default assets, so `spendControls` must allow it. Its
  `maxAmountPerPayment` caps each voucher's `max_price`, and so does `maxPricePerCall` on `addTab`.
- `bindFetch` is required. A voucher binds its request (`request_hash`), and a lane moves on only
  after its receipt checks out against the exact response bytes. The x402 client interface carries
  neither the request nor the response body (see [Fit](#fit-with-the-x402-interfaces)).
- If the seller holds a voucher whose outcome the buyer does not know, that lane is blocked and
  the next call resyncs it from the seller's signed snapshot (`GET /tab/:id`, through
  `Tab.resync`). Examples are a handler failure after verification, a lost response, or a bad
  receipt. A corrective `402 lane_out_of_sync` resyncs the lane and returns `{ recovered: true }`,
  so `@x402/fetch` retries once. As with `Tab`, a lane moves only on a snapshot receipt sent with
  the buyer-signed voucher it answers, never back to an older receipt, and receipts verify under
  the seller's current key after a key rotation (`Tab.sellerKeysFor`). A `409
  response_not_retained` replay is refused (`bad_receipt`): the scheme sends each voucher once.
- `scheme.settle(tab)` waits for calls in flight and holds new ones. It then resyncs the `Tab` and
  runs `tab.settle()`: `CloseVoucherV1`, the seller's `CloseAckV1`, and one sponsored `settleTab`
  through `/redeem`. Once keyd has signed the close of a cycle, it signs no more vouchers in that
  cycle.
- To redeem through an x402 facilitator instead of `/redeem` directly, give `OpenTabClient` a
  `FacilitatorPort` whose `redeem` is `x402Redeemer({ facilitator, network, bureau, chain }).redeem`.

## Seller

```ts
import { Hono } from 'hono';
import { x402Facilitator } from '@x402/core/facilitator';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { paymentMiddleware, setSettlementOverrides } from '@x402/hono';
import { ExactConcordiumScheme } from '@x402/concordium/exact/server';
import { createSellerRuntime, GrpcBureauReader, tabCloseHandler, tabStatusHandler } from '@opentab/seller';
import {
  BatchSettlementConcordiumFacilitatorScheme,
  BatchSettlementConcordiumServerScheme,
  localFacilitatorClient,
} from '@opentab/x402-batch-settlement-concordium';

const rt = createSellerRuntime({ config: { genesis, bureau, sellerToken }, signer, grpc, storePath, facilitatorUrl });
// The OpenTab facilitator's /supported lists `exact` only, so the batch-settlement kind comes from a local one.
const batch = new x402Facilitator().register(network,
  new BatchSettlementConcordiumFacilitatorScheme({ genesis, bureau, views: new GrpcBureauReader(grpc, bureau) }));
const server = new x402ResourceServer([localFacilitatorClient(batch), new HTTPFacilitatorClient({ url: FACILITATOR_URL })])
  .register(network, new BatchSettlementConcordiumServerScheme({ engine: rt.engine, termsUrl }))
  .register(network, new ExactConcordiumScheme());

const app = new Hono();
app.get('/tab/:id', tabStatusHandler(rt.engine));            // lane snapshots for resyncs
app.post('/tab/:id/close', tabCloseHandler(rt.engine));      // CloseAckV1
app.use(paymentMiddleware({
  'GET /v1/quote': { accepts: [
    { scheme: 'exact', network, payTo: agentWallet, price: { amount: '50000', asset: 'CCD' }, extra: { sellerToken: '77' } },
    { scheme: 'batch-settlement', network, payTo: agentWallet, price: { amount: '1000', asset: 'CCD' }, maxTimeoutSeconds: 60 },
  ] },
}, server));
app.get('/v1/quote', (c) => { setSettlementOverrides(c, { amount: '400' }); return c.json({ quote: 42 }); });   // optional: charge less
```

- The per-call work happens in the scheme's hooks, which return x402 `skip` results, as the
  upstream EVM binding does for locally verified vouchers. `onBeforeVerify` runs `engine.begin`.
  `onAfterVerify` lets a replayed voucher skip the handler. `onBeforeSettle` runs
  `engine.complete`, which signs the receipt over the response bytes. `settleOnCancel` gives a
  failed handler a zero-charge receipt. No facilitator call and no chain transaction happen per
  call.
- The accept is built with `@opentab/seller`'s `batchSettlementRequirement`, so it matches
  tab-gate's byte for byte. `PAYMENT-RESPONSE` is an x402 `SettleResponse` with
  `transaction: ""`, and the receipt object `{ commitmentId, charged, receipt, sig }` in `extra`.
- Dynamic pricing uses x402's own `Settlement-Overrides`: the receipt charges the overridden
  amount, which may not exceed the route price.
- Some facilitator must advertise the kind in `/supported`, because `x402ResourceServer`
  requires it. It is never called per call.
- The raw request body is read through `requestOf`. The default reads it from `@x402/hono`'s
  adapter and leaves it readable for the route. Other frameworks pass their own reader.

## Facilitator

```ts
import { x402Facilitator } from '@x402/core/facilitator';
import { HttpFacilitator } from '@opentab/client';
import { GrpcBureauReader } from '@opentab/seller';
import { BatchSettlementConcordiumFacilitatorScheme } from '@opentab/x402-batch-settlement-concordium';

const facilitator = new x402Facilitator().register(network, new BatchSettlementConcordiumFacilitatorScheme({
  genesis, bureau,
  views: new GrpcBureauReader(grpc, bureau),                     // @opentab/seller
  redeem: new HttpFacilitator({ baseUrl: OPENTAB_FACILITATOR }), // POST /redeem
  signers: [sponsorAddress],
}));
```

- `verify` of a voucher runs the checks that need no seller receipts: domain, freshness (at most
  120 s old and at most 15 s ahead, `maxClockSkewMs` and `maxFutureSkewMs`, as the seller's), the
  tab and lane, the signature against the line's pinned session key, issued_at before the tab's
  `close_requested_at` and the line's `valid_until`, `max_price`, and `check_spend`. A valid
  answer is not admission.
- The client scheme dates each voucher at least 1 ms after the last one it signed on that lane,
  because keyd signs a lane's vouchers only in strictly increasing `issued_at`.
- `settle` refuses vouchers (`invalid_payload_type`): value moves at redemption. It settles
  `{ type: "redeem", tabId, transaction }`. It checks the sponsored `settleTab` (entrypoint,
  bureau, a sponsor that is one of `signers`, tab, the amount due, `payTo` = the snapshot seller
  wallet) and forwards it to `/redeem`. With no `signers` it refuses every redemption
  (`not_sponsored`), and with no `views` too (`views_unavailable`): `payTo` and the amount due are
  checked against the tab, never skipped.
  A `504 finalization_timeout` becomes x402's non-terminal `settlement_pending`.
- `localFacilitatorClient(facilitator)` runs it in-process as a `FacilitatorClient`.

## Interoperability

| Payer, payee | Works |
|---|---|
| this client scheme with tab-gate (`@opentab/seller` middleware) | yes: tab-gate reads the x402 v2 `PAYMENT-SIGNATURE`; the scheme reads tab-gate's bare receipt `PAYMENT-RESPONSE` |
| this client scheme with this server scheme | yes |
| `@opentab/client` `Tab.fetch` with tab-gate | yes (existing) |
| `@opentab/client` `Tab.fetch` with this server scheme | **no**: `Tab.fetch` sends the compact header without `accepted`, which `x402ResourceServer` cannot match, and reads only the bare receipt form |

## Fit with the x402 interfaces

The binding needs some things the `@x402/core` 2.31.0 interfaces do not carry. Here is how this
package handles each:

| Gap | What this package does |
|---|---|
| `SchemeNetworkClient.createPaymentPayload` gets no request, but `request_hash` binds the method, path and body | `bindFetch` opens an `AsyncLocalStorage` request scope around the x402 fetch, and `createPaymentPayload` reads it. Without the scope it throws `unbound_request`. |
| `onPaymentResponse` gets no response body, but a receipt binds `response_hash` | `bindFetch` checks the receipt once the response arrives. The hook only handles the corrective 402. |
| `HTTPAdapter.getBody()` returns parsed JSON, but `request_hash` needs the raw bytes | `requestOf`; the default reads `@x402/hono`'s Hono context (an implementation detail of `HonoAdapter`). |
| Facilitator `verify` and `settle` get no transport context, and only the seller's store can decide a voucher | Verification and receipts run in the resource server scheme's hooks (`skip`). The facilitator scheme does stateless checks and redemption. |
| A `skipHandler` replay re-serializes the stored body (`c.json`) | The stored body is replayed only when re-serializing reproduces its bytes. Otherwise `extra.retained: false`, and the client checks the receipt without the body. |
| `@x402/hono` does not echo a cancel settlement for the `authorization` flow | A failed handler still gets a zero-charge receipt (`settleOnCancel`), but the buyer does not see it. The buyer treats the lane as unknown and resyncs it before reuse. |
| Every verification refusal becomes a 402 | The client rewinds after a 402, except for `voucher_in_flight`, which the seller holds. |
| x402's default spend controls know USD stablecoins only | Allow `CCD` explicitly in `spendControls`. |

## Run

```sh
pnpm --dir packages/x402-batch-settlement-concordium exec vitest run
pnpm --dir packages/x402-batch-settlement-concordium typecheck
```

## Mocked vs live

The tests use the real classes: @x402/core's `x402Client`, `x402ResourceServer` (behind
`@x402/hono`) and `x402Facilitator`, plus `@x402/fetch`, `@x402/concordium`'s exact server
scheme, @opentab/seller's engine with an in-memory SQLite store, @opentab/client's `Tab` and
`SponsoredSender`, and in-process keyd signers (`createLocalSigners`). The tab-gate test runs the
real `createTabGate` app. Faked, as in `e2e/local`: the `tab_bureau` views and `settleTab`
(`FakeBureau`), `/redeem` (`FakeRedeem`), and the exact facilitator. Keys and accounts are
TEST-ONLY, derived from public labels. Nothing talks to a chain.

`test/tabgate.test.ts` also checks every `<!-- wire: … -->` JSON example in the spec against what
tab-gate, `@opentab/client`, the x402 SDK path and the facilitator actually send: key order,
nesting, JSON types and literal values.

A live run needs funded testnet accounts, a deployed `tab_bureau`, a registered seller, an open
line and tab, and the facilitator's `/redeem`.
