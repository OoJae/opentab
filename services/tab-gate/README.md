# tab-gate

A reverse proxy that puts any HTTP API on OpenTab tabs. It is the seller side of ccd-tab/v1 in one
container: the handshake, the terms document, voucher checks and receipts (`@opentab/seller`),
close acks, PastDue, the check_spend cache and automatic `reportDefault`. The seller session key
stays in keyd; tab-gate reaches it over keyd's socket.

## Routes

| Route | What |
|---|---|
| `POST /.well-known/ccd-tab/handshake` | the seller side of the handshake (spec §5) |
| `GET /.well-known/ccd-tab/terms` | the canonical (JCS) terms document; `H(bytes)` is every agreement's `terms_hash` |
| `POST /tab/:id/close` | `{ ack, sig }` or `409 close_mismatch` with a lane snapshot |
| `GET /tab/:id` | for the tab's buyer only (`CCD-TAB-AUTH`, below): receipted, settled, outstanding, `settlementDue`, `pastDue`, lane snapshot; `401` for anyone else |
| `GET /healthz`, `GET /metrics` | health; Prometheus counters (paid calls, refusals, handshakes, reports, check_spend reads) |
| every priced route | paid by a voucher (batch-settlement) or by x402 `exact`, then proxied |

Unpriced routes answer `404 no_such_route`. A priced route without payment answers `402` with
`PAYMENT-REQUIRED` listing `exact` (when configured) and `batch-settlement` (spec §4). Its
`resource.url` is `PUBLIC_URL`'s origin with the request's path and query: behind an agent's edge
the gate is reached on its private address, which a buyer cannot dial.

### Upstream-stated charges

The upstream may answer a priced call with `ccd-tab-charge: <microCCD>` (a u64 decimal, `0` for
nothing) when an answer should not cost the route price, for example a partial or degraded one.

- A tab call is charged that amount, clamped to the route price; the receipt says so (`charged`).
  Without the header, or with an unreadable value, a call below 400 is charged the route price.
  Answers of 400 and above are charged 0 whatever they state.
- An exact payment moves its whole amount or nothing: `0` settles nothing (the buyer gets the
  answer unpaid, without `PAYMENT-RESPONSE`, and can use the same payment again); any other value
  settles in full.
- The gate removes the header from every answer, so buyers never see it.

## Tab status authentication (an addition to spec §4)

Tab ids are sequential and `GET /tab/:id` shows a tab's receipts, outstanding amount and past-due
status, so only the tab's buyer may read it. The request carries one header:

```
CCD-TAB-AUTH: <hex(TabStatusRequestV1)>.<hex(signature)>

TabStatusRequestV1 ::= "CCD-TAB/v1/status"   (17 bytes)
                       genesis: Hash
                       bureau: ContractAddress
                       tab_id: u64
                       issued_at: Timestamp
```

The signature is the line's session key's ed25519 signature over those 81 bytes. keyd signs the
message as `signStatusRequest`, a typed method for buyer keys only; keyd still never signs
caller-supplied bytes. The gate checks:

- the tab id, genesis and bureau;
- `|now - issued_at| <= 60 s`;
- the signature against `lineOf(tab.line_id).session_key`, the key that signs the tab's vouchers.

The answer is `401 { error: "unauthorized" }` without any tab data when a check fails, and `404`
when the tab is not this seller's. A captured header can be replayed for at most 60 s, and only to
read the status. No other ccd-tab/v1 domain tag is a prefix of `"CCD-TAB/v1/status"`, and no tag
has it as a prefix. Spec draft 0.2 does not define this message or the header; they are proposed
additions to §2 and §4. The corrective lane snapshots of a `402` and of a `409 close_mismatch` stay
as they are, because only a caller holding a voucher or close signed by the line key ever gets them.

## Modes

- **full**: every priced call is paid here. Voucher calls go through the seller middleware; `exact`
  payments are verified and settled through the facilitator (`/verify`, upstream, `/settle`; the
  body is only returned when the settlement succeeded; see "Exact payments" below). One payment
  pays for exactly one delivered call: a payment that settled but whose answer was lost is served
  once when the buyer sends it again, and a payment whose call was delivered is refused
  (`payment_already_used`) with its settlement. The upstream needs no change.
- **passthrough**: the upstream keeps its own x402 path. Calls without a voucher go through
  untouched (payment headers included); tab-paid calls carry `x-opentab-paid: <secret>` and lose
  their voucher header. Any inbound `x-opentab-paid` is always stripped. The upstream's bypass
  check is three lines: compare the header with the secret in constant time and skip its own x402.

