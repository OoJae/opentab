# Facilitator HTTP API

This file is the authoritative contract of `@opentab/facilitator` (x402 `exact`, `settleTab`
redemption, sponsorship and relay on Concordium testnet). Byte formats of ccd-tab/v1 messages are
fixed by `spec/ccd-tab-v1.md`; build every parameter with `@opentab/codec`.

## Conventions

- Requests and responses are JSON. Send `Content-Type: application/json` (else `415
  unsupported_media_type`). Bodies above `BODY_LIMIT_BYTES` (default 32 768) get `413
  body_too_large`.
- Request schemas are strict: unknown fields, wrong types and out-of-range values get `400
  invalid_request`; text that is not JSON gets `400 invalid_json`.
- Values that are `u64` on chain (tab ids, amounts, nonces, contract indices) are decimal strings
  without leading zeros. Amounts are microCCD. Hex is lowercase without `0x`.
- Account addresses are base58check strings.
- Every error is `{ "error": "<snake_case_code>", "message": "<text>", ...details }` with the HTTP
  status listed per route. x402 `/verify` and `/settle` follow the x402 facilitator protocol
  instead: a payment that fails a check is a `200` with `isValid: false` or `success: false`.
- The service runs as a single replica: budgets, the per-payer queue and idempotency are enforced
  in-process and in Postgres.
- Every answer carries `Strict-Transport-Security: max-age=31536000; includeSubDomains` and
  `X-Content-Type-Options: nosniff`.
- Per-client limits: every POST route and `GET /healthz` allow `RATE_LIMIT_PER_MINUTE` requests a
  minute per client (default 120, bursts of `RATE_LIMIT_BURST`, default 60); `POST /relay` also
  `RELAY_RATE_LIMIT_PER_MINUTE` (default 6, bursts of 6). Over a limit: `429 rate_limited` with a
  `Retry-After` header in seconds. Behind Railway the client is `X-Real-IP` (the public edge sets
  it and replaces a copy the client sends), else the leftmost `X-Forwarded-For` entry; IPv6 clients
  count per /64. Services calling over the private network are not limited.
- A message never carries the text of a database or node error: those are logged, and the answer
  says what failed (`503 chain_unavailable`, "cannot read the chain parameters; retry the same
  request"). An unexpected error is `500 internal_error` with the message `internal error`.
- Owner budgets and the per-sender queue are per **account**: every alias of an account (the same
  first 29 bytes of the address) shares them.

## Transactions (wire format of `/redeem` and `/sponsor/submit`)

`transaction` is the lowercase hex of web-sdk 12.0.2
`AccountTransactionV1.serialize(tx)` for a **finalized version 1 account transaction** that:

- names our sponsor in its header (`GET /supported` → `kinds[0].extra.sponsor`), reserving **one**
  sponsor signature;
- carries the sender's signature(s) and **no** sponsor signature (the sponsor slot is the single
  byte `0x00`);
- is an `UpdateContract` to the bureau instance in `kinds[0].extra.bureau`.

Build it like this (web-sdk 12.0.2):

```ts
import { AccountAddress, AccountTransactionV1, CcdAmount, ContractAddress, Energy, Parameter,
  ReceiveName, SequenceNumber, Transaction, TransactionExpiry } from '@concordium/web-sdk';

const signable = Transaction.updateContract(
  {
    amount: CcdAmount.fromMicroCcd(due),                       // settleTab: the amount due; else 0
    address: ContractAddress.create(bureauIndex, 0n),
    receiveName: ReceiveName.fromString('tab_bureau.settleTab'),
    message: Parameter.fromBuffer(parameterBytes),             // encodeSettleTabParams(...) etc.
  },
  Energy.create(executionEnergy),                              // ceil(dryRunUsedEnergy * 1.2)
)
  .addMetadata({ sender: AccountAddress.fromBase58(wallet), nonce: SequenceNumber.create(nextNonce),
                 expiry: TransactionExpiry.fromEpochSeconds(nowSeconds + 300) })
  .addSponsor(AccountAddress.fromBase58(sponsor))              // 1 sponsor signature (the default)
  .build();
const signed = await Transaction.sign(signable, walletSigner);  // sender signature only
const finalized = Transaction.finalize(signed) as AccountTransactionV1.Type;
const transaction = Buffer.from(AccountTransactionV1.serialize(finalized)).toString('hex');
```

