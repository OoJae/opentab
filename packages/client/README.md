# @opentab/client

The buyer SDK of ccd-tab/v1. A buyer agent uses it to:

- read a seller's 402 offer (`discover`);
- open a tab: the mutual handshake (`@opentab/handshake`), then a sponsored `tab_bureau.openTab` sent
  by its own wallet through the facilitator (`openTab`);
- pay calls with `VoucherV1` on up to 16 lanes, with zero chain transactions per call (`tab.fetch`);
- settle once per cycle: `CloseVoucherV1`, the seller's `CloseAckV1`, and a sponsored `settleTab`
  that attaches exactly the amount due (`tab.settle`);
- pay one-off calls with x402 `exact` (one sponsored CCD transfer) when it holds no tab with the
  seller (`client.fetch`, `client.payExact`).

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
// A route that takes only POST: client.discover(url, { method: 'POST' }) asks with `{}`.
const { tab, limit } = await client.openTab({ url: 'https://api.seller.example', sellerToken: offer.sellerToken,
  payTo: offer.payTo, limit: 50_000_000n, cycleMs: 86_400_000n, maxLanes: 16, maxPricePerCall: offer.maxPricePerCall });
// `limit` is what the tab got: at most 50 CCD, at most the room the line leaves for this seller.

const res = await tab.fetch('https://api.seller.example/v1/quote?i=1');   // pays with a voucher
const ask = await tab.priced(3_000_000n)('https://api.seller.example/v1/ask', { method: 'POST', body });  // this call's own max_price
const settled = await tab.settle();                                        // the previous cycle; null when nothing is due
await tab.settle({ through: 'current' });                                  // everything, before closing the tab
tab.status();                                                              // receipted, settled, outstanding, lanes
await tab.resync();                                                        // GET /tab/:id, signed by the line key
const resumed = await client.attach(tabId, { url, maxPricePerCall });      // after a restart
```

- **`openTab`'s `limit` is a maximum.** Before it contacts the seller, `openTab` reads the line
  (`lineOf`), the seller record (`sellerOf`), the line's standing and each of the line's open tabs
  (`tabOf`), and computes the room `tab_bureau.openTab` leaves (`planOpenTab`, the contract's
  arithmetic through codec's `tabLimitBounds`): at most the seller policy's `max_tab_limit`, the
  line's `per_seller_max` and its headroom (`line_limit` less `open_total`), and `per_seller_max`
  less the limits of the line's open tabs **with the same seller owner or the same seller token**.
  Sellers with the same owner (two agents registered by one account) therefore share a line's
  per-seller room: with 20 CCD open with one of them and `per_seller_max` 25 CCD, a tab with the
  other gets at most 5 CCD. The tab opens at the smaller of `limit` and the room, and
  `OpenedTab.limit` (and `tab.view.limit`) says what it got, `OpenedTab.bounds` how it was bounded.
  When the room is under `minLimit` (default `maxPricePerCall`, room for one call; pass `limit` to
  require all of it) it throws `ClientError` `no_room` before the handshake; the message and
  `details` name the room, each bound and every open tab counted against the seller. The same reads
  refuse, before the handshake too, what the dry run would reject anyway: `line_full` (32 open
  tabs), `cycle_out_of_range` (the contract's, the seller policy's and the line's cycle bounds),
  `daily_budget_exhausted` (the seller's `max_new_tabs_per_day`), `lanes_out_of_range` (1 to 16;
  the bureau's `Config.max_lanes` is not read, so a lower one still fails at the dry run,
  `LaneOutOfRange`), `tier_too_low` and `standing_too_low` (the handshake's `checkTerms`). These
  codes come from the buyer's own reads, not from the seller: a `ClientError` with no `remote`
  answer. A read that fails is
  `chain_unavailable`; a missing line or seller record `line_not_found` or `seller_not_registered`.
  The room is read seconds before `openTab` is sent, so a tab opened in between can still make the
  dry run fail `dry_run_failed`, whose message and `details.bureauError` carry the bureau error name
  (`OverLimit`, `DailyBudget`, ...).
- **The handshake binding** (spec §5.1). `openTab` dials the HTTP binding,
  `<origin>/.well-known/ccd-tab/handshake`, unless the seller's card (read through the `cards` P1
  option) declares the A2A binding alone (`handshakeBindings: ["a2a"]` in its `urn:ccd-tab:v1`
  params): then it sends the hello as an A2A `SendMessage` to the card's JSON-RPC endpoint on the
  seller's origin. Set `handshakeBinding: 'a2a'` to always use A2A (at the card's endpoint on that
  origin, else `<origin>/a2a/v1`), or `'http'` to never. Either binding dials only the origin of
  the URL given to `openTab`: an A2A endpoint the card names on another host is never dialled.
  Unless `'http'`, the card and the seller's badge check are read as soon as the room check above
  passes, alongside the terms, and the handshake takes its URL as a promise of the card's answer,
  so its chain reads start without waiting for the card; its own checks reuse both reads and
  report their failures. Transports: `handshakeTransport` (HTTP) and `a2aHandshakeTransport`
  (A2A), both https only by default. `OpenedTab.handshakeBinding` says which ran.
- **`Tab.fetch`** takes the lowest free lane, asks keyd to sign the voucher that continues the lane's
  last verified receipt (keyd enforces `seq = last + 1`, the on-chain limit above `settled_total`
  and the cycle budget, and persists the lane first), sends it in `PAYMENT-SIGNATURE`, and checks
  the `PAYMENT-RESPONSE` receipt (domain, position, commitment, `charged ≤ max_price`, cumulative,
  `response_hash` over the exact body bytes, the tab's seller key) before the lane moves on.
  Requests carry `accept-encoding: identity` because the receipt hashes the bytes as received.
- **`Tab.priced(maxPrice)`** is `Tab.fetch` with vouchers that authorize `maxPrice`, at most the
  tab's `maxPricePerCall` (a higher one throws a `RangeError`), instead of that maximum: for a
  seller whose routes (or MCP tools) cost different amounts, so a cheap call never authorizes, and
  keyd never reserves against the limit and cycle budget, the dearest price. A voucher under the
  route's price is refused `402 max_price_too_low` (nothing is charged, the lane is rewound).
- **Refusals.** A corrective `402 lane_out_of_sync` is checked, keyd's lane is resynced from it and
  the call is retried once. A `409 voucher_in_flight` means the seller holds the voucher and will
  receipt it, so the same voucher is resent (`inFlightRetries`, default 5, from `inFlightDelayMs`
  250 ms, doubling) until the seller replays its receipt; keyd is never rewound past it, and a lane
  still in flight after the retries is blocked until `tab.resync()` picks up the receipt. Any other
  refusal (403 `past_due`, `owner_defaulted`, 503 `chain_unavailable`, ...) is returned to the
  caller after keyd's lane is rewound to the last verified receipt.
- **A lane refused before its first receipt is never stuck.** There is no receipt to rewind to, so
  the next call simply signs seq 1 again (`acked_cumulative` 0); keyd allows that while the lane's
  seq-1 voucher has no receipt. If the seller had served the first voucher after all, the re-signed
  one meets a corrective with that receipt, keyd accepts it (it remembers the voucher it replaced)
  and the call goes on at seq 2. Nothing is charged twice: the seller holds one voucher per lane
  position and charges each commitment once, and a seq-1 voucher proves no debt. The same holds
  for a stale call the seller closes with a zero-charge receipt after the buyer re-signed its
  position. Only a lane answered with an unusable receipt is blocked until `tab.resync()`; with no
  usable lane left calls fail `no_usable_lane`. Each voucher on a lane gets a later `issued_at`
  than the one before, so no two vouchers are ever alike.
- **`Tab.settle(opts?)`** settles one cycle at a time and verifies the ack against the contract's
  rebuilt `closeAckFor(close)`, then redeems through `SponsoredSender` (one worker per payer;
  rebuild on `nonce_mismatch`, resend the same transaction on `finalization_timeout`, reconcile a
  lost answer: below). A seller that gives no ack does not block the payment (`acked: false`).
  `through`:
  - `previous` (the default from cycle 1 on): the finished cycles. The close names the previous
    cycle and states every lane at its last receipt *of that cycle*; calls go on meanwhile (it only
    waits for calls that started before the current cycle) and afterwards.
  - `current`: everything receipted, naming the current cycle (a final settlement before closing
    the tab). It holds new calls while it runs, and keyd then refuses vouchers until the next cycle.
  - `auto` (default): `previous`, except in cycle 0, which has no finished cycle: there it is
    `current` (every cycle-0 settlement is OnTime). An agent that calls without pause from the start
    should pass `previous`.
  A close mismatch (`409`) resyncs only lanes on which the seller is ahead, then closes once more.
- **A lost answer** (`facilitator_unreachable`, or a 502/503/504 that did not come from the
  facilitator, as a proxy answers while it restarts) leaves the outcome open: the facilitator may
  have sent the transaction before it stopped. `SponsoredSender` then reads the wallet's next nonce
  on chain and sends the same signed transaction again, up to `reconcile.attempts` times (default
  10, waits of 1 s doubling to 15 s, about 105 s in all; no resend starts after
  `reconcile.budgetMs`, 180 s). The facilitator keys the request by that
  transaction (`sponsoredRequestKey`: SHA-256 of its block item, kind byte included) and records
  the co-signed transaction's hash before sending it, so a restarted facilitator answers the resent
  request from its ledger with the transaction on chain; the chain takes the nonce once, so nothing
  is sent twice. Without an answer it reports what the chain shows: `not_submitted` (the nonce is
  unused and the transaction expired: nothing was paid, settle again), `submitted_unconfirmed` (the
  nonce is used: the transaction was taken, its hash and outcome are not known yet) or
  `facilitator_unreachable` (not on chain yet, still valid). Each carries `requestKey`, `nonce`,
  `expiry` and `chain`. In the last two cases the tab keeps the redemption, and the next
  `settle()` sends it again first and returns its `Settlement` (or settles anew when that
  transaction never executed: `not_submitted`, or the facilitator has no record of it and answers
  `nonce_mismatch` or `transaction_expired`). The buyer cannot look the
  transaction up by hash itself: the hash on chain covers the sponsor's signature, which only the
  facilitator makes.
- **`Tab.resync`** reads `GET /tab/:id` with `CCD-TAB-AUTH`: a TabStatusRequestV1 for this tab,
  signed by keyd's `signStatusRequest` with the line key (tab-gate answers anyone else `401`). Lane
  snapshot entries carry the voucher each receipt answers; the client checks its hash and its own
  signature on it and dates the call by its `issued_at`.
- Errors are `ClientError { code, status, details }`; keyd refusals arrive as keyd's `KeydError`.

### Cycles: calling continuously and settling on time

A call belongs to the cycle of its voucher's `issued_at`. That is the instant `reportDefault`
judges evidence by (spec §3.7: vouchers issued up to the end of the reported cycle), it is signed by
the buyer, and keyd, the client and the seller all use it, so they agree on every cycle boundary.

The fix to "the close names the cycle of the latest receipt and keyd then refuses every voucher until
the next cycle": inside the grace period after cycle `c` ends, `settle()` names cycle `c` (the
previous one) and states each lane at the last receipt of a voucher issued before `end(c)`. That is
exactly what `settleTab` accepts (spec §2.6, §3.7: the current cycle or the one before it, each
lane at least its recorded `seq` and cumulative, `total` the sum of stated or recorded values) and
exactly what the seller acks (tab-gate acks a close of `c` only when it states its receipts of
`c`). keyd's rule that vouchers of a closed cycle are refused then only bites cycle `c`, which is
over, so calls in cycle `c + 1` go on before, during and after the settlement. The settlement lands
inside `grace_ms` of the cycle start, which is what the contract records as OnTime, and the
cumulative it settles covers every voucher of cycle `c`, so the seller can never prove a default for
it.

## One-off purchases (x402 `exact`)

```ts
const res = await client.fetch('https://api.seller.example/v1/quote?i=1');  // the tab with that seller, else exact
const { response, payment } = await client.payExact(url);                  // exact, even with a tab open
payment?.paymentId;      // the payment-identifier the payment named
payment?.settlement;     // the seller's PAYMENT-RESPONSE (the facilitator's SettleResponse)
client.tabAt(url);       // the tab opened or attached with that origin, if any
```

- **`client.fetch`** uses the tab this client opened (`openTab`) or attached (`attach`) with the
  request's origin. With no tab there it pays with `exact`; that is also the only way to pay a
  seller whose 402 offers only `exact`. A seller whose 402 offers no `exact` accept on this network
  answers `no_exact_offer` (status 402): open a tab instead.
- **`client.payExact`** sends the request unpaid; on a 402 it pays one `exact` accept and sends the
  request again with `PAYMENT-SIGNATURE`. A non-402 answer is returned with `payment: null`. The
  seller's answer to the paid request is returned as is (a refusal included); `payment.settlement`
  is its decoded `PAYMENT-RESPONSE`.
- The payment is built by `@x402/core`'s `x402Client` with `@x402/concordium` 2.31.0's
  `ExactConcordiumScheme` (`ExactPayer` in `src/exact.ts`):
  - **CCD only.** `spendControls.allowedAssets` is `[CCD]` capped at `maxExactAmount` per payment
    (default 25 CCD), and a policy drops every other asset, because x402's default Concordium
    asset (USDR, a PLT) would otherwise pass. Anything else fails `exact_not_allowed` before
    anything is signed or sent.
  - **payment-identifier.** Every payment names a fresh `@x402/extensions` payment id
    (`extensions["payment-identifier"].info.id`; `paymentId` overrides the generator). The
    facilitator requires it and is idempotent on it.
  - **Signing.** The scheme builds the sponsored transfer (sponsor = the accept's
    `extra.feePayer`); the client checks it is exactly the CCD transfer of the accept's amount to
    its `payTo`, sponsored by `feePayer`, and the buyer wallet's `AccountTxSigner` signs it as
    sender (so ccd-signer sees the whole transaction). The facilitator's sponsor pays the fee.
  - **Nonces.** The scheme reads the wallet nonce through the client's `ClientChain` instead of
    opening its own gRPC connection, and each exact payment runs in the wallet's `SponsoredSender`
    queue, after its earlier `openTab`/`settleTab` and before later ones, so nonces never race.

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
facilitator. `test/exact.test.ts` runs `exact` purchases against the real `services/tab-gate` (full
mode, with an exact offer) and the real `services/facilitator` over a PGlite ledger and an in-memory
chain port that verifies every sender and sponsor signature and nonce. `e2e/local` runs the client
against the real tab-gate, facilitator and keyd daemon over HTTP and a Unix socket; its chaos suite
stops the facilitator in the middle of a redemption and the client's reconciliation gets the
settlement from the restarted one (LOCAL SIMULATION). Nothing here talks to a chain.

## Needs funded testnet accounts

- `openTab` and `settleTab` through the live facilitator: a funded buyer wallet W (its own nonce,
  sponsored), a registered seller, an open line and bound session keys.
- `GrpcClientChain.dryRun` against the deployed bureau with W as invoker.
- An x402 `exact` CCD payment through the live facilitator: a funded buyer wallet W (single key; the
  scheme builds one sender signature) and a seller whose agentWallet is the 402's `payTo`.