The proxy drops hop-by-hop headers, asks the upstream for `accept-encoding: identity` and removes
any `content-encoding`, because the receipt hashes the exact bytes the buyer receives.

Payment headers (`PAYMENT-SIGNATURE`, `X-PAYMENT`, `PAYMENT-RESPONSE`) never reach the upstream in
full mode, nor on a tab-paid call in passthrough mode: an `exact` PAYMENT-SIGNATURE is a
sender-signed transaction still waiting for the sponsor's signature, and a voucher is the buyer's
commitment. Only an unpaid passthrough call keeps them, for the upstream's own x402.

Upstream response bodies are streamed by the proxy, never buffered there. A passthrough body goes
to the client as it arrives. A tab-paid body is necessarily read in full before the answer is sent,
because its `ReceiptV1` (with `response_hash`) travels in the `PAYMENT-RESPONSE` header: the seller
middleware reads it chunk by chunk, hashing as it goes, up to 8 MiB; a larger body is cut off there
(the upstream stream is cancelled) and answered `502` charged 0. An exact-paid body is read in full
before settling (below).

The proxy reads every upstream body through a reader it takes when the upstream answers, so the
body stays locked and reachable after the fetch `Response` object is dropped. undici cancels the
body of a garbage-collected `Response` unless the body is locked; before this, a collection while
the gate awaited the facilitator's `/settle` cancelled an exact-paid body, setting
`PAYMENT-RESPONSE` then threw "Response body object should not be disturbed or locked", and the
gate answered `500` after the payment had settled on testnet.

## Exact payments

The order is `/verify`, the upstream call, a bounded read of the whole upstream body, then
`/settle`. The answer is a fresh response holding the body bytes, with `PAYMENT-RESPONSE` set to
the facilitator's `SettleResponse`. Before `/verify`, the gate checks that the payment accepted
this gate's offer (network, asset, amount, payTo) and reads the transfer's sender and nonce.