Byte layout (all integers big-endian, as Concordium serializes transactions):

```
sender signatures  u8 credential count, then per credential: u8 index, u8 key count,
                   per key: u8 index, u16 length (64), signature
sponsor signatures 0x00
header             u16 bitmap 0x0001 (sponsor present) ‖ sender (32) ‖ nonce u64 ‖
                   energy u64 ‖ payload size u32 ‖ expiry u64 (Unix seconds) ‖ sponsor (32)
payload            0x02 (Update) ‖ amount u64 ‖ index u64 ‖ subindex u64 ‖
                   u16 name length ‖ "tab_bureau.<entrypoint>" ‖ u16 parameter length ‖ parameter
```

The facilitator re-serializes what it decodes and rejects anything that does not round-trip byte
for byte (`400 invalid_transaction`), at most 8 KiB. It then checks the sender signature against
the sender's keys on chain before the request takes the sender's queue lane or any budget (`403
invalid_sender_signature`, also when the node does not know the sender account), so a forged
transaction naming someone else's account takes neither.

Energy rules:

- The header `energy` is the total limit: execution energy plus `100 × (sender signatures + 1)` plus
  the header and payload size. It must be at most `ENERGY_CAP` (default 25 000) → `403
  energy_over_cap`.
- The facilitator dry-runs the call (`invokeContract` with the sender as invoker and the attached
  amount). The execution energy must be at least what the dry run used (`400 energy_too_low`) and at
  most `ceil(used × (100 + ENERGY_MARGIN_PCT) / 100) + ENERGY_SLACK` (defaults 20 % and 1 000 NRG;
  `403 energy_over_margin`). Set it to `ceil(used × 1.2)` from your own dry run.
- Expiry: after now and at most `MAX_EXPIRY_SECONDS` (default 600) ahead (`400 transaction_expired`,
  `400 expiry_too_far`).
- The nonce must be the sender's next nonce (`409 nonce_mismatch` with `expectedNonce`); rebuild and
  re-sign on a mismatch.

Idempotency: the request key is the hash of the transaction as received (the sender-signed form).
Repeating the same request returns the recorded response (or resumes waiting for a submitted
transaction) without a second submission. The response `txHash` is the hash of the co-signed
transaction on chain.

Restarts: the facilitator records the co-signed transaction's hash before it sends it. If it stops
after the node took the transaction and before it recorded the outcome, the same request after the
restart asks the node (`GetBlockItemStatus`) and answers with that transaction's outcome instead of
preparing it again; a transaction the node does not know is released and prepared again. At start
the service resolves such rows on its own (`recover()`: submitted ones are awaited and recorded,
unsent ones released), so the ledger converges without a retry. When the node cannot say whether
it has the transaction, the answer is `503 chain_unavailable` with `txHash` and nothing is
released; retry the same request. The same holds for `/relay` and for x402 `exact` payments
(`/settle`, below).

Deploys: the previous process keeps serving until the new one is healthy, and may be about to send
a transaction it reserved. A reservation the node does not know is therefore released only by the
process that made it, or once it has not changed for 2 minutes, and only if it is still as it was
read (a process that records the hash just before it sends the transaction wins). Until then
recovery leaves it (and runs again later), and a retry of the same request answers `409
request_in_progress`: retry it a minute later. A process whose reservation another process released sends nothing and answers
`409 reservation_released`; retry the same request. Both hold for `/relay` and `/settle` too (there
as `errorReason: "request_in_progress"` or `"reservation_released"` with no `transaction`).

## `GET /supported`

