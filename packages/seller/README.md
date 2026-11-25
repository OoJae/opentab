# @opentab/seller

The seller side of ccd-tab/v1 ([`spec/ccd-tab-v1.md`](../../spec/ccd-tab-v1.md) §2 and §4): it
puts an HTTP route on tabs. It checks each buyer voucher against the line's pinned session key and
the seller's own receipts, signs a `ReceiptV1` for every admitted call, acks closes that match the
receipts, keeps a `check_spend` cache that finalized-block events invalidate, refuses past-due tabs,
and reports defaults on its own through the facilitator relay. `services/tab-gate` is built on it.

## What it does

| Concern | Where | Rule |
|---|---|---|
| Voucher checks | `engine.ts` | domain; `request_hash` = H(method ‖ " " ‖ path-and-query ‖ "\n" ‖ body); \|now − issued_at\| ≤ 120 s and issued_at ≥ the tab's opened_at; the tab is this seller's and `lane < max_lanes`; the signature verifies against `lineOf(tab.line_id).session_key` (a `ccdtab:session-v1` ed25519 key); `max_price` ≥ the route price; `check_spend`; then `seq` = last receipted + 1, `acked_cumulative` = the last receipt's `charged_cumulative`, `prev_receipt_hash` = H(last receipt) |
| Dynamic pricing | `engine.ts` | the buyer authorizes its acked cumulative plus this call's maximum; the seller charges `0 ≤ charged ≤ price ≤ max_price`, and `charged_cumulative = acked_cumulative + charged` |
| Limit | `engine.ts`, `spendGate.ts` | `amount_after` = receipted totals of all lanes + live in-flight reservations on other lanes + this price; refused when `amount_after − settled_total > limit` |
| Idempotency | `store/` | calls are unique by commitmentId (= H(VoucherV1)) and by (tab, lane, seq); a replayed voucher gets the stored receipt (and response), never a second charge |
| Restarts | `engine.ts`, `store/` | each claim carries its process epoch; claims of an earlier epoch (a stopped process) are released at once; a takeover is a compare-and-set, so one voucher is served once |
| Receipts | `engine.ts` | `ReceiptV1` with `charged` and `response_hash` = H(response body), signed by `SellerSigner.signReceipt` |
| Close | `close.ts` | `CloseAckV1` (codec `closeAckFor`, `issued_at` echoed) only when the close states exactly the last receipt of each lane whose voucher was issued before the end of the named cycle, omitted lanes already match their on-chain record, `total` adds up, and `settleTab` would accept the cycle; otherwise a corrective snapshot (the last receipt per lane as of that cycle end) |
| Cycle of a call | `store/`, `cycles.ts` | the cycle of its voucher's `issued_at` (buyer-signed, within the clock skew), not of the receipt: the instant `reportDefault` judges evidence by, so close acks, PastDue and default reports agree with each other and with the buyer and keyd, and a buyer can settle the previous cycle while it calls on in the current one |
| check_spend cache | `spendGate.ts` | 30 s TTL; OverLimit decided locally from the cached tab; dropped early by tab_bureau events, CIS-8 `ExternalKeyRevoked` (232) and `ExternalKeyRegistered` (231), CIS-8004 `Revoked` (244), CIS-2 `Transfer` (255) and `Burn` (253), and a resync on stream restarts, undecodable events or registry upgrades; concurrent reads are shared only between requests made after the same invalidation, so a request after an event never gets the answer of a read that started before it |
| PastDue (spec §4) | `engine.ts`, `cycles.ts` | refused with 403 when the latest cycle whose grace has passed (`now > end + grace`) has receipted charges (by voucher time) `settled_total` does not cover |
| Tab status | `engine.ts`, `middleware.ts` | `GET /tab/:id` for the tab's buyer only: `CCD-TAB-AUTH` carries a TabStatusRequestV1 for this tab, network and bureau, issued within 60 s of the seller clock, signed by the line's pinned session key (`authorizeStatus`); anyone else gets `401 unauthorized` and no tab data |
| Default reports | `reporter.ts` | once `now ≥ end(c) + grace + settle_window`, the latest such cycle is reported with the highest voucher per lane issued in `[opened_at, end(c)]` (≤ 16), if the proven total (as the contract computes it, capped at `settled_total + limit`) exceeds both `settled_total` and `reported_total`; ReportV1 via codec `reportFor`, signed by `SellerSigner.signReport`, parameter via `encodeReportDefaultParams`, sent with `POST /relay`; later cycles are reported while the tab stays Defaulted. A chain refusal is recorded with its reject name (`reports.error_code`): `TooEarly` (the chain's block time is behind the reporter's clock) is retried `tooEarlyRetryMs` after the later of the window opening and the attempt, not after the generic backoff; `NoDebt` stops reports of that cycle until the evidence proves a larger total |
| Limit raises (P2) | `raiseLimit.ts` | `planLimitRaise` repeats `raiseLimit`'s checks in the contract's order (tab Active without a close request, line Active and unexpired, neither standing key flagged, the seller record still the tab's seller owner's and pinning the signing key) and its ceiling: the smallest of the policy's `max_tab_limit`, the line's headroom and `per_seller_max` less the seller's other open tabs on the line. The contract ignores payment history; by default a raise also needs the tab's last settlement on time and acked (`requireAckedSettlement`). `raiseTabLimit` reads the facts, plans, has keyd sign the `LimitV1` (`signLimit`, a fresh nonce, a 10-minute expiry) and hands `encodeRaiseLimitParams` to a `RaiseSubmitter`. The facilitator sponsors no raiseLimit, so the seller's owner or wallet account sends it (the contract does not check the sender) |
| Expired standing records | `prune.ts` | `pruneEffect` is `pruneExpired`'s rule per key (delete, zero the default fields of a key with ladder steps or on-time cycles, or skip); `relayPruneExpired` sends 1 to 64 keys through the facilitator's `POST /relay` |

