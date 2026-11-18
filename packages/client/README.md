# @opentab/client

The buyer SDK of ccd-tab/v1. A buyer agent uses it to:

- read a seller's 402 offer (`discover`);
- open a tab: the mutual handshake (`@opentab/handshake`), then a sponsored `tab_bureau.openTab` sent
  by its own wallet through the facilitator (`openTab`);
- pay calls with `VoucherV1` on up to 16 lanes, with zero chain transactions per call (`tab.fetch`);
- settle once per cycle: `CloseVoucherV1`, the seller's `CloseAckV1`, and a sponsored `settleTab`
  that attaches exactly the amount due (`tab.settle`).

Every signature comes from keyd (`@opentab/keyd`): the buyer session key for vouchers, closes, the
hello and the agreement, and the wallet's `AccountTxSigner` for transactions.

## API

```ts
import { GrpcClientChain, HttpFacilitator, OpenTabClient } from '@opentab/client';
import { registryChain } from '@opentab/handshake';
import { KeydClient, KeyFileAccountSigner } from '@opentab/keyd';

const keyd = new KeydClient({ socketPath: process.env.KEYD_SOCKET! });
const client = new OpenTabClient({
  genesis, bureau, buyerToken, lineId,
  signer: keyd.buyer('buyer'),                        // the line's pinned session key
  wallet: await KeyFileAccountSigner.fromFile(path),  // or keyd's CcdSignerAccountSigner
  chain: new GrpcClientChain(grpc, { bureau }),
  facilitator: new HttpFacilitator({ baseUrl: FACILITATOR_URL }),
  handshakeChain: registryChain({ client: grpc, bureau }),
  cycleBudget: 5_000_000n,                            // optional, enforced by keyd
});

const offer = await client.discover('https://api.seller.example/v1/quote');
const { tab } = await client.openTab({ url: 'https://api.seller.example', sellerToken: offer.sellerToken,
  payTo: offer.payTo, limit: 50_000_000n, cycleMs: 86_400_000n, maxLanes: 16, maxPricePerCall: offer.maxPricePerCall });

const res = await tab.fetch('https://api.seller.example/v1/quote?i=1');   // pays with a voucher
const settled = await tab.settle();                                        // null when nothing is due
tab.status();                                                              // receipted, settled, outstanding, lanes
const resumed = await client.attach(tabId, { url, maxPricePerCall });      // after a restart
```

- **`Tab.fetch`** takes the lowest free lane, asks keyd to sign the voucher that continues the lane's
  last verified receipt (keyd enforces `seq = last + 1`, the on-chain limit above `settled_total`
  and the cycle budget, and persists the lane first), sends it in `PAYMENT-SIGNATURE`, and checks
  the `PAYMENT-RESPONSE` receipt (domain, position, commitment, `charged ≤ max_price`, cumulative,
  `response_hash` over the exact body bytes, the tab's seller key) before the lane moves on.
  Requests carry `accept-encoding: identity` because the receipt hashes the bytes as received.
- **Refusals.** A corrective `402 lane_out_of_sync` is checked, keyd's lane is resynced from it and
  the call is retried once. A `409 voucher_in_flight` means the seller holds the voucher and will
  receipt it, so the same voucher is resent (`inFlightRetries`, default 5, from `inFlightDelayMs`
  250 ms, doubling) until the seller replays its receipt; keyd is never rewound past it, and a lane
  still in flight after the retries is blocked until `tab.resync()` picks up the receipt. Any other
  refusal (403 `past_due`, `owner_defaulted`, ...) is returned
  to the caller after keyd's lane is rewound to the last verified receipt. A lane that cannot be
  rewound (refused before its first receipt, or answered with an unusable receipt) is blocked until
  `tab.resync()` reads the seller's snapshot; with no usable lane left calls fail `no_usable_lane`.
- **`Tab.settle`** waits for calls in flight and holds new ones, states every lane ahead of its
  on-chain record, names the cycle of its latest receipt (the previous cycle when every receipt is
  from it, so calls go on in the current one), verifies the ack against the contract's rebuilt
  `closeAckFor(close)`, and redeems through `SponsoredSender` (one worker per payer; rebuild on
  `nonce_mismatch`, resend the same transaction on `finalization_timeout`). A seller that gives no
  ack does not block the payment (`acked: false`).
- Errors are `ClientError { code, status, details }`; keyd refusals arrive as keyd's `KeydError`.

## Ports

`ClientChain` (tabOf, lineOf, nextNonce, dryRun) and `FacilitatorPort` (supported, submit, redeem).
`GrpcClientChain` implements the first over web-sdk 12 gRPC; `HttpFacilitator` the second over
services/facilitator/API.md. The handshake takes `HandshakeChain` (`registryChain` from
`@opentab/handshake`).

## Run

```sh
rtk proxy pnpm --dir packages/client exec vitest run
pnpm --dir packages/client typecheck
```

## Mocked vs live

The unit tests use real keyd in-process signers, a scriptable fake seller, a fake chain and a fake
facilitator. `e2e/local` runs the client against the real tab-gate, facilitator and keyd daemon
over HTTP and a Unix socket. Nothing here talks to a chain.

## Needs funded testnet accounts

- `openTab` and `settleTab` through the live facilitator: a funded buyer wallet W (its own nonce,
  sponsored), a registered seller, an open line and bound session keys.
- `GrpcClientChain.dryRun` against the deployed bureau with W as invoker.
- x402 `exact` (`ExactConcordiumScheme`) one-off payments are not implemented in this package yet.
