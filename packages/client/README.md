# @opentab/client

The buyer SDK of ccd-tab/v1. A buyer agent uses it to:

- read a seller's 402 offer (`discover`);
- open a tab: the mutual handshake (`@opentab/handshake`), then a sponsored `tab_bureau.openTab` sent
  by its own wallet through the facilitator (`openTab`);
- pay calls with `VoucherV1` on up to 16 lanes, with zero chain transactions per call (`tab.fetch`);
- settle once per cycle: `CloseVoucherV1`, the seller's `CloseAckV1`, and a sponsored `settleTab`
  that attaches exactly the amount due (`tab.settle`);
- pay one-off calls with x402 `exact` (one sponsored CCD transfer) when it holds no tab with the
  seller (`client.payExact`, or `client.fetch` for origins listed in `exactOrigins`).

Every signature comes from keyd (`@opentab/keyd`): the buyer session key for vouchers, closes, the
hello and the agreement, and the wallet's `AccountTxSigner` for transactions.

The buyer session key is the line's pinned key: an ed25519 key, or an EVM key (`eip155:<chain id>`
/ `secp256k1-compressed`, 33 bytes) that signs with EIP-191 `personal_sign` (spec §1.2). The client
takes the key id from keyd (`signer.keyId()`); the hello names an EVM key by `iss.sessionKeyId`, and
the buyer's own signatures it checks (the vouchers in a seller snapshot) verify under that key id in
its scheme. Seller keys and seller-signed messages (receipts, close acks) are ed25519.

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
  log: (level, message, fields) => console.error(level, message, fields),  // optional: recoveries it made
});

const offer = await client.discover('https://api.seller.example/v1/quote');
// A route that takes only POST: client.discover(url, { method: 'POST' }) asks with `{}`.
const { tab, limit } = await client.openTab({ url: 'https://api.seller.example', sellerToken: offer.sellerToken,
  payTo: offer.payTo, limit: 50_000_000n, cycleMs: 86_400_000n, maxLanes: 16,
  maxPricePerCall: 10_000n,                          // the buyer's own ceiling per call, never the seller's
  offeredPricePerCall: offer.maxPricePerCall });     // the seller's quote, checked against the ceiling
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
  answer. A seller may also keep its own daily cap of new tabs per line owner; it refuses the
  handshake itself, a `HandshakeError` `seller_rejected` whose `remote.code` is
  `daily_budget_exhausted` (a `429` with `Retry-After`). A read that fails is
  `chain_unavailable`; a missing line or seller record `line_not_found` or `seller_not_registered`.
  The room is read seconds before `openTab` is sent, so a tab opened in between can still make the
  dry run fail `dry_run_failed`, whose message and `details.bureauError` carry the bureau error name
  (`OverLimit`, `DailyBudget`, ...).
- **The buyer's own price caps.** `maxPricePerCall` is the buyer's ceiling on one call (each
  voucher's `max_price`), set by the buyer and never copied from the seller's offer; pass the
  offer's `maxPricePerCall` as `offeredPricePerCall`. `cycleBudget` (on the request, else on the
  client) caps Σ `max_price` over one cycle of the tab, and keyd enforces it; without one, the
  handshake is given the tab's limit as the budget and keyd bounds the tab by its limit alone. A
  seller quoting more than either cap is refused before the hello is sent: a `HandshakeError`
  `price_above_cap`. `attach` takes the same caps.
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
  position. A lane answered with an unusable receipt is blocked until `tab.resync()`; with no
  usable lane left calls fail `no_usable_lane`. Each voucher on a lane gets a later `issued_at`
  than the one before (also after a resync), so no two vouchers are ever alike.
- **A call that fails after keyd signed its voucher never jams its lane.** keyd then holds that
  voucher as the lane's pending one. When the answer breaks off (a reset or a timeout while the body
  is read) or a corrective `402` does not parse, the lane is blocked and resynced at once from the
  seller's signed snapshot (`GET /tab/:id`), so the next voucher continues what the seller holds; if
  the snapshot cannot be read or does not verify, the lane waits for `tab.resync()`. A corrective
  whose own snapshot does not verify is followed by the same `GET /tab/:id`, and the call is retried
  once when that puts the lane back. When keyd's own
  answer was lost (keyd committed the voucher, the client never got its signature) keyd refuses the
  next voucher at that position `seq_not_next`: the client puts keyd's lane back on its last
  verified receipt and signs once more. Each entry of a snapshot is checked on its own; one that
  does not verify blocks only its lane.
- **A `409 response_not_retained`** (a replay whose response the seller no longer keeps, carrying
  the original receipt) is accepted only on a resend of the same voucher bytes (after a lost answer
  or a `409 voucher_in_flight`). On a first send it is `bad_receipt`: it would charge for a response
  the buyer never got.