```json
{
  "kinds": [
    {
      "x402Version": 2,
      "scheme": "exact",
      "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
      "extra": {
        "feePayer": "<sponsor address>",
        "sponsor": "<sponsor address>",
        "relay": "<relay account R>",
        "bureau": { "index": "<u64>", "subindex": "0" }
      }
    }
  ],
  "extensions": ["payment-identifier"],
  "signers": { "ccd:*": ["<sponsor address>"] }
}
```

## `POST /verify` and `POST /settle` (x402 `exact`)

Request: the x402 v2 `VerifyRequest` / `SettleRequest` of `@x402/core` 2.31.0:

```json
{
  "x402Version": 2,
  "paymentPayload": {
    "x402Version": 2,
    "resource": { "url": "https://seller.example/api" },
    "accepted": { "...": "identical to paymentRequirements" },
    "payload": { "signedTransaction": { "version": 1, "header": { "...": "" }, "payload": { "...": "" },
                 "signatures": { "sender": { "0": { "0": "<hex>" } } } } },
    "extensions": { "payment-identifier": { "info": { "required": true, "id": "pay_7d5d747be160e280504c" } } }
  },
  "paymentRequirements": {
    "scheme": "exact",
    "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    "asset": "CCD",
    "amount": "50000",
    "payTo": "<seller agentWallet>",
    "maxTimeoutSeconds": 300,
    "extra": { "feePayer": "<sponsor address>", "sellerToken": "<CIS-8004 token id of the paid agent>" }
  }
}
```

- `payload.signedTransaction` is what `@x402/concordium` 2.31.0's client `ExactConcordiumScheme`
  produces: `Transaction.toJSON(await Transaction.sign(signable, signer))` of a sponsored version 1
  `transfer` (CCD) or `tokenUpdate` (allow-listed PLT), with bigints as numbers (decimal strings
  above 2^53). The sponsor is `extra.feePayer` with one signature.
- `extra.sellerToken` is an OpenTab addition: the facilitator requires
  `payTo == getAgentWallet(sellerToken)` on CIS-8004.
- `extensions["payment-identifier"].info.id` (16–128 characters of `[A-Za-z0-9_-]`) is required
  unless `REQUIRE_PAYMENT_ID=false`.

Responses (always `200` for a well-formed request):

```json
{ "isValid": true, "payer": "<sender>" }
{ "isValid": false, "invalidReason": "payto_not_agent_wallet", "invalidMessage": "...", "payer": "" }
{ "success": true, "transaction": "<tx hash>", "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27", "payer": "<sender>" }
{ "success": false, "errorReason": "owner_budget_exceeded", "errorMessage": "...", "transaction": "", "network": "...", "payer": "" }
```

Every `invalidReason` and `errorReason` is a bare snake_case code; the detail is in
`invalidMessage` / `errorMessage`.

