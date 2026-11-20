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
`PAYMENT-REQUIRED` listing `exact` (when configured) and `batch-settlement` (spec §4).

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
  body is only returned when the settlement succeeded). One payment pays for one call: the
  facilitator replays a recorded settlement, so the gate refuses a payment the facilitator reports
  as settled (`extra.settled`), a payment already being served, and a settlement whose transaction
  already paid for a delivered call (`402 exact_payment_refused`, `payment_already_used`). The
  upstream needs no change.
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

Upstream response bodies are streamed, never buffered by the proxy. An exact-paid or passthrough
body goes to the client as it arrives (when an exact settlement fails, the withheld body's stream
is cancelled). A tab-paid body is necessarily read in full before the answer is sent, because its
`ReceiptV1` (with `response_hash`) travels in the `PAYMENT-RESPONSE` header: the seller middleware
reads it chunk by chunk, hashing as it goes, up to 8 MiB; a larger body is cut off there (the
upstream stream is cancelled) and answered `502` charged 0.

## API

```ts
import { createTabGate, parsePrices } from '@opentab/tab-gate';
const gate = createTabGate({ config, signer, bureau, store, relay, handshakeChain, events, exact? });
gate.app;              // Hono app
gate.watch();          // subscribe the check_spend cache to finalized-block events
gate.start(30_000);    // watch + the default reporter
gate.stop();
```

## Configuration

Environment variables, listed in [.env.example](.env.example): `PUBLIC_URL`, `UPSTREAM_URL`,
`SELLER_TOKEN`, `BUREAU`, `PRICES` (JSON, `"[METHOD ]PATH"` → microCCD), `FACILITATOR_URL`,
`KEYD_SOCKET`, `KEYD_SELLER_KEY`, `MODE`, `PASSTHROUGH_SECRET_FILE`, `EXACT_PRICE_MICROCCD`,
`PAY_TO`, `STORE_PATH`, `HOST`, `PORT` (8403), `GRPC_*` (the finalized-block watcher streams on its own client with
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
`e2e/local` runs two tab-gates over real HTTP against the facilitator, keyd daemons and a fake
bureau. `main.ts` wires the live adapters: `GrpcBureauReader`, `FinalizedBlockWatcher`,
`registryChain`, `HttpRelayClient`, `SqliteSellerStore` and `KeydClient`.

## Needs funded testnet accounts

- A seller registered with `registerSeller`, its session key bound in CIS-8, and a live line and tab.
- `reportDefault` relayed by the facilitator's funded relay account R.
- x402 `exact` through the live facilitator (sponsor S pays the fee).
- Measuring finalization-to-403 at a second gate on testnet.