- **`Tab.settle(opts?)`** settles one cycle at a time and verifies the ack against the contract's
  rebuilt `closeAckFor(close)` and the key the contract checks it with, then redeems through
  `SponsoredSender` (one worker per payer; rebuild on `nonce_mismatch`, resend the same transaction
  on `finalization_timeout` and on the facilitator's `409 reservation_released` (nothing was sent),
  and after 60 s waits on its `409 request_in_progress` (a restarted facilitator leaves a request
  another process may still be sending for up to 2 minutes), within `reconcile.budgetMs`; reconcile
  a lost answer: below). The seller never holds the payment up
  (spec §2.7): any failure once the close is sent (no answer, a refusal, malformed JSON, a body over
  64 KiB, an ack or a snapshot that does not verify, `controlTimeoutMs` passing) means no ack, and
  the `settleTab` goes out with `ack_sig` empty, which the contract records as unacked
  (`acked: false`, `noAck` says why, `log` is told). It waits at most `drainTimeoutMs` (default
  30 s) for calls that started before the cycle it settles; past that it states each lane at its
  last verified receipt. `through`:
  - `previous` (the default from cycle 1 on): the finished cycles. The close names the previous
    cycle and states every lane at its last receipt *of that cycle*; calls go on meanwhile (it only
    waits for calls that started before the current cycle) and afterwards.
  - `current`: everything receipted, naming the current cycle (a final settlement before closing
    the tab). It holds new calls while it runs, and keyd then refuses vouchers until the next cycle.
  - `auto` (default): `previous`, except in cycle 0, which has no finished cycle: there it is
    `current` (every cycle-0 settlement is OnTime). An agent that calls without pause from the start
    should pass `previous`.
  A close mismatch (`409`) resyncs only lanes on which the seller is ahead, then closes once more.
  A settlement never pays more than the tab's `limit` above `settled_total` (`over_tab_limit`,
  nothing is signed): `settleTab` pays whatever the close states and has no cap of its own, and
  every honest call passed `check_spend` against that bound. keyd refuses such a close too.
- **After a restart** the tab no longer knows where each lane stood when a cycle ended. A lane that
  went on into the current cycle is then stated, in a close of the previous cycle, at the seller's
  receipt as of that cycle's end (`GET /tab/:id?cycle=<n>`, read once per settlement that needs it),
  taken only with the buyer-signed voucher it answers, dated in that cycle or before; a lane the
  seller has no receipt for by then is not stated. If that snapshot cannot be read or does not verify,
  `settle()` fails `cycle_tail_unknown` (nothing is signed or paid; settle again later) rather than
  guess. A keyd restored from a backup learns those receipts' dates the same way: when it refuses
  the close, the tab shows it each stated earlier receipt with its voucher and asks once more.
  - A lane the seller's `GET /tab/:id` lists but whose entry cannot be applied (no voucher, a
    signature that does not verify, keyd refusing it, for example a keyd older than this client)
    counts as unknown, not unused: `settle()` resyncs such lanes once from `GET /tab/:id` and
    otherwise fails `cycle_tail_unknown`. It never answers "nothing due" for them.
  - The seller's answers never block payment: when an entry's voucher is missing or does not
    verify, keyd (when it was not restored) is asked to take the receipt alone, which it does only
    for the receipt it already holds or the one answering its own last voucher. The lane then
    stands at keyd's head, undated: `settle({ through: 'current' })` pays from it, while a close of
    the previous cycle, which needs each lane's receipt as of that cycle's end, fails
    `cycle_tail_unknown` (with `details.undated`). Once half the grace period of the finished cycle
    has passed, `settle()` settles through the current cycle instead, so the finished cycle is paid
    in time (the tab then takes no voucher until the next cycle, as after any `current` close).
  - A lane never moves back to a receipt older than its head. `tab.resync()` keeps such a lane where
    it is; a corrective 402 or a failed call that points it back blocks the lane instead.
  - A cycle's tail read from `GET /tab/:id?cycle=<n>` is read again on each `settle()` until that
    cycle is settled on chain, and moves forward only, so a later honest snapshot still reaches
    keyd. A seller that keeps leaving receipts out of that snapshot can make the buyer state the
    cycle short; the buyer then pays less, never more.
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
- **A settleTab the facilitator refuses** (a `429` such as a used-up daily cap, a `503` of its own,
  or no answer after reconciliation while the chain shows the transaction not taken) is sent again
  unsponsored from the buyer wallet, which pays the fee: the same parameter and amount, at the nonce
  of the refused transaction and only while the chain shows that nonce unused, so at most one of
  the two can execute. It needs a chain port that can send (`ClientChain.sendSelfPaid`;
  `GrpcClientChain` can). The `Settlement` says `selfPaid: true` and `log` is told. It never
  follows `submitted_unconfirmed`, an answer naming the transaction the facilitator sent, or a
  refusal the contract gives. `selfPaidSettle: false` (`SponsoredSender` `selfPaid: false`) turns it
  off; if it fails, the facilitator's error is thrown with `details.selfPaid` saying why.