Policy reasons (checked before the official rules): `unsupported_scheme`, `unsupported_network`,
`accepted_mismatch`, `fee_payer_mismatch`, `sponsor_as_payee` (payTo or the transfer recipient is
the sponsor or relay), `missing_seller_token`, `invalid_seller_token`, `missing_payment_identifier`,
`invalid_payment_identifier`, `invalid_transaction_format`, `invalid_transaction_version`,
`not_sponsored_by_us`, `invalid_sponsor_signature_count`, `sponsor_as_sender`, `recipient_mismatch`,
`asset_type_mismatch`, `asset_not_allowed`, `amount_below_minimum` (a CCD payment below
`EXACT_MIN_CCD`, default 0.05 CCD), `unknown_token`, `token_paused`, `account_denied`,
`account_not_allowed`, `invalid_token_operations`, `unexpected_token_operations_count`,
`unexpected_token_operation`, `unexpected_transaction_type`, `agent_has_no_wallet`,
`payto_not_agent_wallet`, `energy_over_cap`, `energy_over_margin` (total energy above twice what
the transfer costs at the SDK's execution energy for its type, signatures and size included),
`invalid_sender_signature` (checked against the sender's keys on chain before the payment takes a
queue lane or a budget; also when the node does not know the sender), `payment_id_conflict`,
`owner_budget_exceeded`, `global_cap_exceeded`, `insufficient_float`, `chain_unavailable`,
`payer_queue_full`, `request_in_progress`, `reservation_released`, `internal_error`. Then the
official `@x402/concordium` reasons apply, as bare codes (for example `transaction_expired`,
`expiry_too_far_in_future` with `errorMessage: "max offset is 300s"`, `invalid_sender_signature`,
`preflight_nonce_mismatch`, `preflight_insufficient_funds`, `submission_failed`). A transfer that
reached the chain and failed there answers `transaction_rejected` ("the transfer was rejected on
chain: <reason>"), and one not final within `FINALIZATION_TIMEOUT_MS` answers
`finalization_timeout`, both naming the `transaction`: the same codes as after a restart, below.

Idempotency: settling the same payment id with the same payload again returns the recorded
`SettleResponse`; `/verify` of a settled payment answers
`{ "isValid": true, "payer", "extra": { "settled": true, "transaction": "<tx hash>" } }`. Both
happen only when the presented requirements are the ones the payment accepted (the static policy
checks: scheme, network, `accepted` = presented network, asset, amount and payTo, fee payer,
`sellerToken`); otherwise the answer is the policy's reason (for example `accepted_mismatch`), a
`/settle` failure with no transaction, so a settlement never reads as paid to another payee or price. The replay happens before any
chain state is read again. `/verify` reserves nothing: transfers signed with one sender nonce all
verify until one of them executes. The same id with another payload is
`payment_id_conflict`, unless the earlier attempt never reached the chain (for example a stale
nonce): a rebuilt payment may reuse the id. Settlements from one payer account (every alias of it)
run one at a time.

Restarts: the transfer is co-signed and submitted inside the x402 scheme's `settle`; the
facilitator writes its hash to the ledger just before the submission. If the process stops after
that, settling the same payment again (or `recover()` at start) asks the node for that hash: a
transfer the node has is awaited and its `SettleResponse` recorded and returned (`success: true`
with that `transaction`; a transfer rejected on chain answers `success: false`,
`errorReason: "transaction_rejected"`, naming it); a transfer the node does not know is released
and the payment is settled normally. The signed transfer can execute only once (its nonce), so
nothing is paid twice. While the transfer is not final yet, the answer is `success: false` with
`errorReason: "finalization_timeout"` and its `transaction`; while the node cannot say whether it
has the transfer, `errorReason: "chain_unavailable"` with its `transaction`, and nothing is
released. Retry the same payment in both cases.

## `POST /redeem`

Request:

```json
{ "tabId": "1", "transaction": "<hex, see Transactions>" }
```

The transaction must be a sponsored `tab_bureau.settleTab` whose parameter is
`encodeSettleTabParams({ close, buyerSig, ackSig })`, sent by the tab's buyer wallet
(`lineOf(tab.line_id).buyer_wallet`, or the line owner when the line has none), attaching exactly the
amount due: `Σ over all lanes max(recorded, stated charged_cumulative) − tab.settled_total`.

`200`:

```json
{ "txHash": "<64 hex>", "blockHash": "<64 hex>", "amount": "<microCCD>" }
```

Errors:

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_request`, `invalid_json`, `invalid_transaction`, `missing_sender_signature`, `sponsor_signature_present`, `energy_too_low`, `transaction_expired`, `expiry_too_far`, `invalid_parameter`, `tab_id_mismatch` | malformed request or transaction |
| 403 | `invalid_sender_signature` (checked first, see Transactions), `not_sponsored_by_us`, `sponsor_as_sender`, `energy_over_cap`, `energy_over_margin`, `wrong_instance`, `entrypoint_not_allowed`, `wrong_domain`, `sender_not_buyer`, `sponsor_as_payee`, `amount_mismatch` (with `due`) | policy |
| 404 | `tab_not_found`, `line_not_found` | |
| 409 | `tab_closed`, `nonce_mismatch` (with `expectedNonce`), `request_conflict`, `duplicate_request`, `request_in_progress`, `reservation_released` | |
| 413 | `body_too_large` | |
| 422 | `nothing_due`, `total_mismatch`, `lane_regressed`, `lane_out_of_range`, `lanes_not_increasing`, `dry_run_failed` (with `rejectCode`, `reason`, `bureauError`), `transaction_rejected` (with `txHash`, `blockHash`, `rejectCode`, `bureauError`) | the contract would or did reject it |
| 429 | `owner_budget_exceeded`, `global_cap_exceeded`, `payer_queue_full`, `rate_limited` | budgets and limits |
| 502 | `submission_failed` | the node refused the transaction |
| 503 | `insufficient_float`, `chain_unavailable` (with `txHash` when a submission's fate is unknown) | the sponsor cannot pay, or the node is unreachable |
| 504 | `finalization_timeout` (with `txHash`) | submitted, not yet finalized: retry the same request |

`bureauError` is the spec §3.11 name of `rejectCode` (for example `-7325` → `AmountMismatch`).

## `POST /sponsor/submit`

Request:

```json
{ "transaction": "<hex, see Transactions>" }
```

Allow-listed: `tab_bureau.openTab` (parameter `encodeOpenTabParams`; sender = the line owner or its
buyer wallet) and `tab_bureau.closeTab` (parameter `encodeCloseTabParams(tabId)`; sender = the line
owner, buyer wallet, seller owner or seller wallet), on the configured bureau, with no attached CCD.

`200`: `{ "txHash": "<64 hex>", "blockHash": "<64 hex>" }`.

Errors: as `/redeem`, plus `403 nonzero_amount`, `403 sender_not_party`; without the settleTab-only
codes (`amount_mismatch`, `nothing_due`, lane and total codes, `sender_not_buyer`,
`tab_id_mismatch`).

## `POST /sponsor/build`

A sponsor-first transaction for Browser Wallet `sendSponsoredTransaction`. Request:

```json
{
  "sender": "<owner account>",
  "contract": { "index": "<bureau index>", "subindex": "0" },
  "entrypoint": "openLine" | "registerSeller" | "closeLine",
  "parameter": "<hex: encodeOpenLineParams / encodeRegisterSellerParams / encodeCloseLineParams>"
}
```

The facilitator checks the pair is allow-listed, decodes the parameter strictly (`openLine`: the
terms name `sender` as owner and our genesis and bureau; `closeLine`: the line belongs to `sender`),
dry-runs it with `sender` as invoker, and builds a sponsored `UpdateContract` with execution energy
`ceil(used × 1.2)`, the sender's next nonce and an expiry `BUILD_EXPIRY_SECONDS` (default 300) ahead.

`200`:

```json
{
  "sponsoredTransaction": { "version": 1, "header": { "...": "" }, "payload": { "...": "" },
                            "signatures": { "sender": {}, "sponsor": { "0": { "0": "<hex>" } } } },
  "transaction": "<hex of the unsigned body>",
  "sponsorSignature": { "0": { "0": "<hex>" } },
  "expiry": 1795000000,
  "nonce": "7",
  "energy": "3790",
  "sponsor": "<sponsor address>"
}
```

- Browser Wallet: `provider.sendSponsoredTransaction(AccountAddress.fromBase58(sender),
  Transaction.signableFromJSON(sponsoredTransaction))` (JSON with bigints as numbers).
- Other signers: `transaction` is hex of `AccountTransactionV1.serializeHeader(header) ‖
  Payload.serialize(payload)`. Sender and sponsor both sign `SHA-256(31 zero bytes ‖ 0x01 ‖ these
  bytes)`; submit the block item with both signature maps.

Repeating the same request for the same nonce while the build has at least 60 s left returns the same
build. A new build for the same `(sender, nonce)` replaces the old reservation (only one can
execute); the sender is the account, so every alias of it shares the one build per nonce.

The facilitator never learns whether the wallet submitted a build. A build counts against its
day's budgets at its estimate and is reported apart in `/metrics` (`facilitator_ledger_built_*`),
not in the on-chain counts or fees.

Anyone may ask for a build naming any account (the wallet signs it later), so builds never wait in
the queue lane the account's settlements and payments use. The checks above run first; then the
builds naming one account (every alias of it) run one at a time in a lane of their own, with at most
`MAX_QUEUE_DEPTH` (default 8) running or waiting (`429 payer_queue_full`).

Errors: `400 invalid_request`, `400 invalid_parameter` (the parameter does not decode);
`403 sponsor_as_sender`, `403 wrong_instance`, `403 entrypoint_not_allowed`, `403 wrong_domain`,
`403 sender_not_owner`, `403 energy_over_cap`; `404 line_not_found`; `422 dry_run_failed`; `429`
budget codes, `429 payer_queue_full`, `429 rate_limited`; `503 insufficient_float`,
`503 chain_unavailable` (also when the line of a `closeLine` cannot be read).

## `POST /relay`

Sends an allow-listed bureau call from the relay account R, which pays its own fee. Request:

```json
{ "entrypoint": "reportDefault" | "pruneExpired", "parameter": "<hex>" }
```

- `reportDefault`: `encodeReportDefaultParams` with `reportSig` set (a seller-signed `ReportV1`,
  spec §2.8); the tab must exist and not be Closed. `reportSig` must verify over the `ReportV1` the
  contract rebuilds from the call (our genesis and bureau, the tab, the cycle, the hash of exactly
  these vouchers, `issued_at` = the end of the cycle) under the key the contract checks: the
  seller's current pinned session key (`sellerOf`) while the seller agent still belongs to the
  tab's seller owner, else the key the tab snapshotted at `openTab`. Otherwise `403
  invalid_report_sig`, so only reports a seller signed wait for the relay lane. Budgeted to the
  tab's seller owner.
- `pruneExpired`: `encodePruneExpiredParams(keys)` with 1–64 distinct keys, **every one prunable
  now** by `standingOf`: nothing open (`open_limits = 0`, `open_defaults = 0`) and a flag that was
  set and ran out at least 60 s ago by the facilitator's clock. The contract skips any other key,
  so such a call would cost the relay a fee and change nothing: it is refused with
  `422 nothing_to_prune` and `key` (the index of the first key that is not prunable). Filter keys
  with `isPrunable` (`@opentab/seller`) first. Prunes have their own daily cap.

Both are checked before the call waits for the relay account's one queue lane; a prune's keys are
read again in the lane, in case an earlier prune pruned them.

`200`: `{ "txHash": "<64 hex>", "blockHash": "<64 hex>" }`. The same `(entrypoint, parameter)` again
returns the recorded response. Errors: `400 invalid_request`, `400 invalid_parameter` (also a key
named twice), `400 missing_report_sig`, `403 entrypoint_not_allowed`, `403 invalid_report_sig`,
`404 tab_not_found`, `409 tab_closed`, `409 request_in_progress`, `409 reservation_released`,
`422 nothing_to_prune` (with `key`), `422 dry_run_failed`, `422 transaction_rejected`,
`429 owner_budget_exceeded`, `429 global_cap_exceeded` (the prune cap, or the reports' part of the
relay cap), `429 payer_queue_full`, `429 rate_limited`, `503 prune_unavailable` (the chain port
cannot read standing records), `503 chain_unavailable` (also when a standing or seller record cannot
be read), `502`, `504` as above.

`POST /ledger/paid-calls` was removed on 29 Nov 2026: nothing called it, and a retried report
counted its calls twice. Paid calls are what each settlement or exact payment recorded.

## `GET /healthz`

`200 { "status": "ok" | "degraded", "alarms": ["sponsor_low_float", ...], "commit": "<hex>",
"database": "ok", "sponsor": { "address", "balanceMicroCcd", "lowFloat" }, "relay": { ... } }`, or
`503` with `"status": "down"` when the database or the node is unreachable: `"database":
"unavailable"`, or `"sponsor": { "address", "error": "unavailable" }` (the error itself is logged).
`commit` is the commit the image was built from (`OPENTAB_COMMIT`, 7 to 64 hex characters), absent
when unknown. Per-client limits apply.

## `GET /metrics`

Not public. With `METRICS_PORT` set, only a second listener on that port serves it (keep that
port off the public domain) and `PORT` answers `404`. Without it, behind Railway, only callers on
the private network (no `X-Real-IP` or `X-Forwarded-For`, such as the indexer's scraper) get it on
`PORT`; a request through the public edge gets `404 not_found`. Outside Railway it is served on
`PORT`.

Prometheus text: `facilitator_http_requests_total{route,status}`,
`facilitator_transactions_total{kind,outcome}`, `facilitator_fees_micro_ccd_total{payer}`,
`facilitator_paid_calls_total{kind}`, `facilitator_idempotent_replays_total{kind}`,
`facilitator_rate_limited_total{route}` (one of the POST routes or `/healthz`, else `other`),
`facilitator_balance_micro_ccd{account}`,
`facilitator_low_float{account}`, and ledger gauges (read at most every 30 s)
`facilitator_ledger_onchain_transactions`, `facilitator_ledger_rejected_transactions`,
`facilitator_ledger_fees_micro_ccd`, `facilitator_ledger_fees_micro_eur`,
`facilitator_ledger_paid_calls`, `facilitator_ledger_today_micro_eur`,
`facilitator_ledger_built_transactions` and `facilitator_ledger_built_today_micro_eur` (builds,
which are not in the on-chain counts or fees), `facilitator_paid_calls_per_tx_milli` (paid calls
per on-chain transaction × 1000).

## Budgets

Costs are estimated before submission from the transaction's energy limit at the chain's
`euroPerEnergy` and `microGTUPerEuro`, and replaced by the fee the chain charged once finalized.
Per UTC day, each limit over its own pool of the day's transactions (`429 owner_budget_exceeded`
or `429 global_cap_exceeded` with a message naming the limit):

- `OWNER_DAILY_BUDGET_EUR` per owner account (every alias of it) in each pool separately: the line
  owner's settlements (`/redeem`); the other sponsored kinds (the line owner for `openTab`, the
  closing party's owner for `closeTab`, the sender for `/sponsor/build`, the payer for `exact`); and
  the relayed reports of a seller owner listed in `RELAY_RESERVED_OWNERS`. An owner's x402
  payments never use up its settlements;
- `RELAY_OWNER_DAILY_EUR` (default 0.50) on the relayed reports of every other seller owner. It may
  be at most half of the report cap those owners share, so one seller owner cannot use up the
  reports of the others;
- `SPONSOR_DAILY_CAP_EUR` on everything the sponsor pays. Of it, `REDEEM_RESERVED_DAILY_EUR`
  (default 8) is kept for `/redeem`: x402 `exact`, `/sponsor/submit` and `/sponsor/build` together
  stop at the cap less that, so they cannot crowd out settlements;
- `RELAY_DAILY_CAP_EUR` on everything R pays: `RELAY_PRUNE_DAILY_CAP_EUR` (default 0.25) of it for
  relayed prunes, the rest for relayed reports, so neither can use up the other. Of the report cap,
  `RELAY_RESERVED_DAILY_EUR` (default 2) is kept for the seller owners in `RELAY_RESERVED_OWNERS`
  (comma-separated addresses; the operator's own sellers): every other owner's reports stop at the
  report cap less that. Nothing is kept when the list is empty;
- a fee payer whose available balance cannot cover the estimate gets `503 insufficient_float`;
  below `LOW_FLOAT_CCD` the low-float alarm is raised.