| Case | Answer | Settled |
|---|---|---|
| the payment accepted another offer (network, asset, amount or payTo differ) | `402 exact_payment_refused` / `accepted_mismatch`, before the facilitator | no |
| the transfer's sender or nonce cannot be read | `402 exact_payment_refused` / `invalid_transaction_format`, before the facilitator | no |
| `/verify` refuses the payment (for example a signature that does not verify) | `402 exact_payment_refused` with the facilitator's reason; the sender nonce was never reserved | no |
| verified, but another payment with the same sender nonce is being served, or settled (or may have) in the last 15 minutes | `409 exact_payment_refused` / `nonce_in_use`, before the upstream and `/settle` | no |
| a pending or settled payment of this gate sent with another header (the same signed payload, for example rebuilt from its on-chain transaction, under another payment identifier) | `402 exact_payment_refused` / `payment_mismatch`; nothing reaches the facilitator or the upstream | (as recorded) |
| the same payment is being served by another request | `409 exact_payment_refused` / `payment_in_flight` | (by the other request) |
| verified, served, settled | the upstream status and body, `PAYMENT-RESPONSE` | yes |
| the upstream answers `>= 400` | the upstream answer as it is, minus any `PAYMENT-RESPONSE` the upstream set | no (the payment can be retried) |
| the upstream states the answer is free (`ccd-tab-charge: 0`) | the upstream answer, without `PAYMENT-RESPONSE` | no (the payment can be used again) |
| the upstream body fails before it is complete | `502 upstream_failed` | no (can be retried) |
| the upstream body is over the bound (`maxResponseBytes`, default 8 MiB) | `502 response_too_large`, upstream stream cancelled | no (can be retried) |
| `/settle` refuses, no transaction | `402 exact_payment_refused` with the facilitator's reason, body withheld | no (can be retried) |
| `/settle` answers `success: false` with a transaction (submitted, not confirmed: finalization timed out, or the transfer did not match) | `402 exact_payment_refused` / `settlement_unconfirmed`, body withheld, `PAYMENT-RESPONSE` naming the transaction, logged as an error | unknown: the transfer may still finalize; the payment stays pending |
| `/settle` does not answer (or answers something unreadable) | `402 exact_payment_refused` / `settlement_unavailable` (`settlement_failed`), logged as a warning | unknown: the facilitator's ledger has the outcome; the payment stays pending |
| settled, then anything fails before the answer | `502 delivery_failed` with `PAYMENT-RESPONSE`, logged as an error | yes; the payment stays settled, and sent again its call is served |
| a pending payment sent again | `/settle` again (the facilitator replays its record, or resumes the transfer it submitted); once settled, the call is served as below, else the answer above | at most once |
| a settled payment whose call was not delivered, sent again | the call is served once, without settling again, with the recorded `PAYMENT-RESPONSE`; an upstream failure keeps the payment settled and carries the settlement too | yes (earlier) |
| a payment this gate has no record of that `/verify` reports settled (`extra.settled`) | served once without `/settle`; `PAYMENT-RESPONSE` is `{ success: true, transaction, network, payer }` from that answer | yes (earlier) |
| a payment whose call was delivered, sent again | `402 exact_payment_refused` / `payment_already_used` with `transaction` and the settlement in `PAYMENT-RESPONSE`; nothing reaches the facilitator or the upstream | yes (earlier) |
| settled, but the transaction already paid for another delivered call | `402 payment_already_used` with that settlement, logged as a warning | (the earlier call's settlement) |

So once a payment has settled, the caller always gets the settlement in `PAYMENT-RESPONSE`, never a
bare `5xx`. The body is read before settling, not streamed after it, because `/settle` waits for
finalization: an upstream body left unread that long could time out (`UPSTREAM_TIMEOUT_MS` covers
the body too) or be cancelled after the caller paid. The cost is that an exact-paid answer starts
only after the whole body arrived, and a gate holds up to 8 MiB per exact call in flight.

### Delivery state

The gate keeps a delivery state per payment (the payment id is the SHA-256 of the JCS form of the
signed payload, so one signed transfer is one payment whatever its envelope):

- **pending**: written just before `/settle`. A lost answer, an unconfirmed transfer or a gate that
  stops while it waits leaves the payment pending; the same payment sent again asks `/settle`
  again. The facilitator is idempotent: it replays a recorded settlement, or follows the
  transaction it submitted (`recover()` does the same at its start), and a transfer executes at
  most once (its nonce). A refusal without a transaction deletes the record.
- **settled**: the facilitator settled it; the call is not delivered yet. Sent again, the payment's
  call is served once without settling again. The upstream is called again for it: the body of an
  answer that was not delivered is not kept.
- **delivered**: written just before the answer is handed to the HTTP server, once per payment and
  once per settlement transaction. Every later replay gets `payment_already_used` with the
  settlement, and nothing reaches the facilitator or the upstream.

Each record also keeps the binding of the header that created it: the SHA-256 of the JCS form of
the whole payment header (accepted offer, signed payload, extensions with the buyer's payment
identifier). A pending payment is resumed, and a settled one served, only for a request with the
same binding. Once the transfer is on chain anyone can rebuild the signed payload, and so the
payment id, from the block, but not the rest of the header; another header is answered
`payment_mismatch`. A client that redeems a payment must send the same header again.

A record only moves forward. `main.ts` keeps the records in the table `tabgate_exact_payments` of the
seller store's SQLite file (`STORE_PATH`), on its own connection, in WAL mode with
`synchronous = FULL`, so the state survives a restart; delivered records are kept for good, because
the facilitator reports a payment settled for good. Without a store (`createTabGate` without
`exactPayments`) the records live in memory and a restart loses them. If the process stops after
a call is recorded delivered and before its bytes reach the buyer, the payment is not served
again: the buyer gets the settlement on a replay, not the body.

A payment this gate has no record of but the facilitator reports settled is served once. That
happens when the facilitator settled it without this gate's record (for example a store that was
lost), or when the buyer settled it at the facilitator directly; either way the seller's payTo was
paid this gate's price, because the payment must have accepted this gate's offer.

### Sender nonces

A buyer can sign several transfers with one nonce, and only one of them can execute. The gate
reserves the transfer's sender account and nonce once `/verify` has accepted the payment (its
signature included), or at once for a payment it recorded before, until the call ends, so only one
payment per nonce is served at a time; the others get `409 nonce_in_use` and reach neither the
upstream nor `/settle`. A payment `/verify` refuses never holds the nonce, so a forgery that names
someone's account and next nonce without their signature cannot block their payment. The account is the sender's
first 29 bytes (every alias of an account shares its nonces), and the nonce is read as web-sdk
reads it (a number or a decimal string). When nothing was settled the nonce is freed at once;
when the payment settled or may have settled it stays reserved for 15 minutes, longer than the
latest transaction expiry the facilitator accepts (600 s). The same payment itself can always be
sent again. The reservation is per gate process: two sellers' gates (or a gate restarted within
that window) can each serve one payment with the same nonce, of which only one settles; the other
body is withheld.