- **`Tab.resync`** reads `GET /tab/:id` with `CCD-TAB-AUTH`: a TabStatusRequestV1 for this tab,
  signed by keyd's `signStatusRequest` with the line key (tab-gate answers anyone else `401`). Lane
  snapshot entries carry the voucher each receipt answers. A lane moves only on a receipt that fits
  that voucher (`verifySnapshotVoucher`): the voucher hashes to the receipt's `voucher_hash`, sits at
  its tab, lane and seq, carries the buyer's own signature (under the line's key id, in its scheme),
  and the receipt charges at most its `max_price` on top of its `acked_cumulative`. A seller-signed
  receipt alone could claim any debt, so an entry without its voucher, or one that does not fit,
  blocks its lane. The voucher goes to
  keyd's `resyncLane` with the receipt (keyd requires it after a restore), and its `issued_at`
  dates the call.
- **After a keyd restore.** keyd refuses vouchers on lanes it lost track of (`lane_unsynced`) until
  they are resynced. `attach` (or `tab.resync()`) does that from the seller's snapshot; a tab that
  kept running resyncs the lane on the first such refusal and signs again.
- **Deadlines.** Tab calls, the close, `GET /tab/:id`, discover and the terms document each have a
  deadline over the request and reading its whole answer, not only between bytes, so a seller that
  trickles its answer cannot hold a tab or its settlement: `callTimeoutMs` (default 120 s) for a
  paid call with its resends, `controlTimeoutMs` (default 15 s) for the others. Past it the call
  fails `seller_timeout`. `HttpFacilitator`'s `timeoutMs` (default 90 s) covers its whole answer
  too. `client.fetch` without a tab and `payExact` return the seller's answer to the caller and set
  no deadline of their own: pass a `signal` in `init` to bound them.