Every admitted call gets a receipt, also when the route fails (charged 0 by default), so the buyer's
lane moves on. A call in flight longer than `pendingTimeoutMs` (120 s) is stale: a replay of the
same voucher is served again, a different voucher on that lane closes it with a zero-charge
receipt first, and it stops counting against the limit. That different voucher is usually the
buyer's own re-signed voucher at the same seq (it rewound past the stale one): it gets a corrective
`402` carrying the zero-charge receipt, and keyd accepts that receipt for the voucher it had set
aside (and any zero-charge receipt at the lane's open position), so the lane goes on at the next seq.
A seq-1 voucher refused before the lane's first receipt may be signed again at seq 1; at most one
voucher per lane position is ever served, so neither path charges twice.

**Restarts.** Every claim carries the epoch of the seller process that made it. A process opens a
new epoch in the store when it starts (`engine.recover()`, which tab-gate's `main.ts` runs before it
serves; otherwise the first call opens it), and the claims of every earlier epoch are those of a
process that is gone: they count as stale at once instead of after `pendingTimeoutMs`. So when a
tab-gate is killed with calls in flight and restarted on the same store, the buyer's resent voucher
is served by the new process, a voucher it re-signed at the same position gets the zero-charge
corrective, and the dead calls reserve nothing against the limit. Taking over a claim is a
compare-and-set on its epoch and claim time, so of two concurrent replays of one stale or dead claim
exactly one is served (the other gets `409 voucher_in_flight` and then the stored receipt). If the
old process was in fact still running, its late completion finds the receipt already stored and
gets that one (the first receipt wins): nothing is charged twice, but the upstream may have run the
request twice. A store is served by one process at a time: a drained restart stops the old process
before the new one serves, and Railway runs one deployment at a time on a service with a volume. An
engine treats claims of a later epoch than its own as live.

## API

```ts
import { Hono } from 'hono';
import { createTestnetGrpcClient } from '@opentab/registry';
import { createSellerRuntime, tabPayment, tabCloseHandler, tabStatusHandler, type TabPaymentEnv } from '@opentab/seller';

const rt = createSellerRuntime({
  config: { genesis, bureau: { index: 13042n, subindex: 0n }, sellerToken: 77n },
  signer,                       // a SellerSigner (from @opentab/keyd)
  grpc: createTestnetGrpcClient(),
  storePath: '/var/lib/tab-gate/seller.db',
  facilitatorUrl: 'https://facilitator.example',
});
rt.start();                     // finalized-block watcher + reporter (every 30 s)

const app = new Hono<TabPaymentEnv>();
app.post('/tab/:id/close', tabCloseHandler(rt.engine));
app.get('/tab/:id', tabStatusHandler(rt.engine));
app.use('/api/*', tabPayment({
  engine: rt.engine,
  price: 1_000_000n,                                   // microCCD; or (c) => bigint
  offer: { payTo: sellerAgentWallet, termsUrl: 'https://seller/.well-known/ccd-tab/terms', exact: (c, price) => exactAccept },
  unpaid: 'reject',                                    // or 'next' to fall through to an x402 exact middleware
}));
```

- `SellerEngine`: `recover()` → `{ epoch, released }` (opens this process's epoch; run at start);
  `begin(payment, request, price)` → a ticket or a replay; `complete(ticket, { charge, response, retain })`
  → the signed receipt; `close(tabId, closeBytes, sig)` → ack or corrective; `laneSnapshot`; `tabStatus`.
- `SpendGate`: `tab`, `line`, `decision(tabId, amountAfter)`, `apply(event)`, `attach(source)`.
- `DefaultReporter`: `reportTab(tabId)`, `tick()`, `start(ms)`, `stop()`; `buildReportDefault`, `provenTotal`.
- Wire helpers: `decodePaymentHeader`, `parseTabPayment`, `encodePaymentResponse`, `batchSettlementRequirement`,
  `paymentRequired`, `encodePaymentRequired`, `parseCloseRequest`.
- Ports and adapters: `BureauPort` (`GrpcBureauReader`), `ChainEventSource` (`FinalizedBlockWatcher`),
  `RelayPort` (`HttpRelayClient`), `SellerStore` (`SqliteSellerStore`; a Postgres store implements the same interface).
- `SellerSigner` / `KeyIdentity`: re-exported from `@opentab/keyd`.

## HTTP

- No `PAYMENT-SIGNATURE`: `402` with `PAYMENT-REQUIRED` (x402 v2) listing the optional `exact` accept and the
  `batch-settlement` accept with `extra: { binding: "ccd-tab/v1", bureau, sellerToken, termsUrl, maxPricePerCall }`.
  Its `resource.url` is `offer.resourceUrl(c)` when given (behind a proxy or an edge, the public URL), else the
  request URL as received.
- A route that answers but should cost less than its price (a partial or degraded answer) sets
  `ccd-tab-charge: <microCCD>` (`CHARGE_HEADER`; `0` for nothing) on its response. The default `charge` uses it
  for status < 400, clamped to the price; a custom `charge` gets it as `stated`. The header is removed before
  the answer leaves.
- A tab call: `PAYMENT-SIGNATURE` = base64 JSON `{ x402Version: 2, scheme: "batch-settlement", network, payload: { tabId, lane, voucher, sig } }`
  (the x402 v2 form with `accepted.scheme` / `accepted.network` is also accepted). The answer carries
  `PAYMENT-RESPONSE` = base64 JSON `{ commitmentId, charged, receipt, sig }`.
- Refusals are JSON `{ error, message, ... }`: `400` malformed, `402` payment problems (with `PAYMENT-REQUIRED`),
  `403` check_spend NoGo (`error` = the snake_case reason, plus `reason` and `reasonCode`) or `past_due`,
  `409` in flight / conflicts / `response_not_retained`, `413` too large, `503` the chain cannot be read.
- Corrective `402` (`lane_out_of_sync`): the body lists the last receipt of every lane
  (`lanes: [{ lane, seq, receipt, sig, voucher, voucherSig }]`: each receipt with the buyer-signed
  voucher it answers, so the buyer can date the call); `PAYMENT-REQUIRED.extensions["ccd-tab/v1"].corrective`
  carries the voucher's lane.
- `POST /tab/:id/close` `{ close, sig }` → `200 { ack, sig }`, or `409 { error: "close_mismatch", cycle, lanes, mismatches }`.
- `GET /tab/:id` with `CCD-TAB-AUTH: <hex(TabStatusRequestV1)>.<hex(sig)>` → receipted, settled and
  outstanding totals, `settlementDue`, `pastDue` and the lane snapshot; `401 unauthorized` without a
  valid fresh request signed by the line key, `404` for a tab that is not this seller's.

`response_hash` covers the response bytes exactly as sent (no content decoding). The receipt
travels in a response header, so a tab-paid body has to be complete before anything is sent: the
middleware reads the route's body stream chunk by chunk, hashing each chunk as it arrives (the
engine takes that hash as `CallOutcome.responseHash` instead of hashing again), up to
`maxResponseBytes` (8 MiB). A longer body is cut off at the bound (its stream is cancelled, never
drained) and answered `502` charged 0. Bodies up to `maxRetainedResponseBytes` (256 KiB) are kept
for replays. The request body is read with
`maxRequestBytes` (1 MiB) and stays readable by the route.

## Configuration

`sellerConfig({ genesis, bureau, sellerToken, maxClockSkewMs = 120_000, pendingTimeoutMs = 120_000 })`.
`SpendGate` takes `ttlMs` (30 000) and `maxEntries`; `DefaultReporter` takes `retryAfterMs` (60 000)
and `tooEarlyRetryMs` (10 000); `HttpRelayClient` takes `timeoutMs` (120 000, the relay waits for
finalization) and `maxResponseBytes`. A refused relay throws `RelayError { status, code, bureauError,
rejectCode }`: `bureauError` is the tab_bureau reject name (`TooEarly`, `NoDebt`, ...) the facilitator
reports with `422 dry_run_failed` or `422 transaction_rejected`, null otherwise.

## Run

```sh
rtk proxy pnpm --dir packages/seller exec vitest run
pnpm --dir packages/seller typecheck
```

## Mocked vs live

The tests run against in-memory fakes of the bureau views, the event stream and the relay, an
in-memory SQLite store and TEST-ONLY keys derived from public labels. The gRPC adapters are tested
with recorded `tab_bureau` return values from `spec/vectors/contract-types.json`, and the report
encoding is checked byte for byte against the contract's `ReportDefaultParams` and `ReportV1` golden
vectors. Nothing here sends a transaction; `reportDefault` goes through the facilitator.

Needs funded testnet accounts to prove live: a deployed `tab_bureau` with an open line and tab, the
view reads against it, a `reportDefault` relayed by the facilitator's relay account, and the
watcher seeing a real `DefaultReported`, CIS-8 revocation or CIS-2 transfer.