Every settlement is logged (`exact payment settled`: payment id, transaction, network, payer; never
the signed payment), and so is a call served for a payment settled earlier (`serving the call of an
exact payment settled earlier`, a warning). `ExactOffer.log` takes the sink; `main.ts` passes its
JSON-lines logger, and without one, warnings and errors go to stderr.

## API

```ts
import { createTabGate, ExactPaymentLog, parsePrices, SqliteExactDeliveryStore } from '@opentab/tab-gate';
const exactPayments = new ExactPaymentLog({ store: new SqliteExactDeliveryStore(storePath) });
const gate = createTabGate({ config, signer, bureau, store, relay, handshakeChain, events, exact?, exactPayments? });
gate.app;              // Hono app
gate.watch();          // subscribe the check_spend cache to finalized-block events
gate.start(30_000);    // watch + the default reporter
gate.stop();
```

`main()` (`src/main.ts`) takes its outside world as a parameter (`MainDeps`: environment, log,
`build`, `serve`, signals, exit); the defaults are the live ones. It builds the gate, runs
`engine.recover()` (releasing the calls a previous process left in flight), and only then starts
the reporter and the server.

## Configuration

Environment variables, listed in [.env.example](.env.example): `PUBLIC_URL`, `UPSTREAM_URL`,
`SELLER_TOKEN`, `BUREAU`, `PRICES` (JSON, `"[METHOD ]PATH"` → microCCD), `FACILITATOR_URL`,
`KEYD_SOCKET`, `KEYD_SELLER_KEY`, `MODE`, `PASSTHROUGH_SECRET_FILE`, `EXACT_PRICE_MICROCCD` (one
price for every priced route; at least €0.05 at the chain's CCD/EUR rate, spec §4: at start the gate
reads `microGTUPerEuro` and logs a warning when the price is under that floor, without refusing to
start, since the rate moves),
`PAY_TO`, `STORE_PATH` (the receipt store, and the exact payments' delivery state in a table of the same file), `HOST`, `PORT` (8403), `GRPC_*` (the finalized-block watcher streams on its own client with
`GRPC_STREAM_TIMEOUT_MS`, default 24 h, because the web-sdk applies a client's call deadline to streams too), `REPORT_INTERVAL_MS`,
`UPSTREAM_TIMEOUT_MS`, `MAX_REQUEST_BYTES` (1 MiB; larger bodies get 413, also on unpaid passthrough calls). At start it checks the node is testnet and the seller is registered, and
takes `payTo` from the seller's registered snapshot wallet.

## Run

```sh
pnpm --dir services/tab-gate start                                   # tsx src/main.ts
docker build -f services/tab-gate/Dockerfile -t opentab-tab-gate .   # from the repo root
rtk proxy pnpm --dir services/tab-gate exec vitest run
pnpm --dir services/tab-gate typecheck
```

## Mocked vs live

Unit tests use keyd in-process signers, a fake bureau, a fake upstream and a fake facilitator.
`test/exact-delivery.test.ts` runs the gate behind node-server (as `main.ts` does) against a real
local upstream: once with the cancellation undici applies to a collected `Response` injected during
`/settle`, and once with real garbage collections there (`vitest.config.ts` passes `--expose-gc`).
`test/exact-unconfirmed.test.ts` covers a settlement the facilitator submitted but could not confirm,
and an upstream error answer carrying its own `PAYMENT-RESPONSE`. `test/exact-redeem.test.ts` covers
a lost `/settle` answer, a payment the facilitator reports settled, offers that do not match, and
payments sharing one nonce, against a fake facilitator that replays settlements as API.md says;
`test/exact-restart.test.ts` restarts the gate over the SQLite delivery store between settlement
and delivery. `test/main.test.ts` runs `main()` with a fake server and checks that recovery
finishes before anything is served. `e2e/local/test/exact.test.ts` (LOCAL SIMULATION) runs the
real facilitator, gates over HTTP and the buyer client's `ExactPayer`: a facilitator that stops
after the transfer landed, a gate that stops while it waits for `/settle`, and three transfers
signed with one nonce.
`e2e/local` runs two tab-gates over real HTTP against the facilitator, keyd daemons and a fake
bureau. `main.ts` wires the live adapters: `GrpcBureauReader`, `FinalizedBlockWatcher`,
`registryChain`, `HttpRelayClient`, `SqliteSellerStore` and `KeydClient`.

## Needs funded testnet accounts

- A seller registered with `registerSeller`, its session key bound in CIS-8, and a live line and tab.
- `reportDefault` relayed by the facilitator's funded relay account R.
- x402 `exact` through the live facilitator (sponsor S pays the fee).
- Measuring finalization-to-403 at a second gate on testnet.