- **Seller key rotation.** Receipts and snapshots verify under the key snapshotted at `openTab` and,
  after the seller re-registers with a new session key, under its current one (read with
  `sellerOf`, while the seller record still belongs to the tab's seller owner), as the contract's
  `seller_key_for` and keyd accept. The close ack must verify under the key the contract checks.
  `OpenTabClient` reads `sellerOf` through `handshakeChain`; a `Tab` built by hand takes
  `TabDeps.sellerOf`.
- **Seller URLs.** `discover`, the terms document, `openTab`, `attach`, `fetch` and `payExact` only
  dial https URLs without credentials whose host is not `localhost` or a private, link-local or
  loopback IP literal (`assertDialable` of `@opentab/handshake`); anything else fails
  `host_not_allowed` before any request. Host names are not resolved, so a deployment that dials
  untrusted names from a privileged network should also pin addresses in its `fetch`. Tests and
  local development set `allowPrivateHosts: true` (also on `TabDeps`).
- **An `openTab` never loses the tab it agreed.** Once the handshake has agreed the tab, any error
  carries `details.agreementHash` (hex) and `details.tabId` when the tab is known to be on chain.
  An `openTab` whose answer was lost (`submitted_unconfirmed`, `facilitator_unreachable`) is sent
  again once (the same transaction), and the line is read again a few times (`reconcile.delayMs`,
  doubling) when it does not show the new tab at once. If it still fails, `client.findTab(hash)`
  finds the tab later; `attach` it instead of opening another.
- Errors are `ClientError { code, status, details }`; keyd refusals arrive as keyd's `KeydError`.

### Cycles: calling continuously and settling on time

A call belongs to the cycle of its voucher's `issued_at`. That is the instant `reportDefault`
dates evidence by (spec §3.7: vouchers issued up to the end of the reported cycle), it is signed by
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
const client = new OpenTabClient({ ...opts,
  exactOrigins: ['https://api.seller.example'],   // origins `fetch` may pay with exact (default none)
  exactBudget: 10_000_000n,                      // all exact payments together, microCCD (default no total)
});
const res = await client.fetch('https://api.seller.example/v1/quote?i=1');  // the tab with that seller, else exact
const { response, payment } = await client.payExact(url);                  // exact, even with a tab open
payment?.paymentId;      // the payment-identifier the payment named
payment?.settlement;     // the seller's PAYMENT-RESPONSE (the facilitator's SettleResponse)
client.tabAt(url);       // the tab opened or attached with that origin, if any
client.exactSpent();     // microCCD of the exact payments signed so far
```

- **`client.fetch`** uses the tab this client opened (`openTab`) or attached (`attach`) with the
  request's origin. With no tab there it pays with `exact` only when the origin is listed in
  `exactOrigins`; that is also the only way `fetch` pays a seller whose 402 offers only `exact`.
  Anywhere else it sends the request unpaid, returns any answer but a 402, and refuses a 402
  `exact_not_allowed` (status 402) before anything is signed. A seller whose 402 offers no `exact`
  accept on this network answers `no_exact_offer` (status 402): open a tab instead.
- **`client.payExact`** sends the request unpaid; on a 402 it pays one `exact` accept and sends the
  request again with `PAYMENT-SIGNATURE`. A non-402 answer is returned with `payment: null`. The
  seller's answer to the paid request is returned as is (a refusal included); `payment.settlement`
  is its decoded `PAYMENT-RESPONSE`.
- The payment is built by `@x402/core`'s `x402Client` with `@x402/concordium` 2.31.0's
  `ExactConcordiumScheme` (`ExactPayer` in `src/exact.ts`):
  - **CCD only.** `spendControls.allowedAssets` is `[CCD]` capped at `maxExactAmount` per payment
    (default 30 CCD), and a policy drops every other asset, because x402's default Concordium
    asset (USDR, a PLT) would otherwise pass. Anything else fails `exact_not_allowed` before
    anything is signed or sent.
  - **A total budget.** With `exactBudget`, a payment that would take the client's exact payments
    (through `fetch` and `payExact`, each counted once signed) over it fails
    `exact_budget_exhausted` before it is signed.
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

`ClientChain` (tabOf, lineOf, nextNonce, dryRun, and optionally sendSelfPaid) and `FacilitatorPort`
(supported, submit, redeem). `GrpcClientChain` implements the first over web-sdk 12 gRPC (its
`sendSelfPaid` sends the buyer's self-paid settleTab and waits for finalization,
`finalizationTimeoutMs`, default 120 s); `HttpFacilitator` the second over
services/facilitator/API.md. The handshake takes `HandshakeChain` (`registryChain` from
`@opentab/handshake`).

## Run

```sh
pnpm --dir packages/client exec vitest run
pnpm --dir packages/client typecheck
```

## Mocked vs live

The unit tests use real keyd in-process signers, a scriptable fake seller, a fake chain and a fake
facilitator. `test/cycles.test.ts` restarts the buyer between cycles, and restores keyd from a backup
of its policy state (in memory), with the seller answering honestly or with a receipt inflated to
50 CCD. `test/exact.test.ts` runs `exact` purchases against the real `services/tab-gate` (full
mode, with an exact offer) and the real `services/facilitator` over a PGlite ledger and an in-memory
chain port that verifies every sender and sponsor signature and nonce. `e2e/local` runs the client
against the real tab-gate, facilitator and keyd daemon over HTTP and a Unix socket; its chaos suite
stops the facilitator in the middle of a redemption and the client's reconciliation gets the
settlement from the restarted one (LOCAL SIMULATION). Nothing here talks to a chain.

## Proven on testnet

- **`openTab` and `settleTab` through the hosted facilitator** (`https://pay.useopentab.com`),
  sponsored, from the buyer wallet with its own nonce, with `GrpcClientChain.dryRun` against the
  deployed bureau as the wallet: Scout runs this client (`agents/scout/src/wiring.ts`). Its tab 33
  with Meter settled eight times (one of them late), and tab 48 with Notary once; the burst on
  tab 46 (`e2e/testnet/scout-burst.ts`, from the operator's machine) made 400 calls with no chain
  transaction and settled them in one. All in
  [`e2e/runs/2026-11-28-hosted-211449Z`](../../e2e/runs/2026-11-28-hosted-211449Z.md).
- **An x402 `exact` CCD payment through the hosted facilitator**: on 26 Nov 2026 `ExactPayer`
  paid Notary's repair, 25 CCD from CI_WALLET to Notary's registry agentWallet, the fee paid by the
  sponsor
  ([`215db144…`](https://ccdexplorer.io/testnet/transaction/215db144d18e54faac525109ee5e9d0055212e543cbc2e1fd953136eb089c8ae);
  [`e2e/runs/2026-11-26-notary-repair-071734Z`](../../e2e/runs/2026-11-26-notary-repair-071734Z.md)).
- **The whole loop against local services** every night: the golden path (`e2e/testnet`) opens,
  pays and settles tabs with this client against the live bureau, through a local facilitator
  (for example [`e2e/runs/2026-11-28-golden-path-115933Z`](../../e2e/runs/2026-11-28-golden-path-115933Z.md)).

Not shown on testnet yet: the self-paid `settleTab` fallback (`selfPaidSettle`), a restart that
settles from the seller's cycle-end snapshot, and the changes of 29 Nov 2026 to this client; the
records above ran earlier code.
