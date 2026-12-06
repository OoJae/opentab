# Scheme: `batch-settlement` on `Concordium`

Status: draft 0.4 (6 Dec 2026), for ccd-tab/v1 draft 0.8 (draft 0.4 adds EVM buyer session keys, ccd-tab §2.0). This document binds the upstream x402
[`batch-settlement`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/batch-settlement/scheme_batch_settlement.md)
scheme to Concordium. Every byte that is signed, hashed or sent to the contract is defined in
[`ccd-tab-v1.md`](ccd-tab-v1.md) (cited below as "ccd-tab §n"); this document says how those
messages travel in x402 and what each party must check. The reference implementation is
`packages/x402-batch-settlement-concordium` (x402 scheme interfaces of `@x402/core` 2.31.0), over
`packages/client` (buyer), `packages/seller` and `services/tab-gate` (seller), and
`services/facilitator` (redemption). The text proposed upstream is a self-contained version of this
document; see [Upstream proposal](#upstream-proposal).

## Summary

The `batch-settlement` scheme on Concordium is a **credit-backed** binding in which **the seller
underwrites** (see [Trust model](#trust-model)). The owner of a buyer agent opens one credit line
for the agent in the `tab_bureau` contract. The agent opens a *tab* with each seller after a mutual
handshake. It then pays every call with an off-chain `VoucherV1`, signed by a session key that the
line pins in the CIS-8 key registry. The seller answers each voucher with a signed `ReceiptV1`, so
no call needs a chain transaction. Once per cycle the buyer sends one sponsored
`tab_bureau.settleTab`. That transaction forwards exactly the CCD due to the seller's wallet and
records the settlement in the same step.

A buyer that skips its tab is proven in default on-chain from its own vouchers. From then on,
every seller that reads the bureau refuses it.

| | |
|---|---|
| **Scheme** | `batch-settlement` |
| **Networks** | `ccd:4221332d34e1694168c2a0c0b3fd0f27` (testnet), `ccd:9dd9ca4d19e9393877d2c44b70f89acb` (mainnet). The CAIP-2 reference is the first 16 bytes of the genesis hash in hex. `tab_bureau` is deployed on testnet only. |
| **Binding** | `extra.binding = "ccd-tab/v1"` |
| **Asset** | native CCD (`"CCD"`); amounts are microCCD (1 CCD = 1 000 000), `u64` decimal strings |
| **Commitment** | `VoucherV1` per call; `CloseVoucherV1` per settlement (ccd-tab §2.4, §2.6) |
| **Commitment identifier** | `commitmentId = SHA-256(VoucherV1 bytes)`, 32 bytes, lowercase hex on the wire |
| **Trust model** | credit-backed, seller-underwritten; no intermediary guarantees repayment |
| **Redemption** | the buyer, once per cycle: one sponsored `tab_bureau.settleTab` that forwards the CCD atomically |
| **Dynamic pricing** | yes: the voucher authorizes `max_price`; the receipt states `charged ≤ max_price` |
| **Voucher management** | by the resource server (the seller); the facilitator holds no voucher state |

---

## Tab lifecycle

### On-chain components

- **CIS-8004 Agent Registry.** Buyer and seller are registered agents, each with an owner account and
  an `agentWallet` account.
- **CIS-8 key registry.** An agent's owner binds an ed25519 **session key** under namespace
  `ccdtab:session-v1`, or, for a buyer, an EVM key under `eip155:<chain id>` (ccd-tab §1.2).
  Session keys sign vouchers, receipts and closes; wallet keys never sign per call.
- **`tab_bureau`** (ccd-tab §3), named by `extra.bureau` in every requirement. It records sellers,
  lines and tabs, verifies settlements and defaults, and answers `check_spend`. It holds no value
  between transactions.

### Credit line (once per agent)

The agent's human owner approves `LineTermsV1` (ccd-tab §2.1) once. The approval combines a Concordium
Verify & Access V1 eligibility proof, whose `contextString` is the terms hash, with the owner's
signature on `openLine`. `openLine` pins the agent's buyer **session key**: an `ExternalKeyId` with
namespace `ccdtab:session-v1`, key type `ed25519`, or namespace `eip155:<chain id>`, key type
`secp256k1-compressed` (ccd-tab §1.2), bound to the owner in CIS-8. It also checks the
owner's identity policy and standing (ccd-tab §3.7). The line sets the total limit, the per-seller
limit, the longest cycle and the expiry.

### Opening a tab (once per seller)

The buyer agent and the seller agent run the handshake (ccd-tab §5) and both sign `TabAgreementV1`
(ccd-tab §2.3). The agreement fixes the limit, `cycle_ms`, `grace_ms`, `max_lanes` (1..16), the
seller's snapshot wallet, the price schedule hash and the terms hash. The buyer's wallet then sends
one sponsored `tab_bureau.openTab`. From the 402 offer, the buyer learns the bureau instance, the
seller's agent token and the terms URL (`extra`, below).

### Requests and vouchers

A tab has `max_lanes` independent **lanes**. Each lane carries at most one call without a receipt,
so a tab runs up to `max_lanes` calls at once. For each call the buyer takes a free lane and signs
the `VoucherV1` that continues that lane's last verified receipt:

- `seq` is the last receipt's `seq` + 1 (1 on an unused lane);
- `acked_cumulative` is the last receipt's `charged_cumulative` (0 on an unused lane);
- `prev_receipt_hash` is H(last receipt) (32 zero bytes on an unused lane);
- `max_price` is the requirement's `amount`;
- `request_hash` is H(method ‖ " " ‖ path-and-query ‖ "\n" ‖ body);
- `issued_at` is now, and later than the `issued_at` of the lane's previous voucher (ccd-tab
  §2.4: on each lane it strictly increases, so at most one voucher per lane is dated exactly at a
  cycle's end).

The seller serves the call, signs `ReceiptV1` with `charged ≤ max_price` and
`charged_cumulative = acked_cumulative + charged`, and returns it. The buyer verifies the receipt
against the exact response bytes before the lane moves on.

### Settlement (once per cycle)

Calls fall into cycles: cycle c is `[opened_at + c·cycle_ms, opened_at + (c+1)·cycle_ms)`. The buyer
sends a `CloseVoucherV1` (ccd-tab §2.6) to the seller. The close states every lane that is ahead of
its on-chain record and the resulting total. The seller answers with a `CloseAckV1` (ccd-tab §2.7)
when the close matches its receipts. The buyer's wallet then sends one sponsored `settleTab` that
attaches exactly `total − settled_total` (see [Redemption](#redemption)).

### Default

A seller whose receipted charges stay unsettled past a cycle's grace period refuses new calls (403
`past_due`). Once the report window opens, the seller calls `reportDefault` with the buyer's own
highest voucher per lane (ccd-tab §3.7). The tab becomes Defaulted, and the owner's standing key is
flagged at every seller that reads the bureau. A later `settleTab` that covers the proven total cures
the tab.

---

## 402 Response (`PaymentRequirements`)

The seller offers the tab in `accepts` of its `402 Payment Required` answer. The `PAYMENT-REQUIRED`
header is base64 of the JSON `PaymentRequired`. In this repository, tab-gate (and
`@opentab/seller`'s `tabPayment`) sends this exact object, key order included, optionally after an
`exact` accept for one-off CCD payments (ccd-tab §4):

<!-- wire: tab-gate-payment-required -->
```json
{
  "x402Version": 2,
  "error": "payment_required",
  "resource": { "url": "<the resource URL at the seller's public origin>" },
  "accepts": [
    {
      "scheme": "exact",
      "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
      "asset": "CCD",
      "amount": "<microCCD, u64 decimal>",
      "payTo": "<seller agentWallet, base58check>",
      "maxTimeoutSeconds": 300,
      "extra": { "feePayer": "<facilitator sponsor account>", "sellerToken": "<CIS-8004 token id, u64 decimal>" }
    },
    {
      "scheme": "batch-settlement",
      "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
      "asset": "CCD",
      "amount": "<the most one call may charge, microCCD>",
      "payTo": "<seller agentWallet, base58check>",
      "maxTimeoutSeconds": 60,
      "extra": {
        "binding": "ccd-tab/v1",
        "bureau": { "index": "<tab_bureau index, u64 decimal>", "subindex": "0" },
        "sellerToken": "<CIS-8004 token id, u64 decimal>",
        "termsUrl": "<seller origin>/.well-known/ccd-tab/terms",
        "maxPricePerCall": "<same as amount>"
      }
    }
  ]
}
```

The body of that 402 is a JSON error (a seller that offers no `exact` accept says only
`this route is paid; open a tab`):

<!-- wire: tab-gate-402-body -->
```json
{ "error": "payment_required", "message": "this route is paid; open a tab or pay exact" }
```

`resource.url` is the URL the buyer requested, on the seller's public origin, not the private
address a proxy may have forwarded the request to.

| Field | Type | Required | Description |
|---|---|---|---|
| `asset` | string | yes | `"CCD"`. ccd-tab/v1 settles native CCD only. |
| `amount` | string | yes | The most one call may charge, in microCCD. It becomes the voucher's `max_price`. |
| `payTo` | string | yes | The seller's CIS-8004 agentWallet. This is informative: a settlement always pays the tab's **snapshot** seller wallet, which the handshake checks against this value and `openTab` checks on-chain. |
| `maxTimeoutSeconds` | number | yes | 60. A voucher is accepted only when dated at most 120 s before and 15 s after the seller's clock (see [Verification](#verification-rules)). |
| `extra.binding` | string | yes | `"ccd-tab/v1"`. |
| `extra.bureau` | object | yes | The `tab_bureau` instance as `{ index, subindex }`, `u64` decimal strings. Every message names it. |
| `extra.sellerToken` | string | yes | The seller agent's CIS-8004 token id. |
| `extra.termsUrl` | string | yes | The seller's terms document. Its SHA-256 is every agreement's `terms_hash`. |
| `extra.maxPricePerCall` | string | yes | Equal to `amount`. |
| `extra.corrective` | object | corrective only | See [Corrective 402](#corrective-402). |

`resource.url` and `termsUrl` use the seller's public origin, not a private proxy address, so that a
client can match them to the origin it dialled. OpenTab's reference gateway (tab-gate) builds both
from its configured public URL: `termsUrl` directly, and `resource.url` as that origin plus the
request's path and query, so a gateway reached on a private address behind a proxy still names the
public URL.

A client with no open tab with this seller uses `extra` to open one (handshake at
`<origin>/.well-known/ccd-tab/handshake`, then `openTab`), or pays `exact` instead.

A resource server built on `@x402/core`'s `x402ResourceServer` with this package's server scheme
sends the same `batch-settlement` accept, byte for byte. It builds the accept with
`@opentab/seller`'s `batchSettlementRequirement`. Only the surrounding object differs: the SDK's
`error` text and `resource` fields.

<!-- wire: x402-payment-required -->
```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": { "url": "<the resource URL at the seller's public origin>", "description": "<route description>", "mimeType": "<route mime type>" },
  "accepts": [
    {
      "scheme": "batch-settlement",
      "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
      "asset": "CCD",
      "amount": "<the most one call may charge, microCCD>",
      "payTo": "<seller agentWallet, base58check>",
      "maxTimeoutSeconds": 60,
      "extra": {
        "binding": "ccd-tab/v1",
        "bureau": { "index": "<tab_bureau index, u64 decimal>", "subindex": "0" },
        "sellerToken": "<CIS-8004 token id, u64 decimal>",
        "termsUrl": "<seller origin>/.well-known/ccd-tab/terms",
        "maxPricePerCall": "<same as amount>"
      }
    }
  ]
}
```

---

## Client: Payment Construction

### Commitment: `VoucherV1`

The commitment for one call is the 172-byte `VoucherV1` of ccd-tab §2.4. All integers are
little-endian:

```
VoucherV1 ::= "CCD-TAB/v1/voucher"       18 bytes, the domain tag
              genesis: Hash               32   chain genesis hash
              bureau: ContractAddress     16   index u64 ‖ subindex u64
              tab_id: u64                  8
              lane: u16                    2   0 <= lane < max_lanes
              seq: u64                     8   1, 2, 3, ... per lane
              acked_cumulative: Amount     8   the lane's total from receipts 1..seq-1
              max_price: Amount            8   the most this call may charge
              request_hash: Hash          32   H(method ‖ " " ‖ path-and-query ‖ "\n" ‖ body)
              prev_receipt_hash: Hash     32   H(ReceiptV1 of seq-1); zero for seq = 1
              issued_at: Timestamp         8   ms since the Unix epoch
```

The buyer's session key signs these bytes in the scheme its pinned key id names (ccd-tab §2.0):
ed25519 over the bytes with no other prefix, or, for an EVM key, EIP-191 `personal_sign` over the
same bytes as a 64-byte low-S `r‖s`. Either way `sig` is 64 bytes. The key is held by
`keyd`. Before keyd signs, it checks the domain, that `seq` continues the lane, that the tab total
stays within `settled_total + limit`, and an optional per-cycle budget. It also persists the lane's
high-water mark durably.

**Audience and resource binding.** A voucher can be spent only with the seller of its tab:
`tab_id` names an on-chain agreement with exactly one seller token, snapshot wallet and seller key.
It pays only for the request it names, through `request_hash` (method, path and query, body).
`genesis` and `bureau` bind it to one chain and one contract instance. The domain tag keeps it from
being replayed as any other ccd-tab message.

### `PAYMENT-SIGNATURE`

`PAYMENT-SIGNATURE` is base64 (standard alphabet, with padding) of a JSON object. The `payload` of
a tab call is the same in every form: `tabId` is a `u64` decimal string, `lane` a number, `voucher`
the lowercase hex of the `VoucherV1` bytes, and `sig` the lowercase hex of the signature.

**x402 v2 form.** This is the standard `PaymentPayload`, as `@x402/core`'s `x402Client` builds it
with this package's client scheme. Servers MUST accept it:

<!-- wire: x402-payment-signature -->
```json
{
  "x402Version": 2,
  "payload": {
    "tabId": "<u64 decimal>",
    "lane": 0,
    "voucher": "<hex(VoucherV1), 344 characters>",
    "sig": "<hex(64-byte session signature), 128 characters>"
  },
  "resource": { "url": "<the 402's resource.url>" },
  "accepted": {
    "scheme": "batch-settlement",
    "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    "asset": "CCD",
    "amount": "<the most one call may charge, microCCD>",
    "payTo": "<seller agentWallet, base58check>",
    "maxTimeoutSeconds": 60,
    "extra": {
      "binding": "ccd-tab/v1",
      "bureau": { "index": "<tab_bureau index, u64 decimal>", "subindex": "0" },
      "sellerToken": "<CIS-8004 token id, u64 decimal>",
      "termsUrl": "<seller origin>/.well-known/ccd-tab/terms",
      "maxPricePerCall": "<same as amount>"
    }
  }
}
```

`accepted` is the accept the client chose, copied from the 402. `resource` copies the 402's
`resource`. When the 402 declared `extensions`, `x402Client` adds an `extensions` key after
`payload`.

**Compact form.** `@opentab/client`'s `Tab.fetch` sends this form today (ccd-tab §4). tab-gate
accepts both forms; when a header has both `scheme`/`network` and `accepted`, they must agree.
`@x402/core`'s resource server requires `accepted` and does not accept the compact form (see
[Deviations](#deviations-from-x402-v2)).

<!-- wire: compact-payment-signature -->
```json
{
  "x402Version": 2,
  "scheme": "batch-settlement",
  "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  "payload": {
    "tabId": "<u64 decimal>",
    "lane": 0,
    "voucher": "<hex(VoucherV1), 344 characters>",
    "sig": "<hex(64-byte session signature), 128 characters>"
  }
}
```

tab-gate rejects a header longer than 4096 characters or with unknown top-level keys (`400
malformed_payment`). The allowed keys are `x402Version`, `scheme`, `network`, `accepted`,
`resource`, `extensions` and `payload`.

Requests carry `accept-encoding: identity`, because the receipt hashes the response bytes exactly as
received.

---

## Server: Verification, Storage and Receipts

The seller owns all per-tab state. In this draft the seller manages its own vouchers: its store is
authoritative, and the facilitator holds no voucher state. A third party cannot decide a voucher,
because lane continuity and idempotency depend on the seller's receipts.

### Verification rules

The seller MUST check each voucher in this order and refuse at the first failure, with the code in
parentheses (see [Error codes](#error-codes)). `@opentab/seller`'s `SellerEngine.begin` implements
these checks.

1. **Shape.** The header and payload parse strictly; `tabId` and `lane` match the voucher
   (`malformed_payment`). The scheme is `batch-settlement` (`unsupported_scheme`) and the network
   is the seller's (`wrong_network`).
2. **Domain.** `genesis` and `bureau` are the seller's (`wrong_domain`).
3. **Request binding.** `request_hash` equals H(method ‖ " " ‖ path-and-query ‖ "\n" ‖ body) of the
   request as received, over the raw body bytes (`request_hash_mismatch`).
4. **Idempotency.** If `commitmentId` is known, the seller replays the stored receipt (and the
   stored response when it kept it) and charges nothing again. The same voucher presented with a
   different signature is `voucher_conflict`. One still in flight is `voucher_in_flight`, unless
   it has been in flight for more than 120 s; then the seller serves it again.
5. **Freshness.** `now − 120 s ≤ issued_at ≤ now + 15 s` (`voucher_stale`, with the seller's
   `now`). A seller may allow less ahead, never more than it allows behind. The contract allows 60 s
   of slack after a close request or a line's expiry when it picks the last cycle a seller may
   report (ccd-tab §3.8), so a voucher dated further ahead could carry calls no report reaches.
6. **The tab.** `tabOf(tab_id)` exists (`unknown_tab`) and is with this seller's token
   (`wrong_seller`). The lane is below `max_lanes` (`lane_out_of_range`), and
   `issued_at ≥ opened_at` (`voucher_stale`). `issued_at` is before the tab's
   `close_requested_at`, if a close was requested (`tab_not_active`), and before the line's
   `valid_until` (`line_expired`), so a buyer cannot date calls past the point where its credit
   stops.
7. **The pinned CIS-8 session key.** The signature verifies over the voucher bytes against
   `lineOf(tab.line_id).session_key`, in that key's scheme (ccd-tab §2.0). That key must be a
   buyer session key of ccd-tab §1.2: `ccdtab:session-v1` / `ed25519` / 32 bytes, or
   `eip155:<chain id>` / `secp256k1-compressed` / 33 bytes (`key_not_bound`). A signature of the
   other scheme does not verify (`bad_signature`). `tab_bureau` pinned this key at
   `openLine` and re-checks its CIS-8 binding in `check_spend`.
8. **Price.** `max_price ≥ amount` (`max_price_too_low`).
9. **Standing.** `check_spend(tab_id, 0)` is Go, from a cache of at most 30 s that finalized
   bureau and registry events invalidate. A NoGo reason is refused in snake_case:
   `tab_not_active`, `line_not_active`, `line_expired`, `owner_defaulted`, `registry_changed`,
   `agent_revoked`, `owner_changed`, `key_revoked_or_displaced`, `seller_not_active`, `over_limit`.
10. **Lane continuity**, under a per-tab lock. Another call in flight on the lane is `lane_busy`.
    Then `seq` = last receipted + 1, `acked_cumulative` = the last receipt's `charged_cumulative`,
    and `prev_receipt_hash` = H(last receipt). Otherwise the seller answers a corrective
    `lane_out_of_sync`.
11. **PastDue.** The latest cycle whose grace has passed (`now > end + grace_ms`) must have no
    receipted charges that `settled_total` leaves uncovered (`past_due`).
12. **Limit.** `amount_after` is the receipted totals of all lanes, plus the prices of live calls
    in flight on other lanes, plus this `amount`. `check_spend(tab_id, amount_after)` must be Go,
    which means `amount_after − settled_total ≤ limit` (`over_limit`).
13. **Unproven charges** (optional seller policy). `reportDefault` proves only what a later voucher
    acknowledges, so the last call on each lane is never provable. A seller MAY bound the charges
    no voucher it holds acknowledges yet: each other lane's last receipt or in-flight reservation,
    plus this `amount`, beyond `settled_total`. Above its bound it refuses `unproven_limit`, and the
    call is not claimed or charged.

The seller then claims the call in its store and serves it.

### Storage and the commitment identifier

- **`commitmentId = SHA-256(VoucherV1 bytes)`.** The preimage is the whole encoded voucher,
  domain tag included, exactly as `@opentab/codec`'s `encodeVoucherV1` produces it, so this is
  `H(VoucherV1)` of ccd-tab §2.4. It is the `voucher_hash` of the receipt and the
  `commitmentId` of the payment response.
- **Idempotency keyed by `commitmentId` is normative.** A seller MUST store every admitted voucher
  under its `commitmentId`, uniquely, and also uniquely by `(tab_id, lane, seq)`. A repeated
  voucher MUST get the original receipt back and MUST NOT be charged twice. A voucher still in
  flight MUST NOT be served twice at once. The store keeps, per call, the voucher and its
  signature (the default evidence), the receipt and its signature, the claim time, the price
  reserved, and the response when it is small enough (256 KiB by default) to replay.
- **Every admitted call gets a receipt**, also when the route fails (charged 0 by default), so the
  buyer's lane moves on. A call in flight longer than 120 s is stale. A replay of the same voucher
  serves it again. A different voucher on that lane first closes the stale call with a zero-charge
  receipt, and the stale call stops counting against the limit.

### Receipts: `ReceiptV1`

The seller's session key signs `ReceiptV1` (ccd-tab §2.5, 172 bytes): the voucher's `tab_id`,
`lane` and `seq`, `voucher_hash = commitmentId`, `response_hash = H(response body)` over the exact
bytes sent, `charged ≤ max_price`, `charged_cumulative = acked_cumulative + charged`, and
`issued_at`. With dynamic pricing, `charged` may be lower than `amount`.

### `PAYMENT-RESPONSE`

The answer to a paid call carries `PAYMENT-RESPONSE`, base64 of a JSON object holding the **receipt
object** `{ commitmentId, charged, receipt, sig }`. `commitmentId` and `receipt` are lowercase hex,
`charged` is a `u64` decimal string, and `sig` is the seller's signature over the receipt bytes.

**tab-gate** sends the receipt object as the whole header (ccd-tab §4):

<!-- wire: tab-gate-payment-response -->
```json
{
  "commitmentId": "<hex(SHA-256(VoucherV1)), 64 characters>",
  "charged": "<microCCD, u64 decimal>",
  "receipt": "<hex(ReceiptV1), 344 characters>",
  "sig": "<hex(64-byte session signature), 128 characters>"
}
```

**An x402 SDK resource server** returns an x402 `SettleResponse`. It sets no `transaction`, because
no value moves per call, and puts the same receipt object in `extra`, which carries the commitment
identifier the generic scheme requires. This mirrors the EVM binding's voucher-only response
(`transaction` and `amount` empty):

<!-- wire: x402-payment-response -->
```json
{
  "success": true,
  "transaction": "",
  "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  "amount": "",
  "extra": {
    "commitmentId": "<hex(SHA-256(VoucherV1)), 64 characters>",
    "charged": "<microCCD, u64 decimal>",
    "receipt": "<hex(ReceiptV1), 344 characters>",
    "sig": "<hex(64-byte session signature), 128 characters>"
  }
}
```

The SDK path can replay a stored response only when re-serializing it gives the same bytes. When it
cannot, it adds `"retained": false` to `extra`, and the body is a `response_not_retained` notice.
tab-gate signals the same case with `409 response_not_retained`, which still carries the receipt.

**Client verification rules.** A client MUST accept both forms. Before a lane moves on, the client
MUST check that:

1. the receipt decodes, and has the voucher's `genesis`, `bureau`, `tab_id`, `lane` and `seq`;
2. `voucher_hash = commitmentId` of the voucher it sent;
3. `charged ≤ max_price` and `charged_cumulative = acked_cumulative + charged`;
4. `response_hash` is H(response body as received), unless the seller says the body was not
   retained;
5. the signature verifies under the key the contract would check (ccd-tab §3.7): the seller's
   current `sellerOf` key while the seller record keeps the tab's seller owner, otherwise the tab's
   snapshot seller key (`tabOf(tab_id).seller_key`); after a key rotation the buyer reads the seller
   record again;
6. `commitmentId` and `charged` in the receipt object agree with the receipt.

A receipt that fails any check leaves the lane blocked until a resync from a seller-signed receipt.

### Refusals

| Status (tab-gate) | Status (x402 SDK server) | Codes |
|---|---|---|
| 400 | 402 | `malformed_payment`, `request_too_large` (413 at tab-gate) |
| 402 | 402 | `payment_required`, `unsupported_scheme`, `wrong_network`, `wrong_domain`, `request_hash_mismatch`, `voucher_stale`, `unknown_tab`, `wrong_seller`, `lane_out_of_range`, `bad_signature`, `max_price_too_low`, `lane_out_of_sync` |
| 403 | 402 | `key_not_bound`, the check_spend NoGo reasons, `past_due` |
| 409 | 402 | `lane_busy`, `voucher_conflict` |
| 409 | 402 | `voucher_in_flight`: the voucher **is** on the seller's books |
| 409 | 402 | `unproven_limit` (optional, step 13) |
| 429 | — | `rate_limited`, with `Retry-After`: tab-gate's per-client budget of requests it refused itself, checked before any chain read |
| 503 | 402 | `chain_unavailable` |

tab-gate's refusal body is `{ "error": "<code>", "message": "<text>", ...details }`. A 402 also
carries `PAYMENT-REQUIRED`, whose `error` is the code. The x402 SDK server answers every
verification refusal with 402, `PAYMENT-REQUIRED.error` set to the code, and body
`{ "error": "<code>" }`. A payload whose `accepted` matches no offer is refused by `@x402/core`
itself with the error `No matching payment requirements`.

Every refusal in this table except `voucher_in_flight` comes **before admission**: the voucher is
not on the seller's books, so the buyer rewinds its lane to the last verified receipt and may sign
that `seq` again. `voucher_in_flight` means the seller holds the voucher. Any other answer without a
receipt leaves the buyer unsure whether the seller booked the voucher; examples are a handler
failure after verification or a failed receipt (`receipt_unavailable`). In those cases the lane
waits for the seller's signed lane snapshot (`GET /tab/:id`) before it is used again, or the buyer
resends the same voucher for the same request, which the seller answers idempotently.

### Corrective 402

`lane_out_of_sync` is a corrective refusal. It carries the seller-signed receipt of the voucher's
lane, so a buyer that lost state can resync: tab-gate puts it in
`PAYMENT-REQUIRED.extensions["ccd-tab/v1"].corrective`, and the body lists every lane.

<!-- wire: tab-gate-corrective-extensions -->
```json
{
  "ccd-tab/v1": {
    "corrective": {
      "tabId": "<u64 decimal>",
      "lanes": [{ "lane": 0, "seq": "<u64 decimal>", "receipt": "<hex(ReceiptV1)>", "sig": "<hex(seller signature)>", "voucher": "<hex(VoucherV1)>", "voucherSig": "<hex(buyer signature)>" }]
    }
  }
}
```

An x402 SDK resource server cannot add extensions during scheme enrichment, so it puts the same
object in the `batch-settlement` accept's `extra.corrective`. This mirrors the EVM binding's
corrective-only `extra.channelState`:

<!-- wire: x402-corrective-extra -->
```json
{
  "binding": "ccd-tab/v1",
  "bureau": { "index": "<tab_bureau index, u64 decimal>", "subindex": "0" },
  "sellerToken": "<CIS-8004 token id, u64 decimal>",
  "termsUrl": "<seller origin>/.well-known/ccd-tab/terms",
  "maxPricePerCall": "<same as amount>",
  "corrective": {
    "tabId": "<u64 decimal>",
    "lanes": [{ "lane": 0, "seq": "<u64 decimal>", "receipt": "<hex(ReceiptV1)>", "sig": "<hex(seller signature)>", "voucher": "<hex(VoucherV1)>", "voucherSig": "<hex(buyer signature)>" }]
  }
}
```

A seller MUST add `voucher` and `voucherSig` to every lane entry, as in the examples above: the hex
of the `VoucherV1` the receipt answers and the buyer's signature over it. Clients MUST ignore lane
fields they do not use.

The client checks the lane receipt (domain, tab, lane, `seq ≥ 1`, signed by the tab's seller key)
and the voucher with it: the voucher hashes to the receipt's `voucher_hash`, sits at its tab, lane
and `seq`, carries the buyer's own signature, and the receipt charges at most its `max_price` with
`charged_cumulative = acked_cumulative + charged`. An entry that fails, or that lacks the voucher,
leaves the lane blocked; an entry older than the lane's head never moves it back. The client then
resyncs keyd's lane from the receipt and its voucher, and keyd checks the same. After a restore of
keyd, whose lanes are then unsynced, this is the only way a lane resyncs; a receipt alone would let
the seller name any debt. The client retries the call once, with the next voucher. A corrective
`extra` is never part of the requirement the client echoes in `accepted`.

`GET /tab/:id` returns the whole lane snapshot (`lanes`, each entry with its voucher as above) with
the receipted, settled and outstanding totals, `settlementDue` and `pastDue`. `GET
/tab/:id?cycle=<n>` returns `lanes` as of the end of cycle `n` instead (each lane's last receipt whose
voucher is dated before that cycle ends) and echoes `cycle`; a value that is not a `u32` decimal is
`400 malformed_request`, and a cycle that ends after every voucher the seller can hold gets the
latest lanes. A buyer that restarted reads it to settle a finished cycle, taking only entries whose
voucher is dated in cycle `n` or earlier. A close never states more than `settled_total + limit`:
`settleTab` takes any total the close states, so the buyer's keyd and client refuse a larger one.

---

## Facilitator Interface

The facilitator uses the standard x402 facilitator interface (`/supported`, `/verify`, `/settle`).
It never receives voucher state, and no value moves per call. Its role in this binding is
redemption: its sponsor account pays the fee of the buyer's `settleTab`. What else a deployment
sponsors is its own policy (see Security considerations, item 9).

**Not hosted yet.** No deployed facilitator serves this interface (29 Nov 2026). OpenTab's
facilitator (`https://pay.useopentab.com/supported`) lists the `exact` scheme only, and buyers
redeem through its `POST /redeem` directly, the endpoint that `POST /settle` below forwards to. The
facilitator scheme of `packages/x402-batch-settlement-concordium` implements this section and runs
in that package's tests only. Until a deployment lists `batch-settlement` in `/supported`, a client
MUST NOT expect it there and redeems through `/redeem`.

### `GET /supported`

<!-- wire: facilitator-supported-kind -->
```json
{
  "x402Version": 2,
  "scheme": "batch-settlement",
  "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  "extra": { "binding": "ccd-tab/v1", "bureau": { "index": "<tab_bureau index, u64 decimal>", "subindex": "0" } }
}
```

`signers["ccd:*"]` lists the sponsor accounts that pay the fee of redemptions. A resource server
checks that the kind names its binding and bureau instance.

### `POST /verify`

- **Voucher payload.** The facilitator runs the checks that need no seller receipts: verification
  rules 1, 2, 5, 6, 7 and 8, plus `check_spend(tab_id, acked_cumulative + amount)` as a lower
  bound of rule 12. A valid answer has `payer`, the buyer wallet or else the line owner, and
  `extra = { commitmentId, tabId, lane, seq }`. **A valid answer is not admission.** Request
  binding, idempotency, lane continuity and PastDue need the seller's store. A resource server MUST
  run them itself, and SHOULD verify vouchers locally (like the EVM binding's locally verified
  vouchers).
- **Redemption payload.** The same checks as `settle` below, without submitting.

### `POST /settle`

`settle` never settles a voucher (`invalid_payload_type`). It settles a **redemption**:

<!-- wire: redeem-payment-payload -->
```json
{
  "x402Version": 2,
  "accepted": {
    "scheme": "batch-settlement",
    "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
    "asset": "CCD",
    "amount": "<the amount due, microCCD>",
    "payTo": "<the tab's snapshot seller wallet>",
    "maxTimeoutSeconds": 300,
    "extra": { "binding": "ccd-tab/v1", "bureau": { "index": "<tab_bureau index, u64 decimal>", "subindex": "0" } }
  },
  "payload": { "type": "redeem", "tabId": "<u64 decimal>", "transaction": "<hex(AccountTransactionV1)>" }
}
```

`transaction` is the wire form of the facilitator's `POST /redeem` (`services/facilitator/API.md`): a
version 1 `UpdateContract` of `tab_bureau.settleTab`. The buyer wallet signs it as sender, and it
names the facilitator's sponsor with no sponsor signature yet. Before forwarding, the facilitator
MUST check all of the following, reading `tabOf(tab_id)` from the bureau at its last finalized
block. A facilitator that cannot read the bureau MUST refuse the redemption rather than skip the
checks that need the tab:

- the entrypoint is `tab_bureau.settleTab` on the bureau in `extra`, and the transaction names one
  of the facilitator's sponsor accounts (`not_sponsored` otherwise);
- the close's `tab_id` is the payload's `tabId`, and its genesis and bureau match;
- the attached amount is non-zero and equal to `amount`;
- `payTo` is `tabOf(tab_id).seller_wallet`;
- the amount equals the sum, over all lanes, of the larger of the recorded and stated
  `charged_cumulative`, minus `settled_total`.

It then calls `/redeem`. That endpoint dry-runs the call, co-signs as sponsor, submits, and waits
for finalization. The answer:

<!-- wire: redeem-settle-response -->
```json
{
  "success": true,
  "transaction": "<hex(transaction hash), 64 characters>",
  "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  "payer": "<buyer wallet, base58check>",
  "amount": "<microCCD forwarded to the seller wallet>",
  "extra": { "tabId": "<u64 decimal>", "blockHash": "<hex(block hash), 64 characters>" }
}
```

A redemption submitted but not yet finalized (`/redeem` `504 finalization_timeout`) is answered with
`success: false` and `errorReason: "settlement_pending"`, and `transaction` holds the transaction
hash. This is the x402 non-terminal pending state of
[x402-foundation/x402#3083](https://github.com/x402-foundation/x402/pull/3083). Repeating the
same request is idempotent: `/redeem` keys on the transaction hash and resumes waiting.

---

## Redemption

- **Who and when.** The **buyer** triggers redemption, once per cycle or when it chooses, within
  the windows below. Its wallet (the line's `buyer_wallet`, or the owner) sends one
  `tab_bureau.settleTab`. The facilitator's sponsor pays the fee.
- **What.**
  1. The buyer signs a `CloseVoucherV1` that states every lane ahead of its on-chain record (its
     `seq`, `charged_cumulative` and `last_receipt_hash`) and `total`, the sum of the larger of the
     recorded and stated `charged_cumulative` over all lanes ever used.
  2. It posts `{ close, sig }` to `POST /tab/:id/close`. The seller answers `{ ack, sig }`, a
     `CloseAckV1` that echoes `cycle` and `issued_at`, when the close states exactly its receipts
     issued before the end of the named cycle. Otherwise it answers `409 close_mismatch` with a
     corrective snapshot.
  3. The buyer attaches exactly `total − settled_total` to `settleTab(close, buyer_sig, ack_sig)`.
     A missing ack never blocks the payment: the settlement is recorded with `acked = 0` and earns
     no ladder step.
- **Rail.** Native CCD in the same transaction. `settleTab` checks the close, records the lanes, the
  total and the cycle, and sends exactly the attached amount with `invoke_transfer` to the tab's
  **snapshot** seller wallet. The contract holds nothing between transactions, and the payment and
  its record cannot diverge. It emits `TabSettled { tab_id, cycle, on_time, acked }`.
- **Cycle rules.** The close names the current cycle or the one before it, and no earlier cycle
  than the last settlement named. A settlement is OnTime in cycle 0, or within `grace_ms` after the
  start of the current cycle, or when the tab already had an OnTime settlement in this cycle
  (ccd-tab §3.7). After signing the close of cycle c, keyd signs no more vouchers dated in cycle c.

---

## Double-spend prevention

- **Per call, off-chain.** `commitmentId` is unique in the seller's store, and so is
  `(tab_id, lane, seq)`. A repeated voucher gets the stored receipt and is never charged twice. A
  lane carries at most one call without a receipt. The seller accepts a voucher only when it
  continues the lane exactly (`seq`, `acked_cumulative`, `prev_receipt_hash`), so lane totals only
  grow and every receipt chains to the previous one.
- **Buyer side.** keyd persists the lane's high-water mark durably before it returns a signature.
  It never signs a `seq` twice except to rewind to its last verified receipt after a refusal before
  admission. It never signs past `settled_total + limit`.
- **On-chain.** `settleTab` requires each stated lane's `seq` and `charged_cumulative` to be at
  least the recorded values (`LaneRegressed`). `total` must be the recomputed sum (`TotalMismatch`),
  and the attached amount exactly `total − settled_total > 0` (`AmountMismatch`). `settled_total`
  only grows, so a receipted charge can be paid once. `reportDefault` proves at most
  `settled_total + limit` and must exceed both `settled_total` and `reported_total` (`NoDebt`), so
  the same evidence cannot be reported twice. Agreement and limit-raise hashes are single-use
  (`Replay`).

---

## Commitment expiry

- **Acceptance.** A seller accepts a voucher only when `issued_at` is at most 120 s behind and
  15 s ahead of its clock, not before the tab opened, and before the tab's `close_requested_at` and
  the line's `valid_until`. A voucher that is not accepted is void: the buyer's lane rewinds and the
  next voucher reuses the `seq`.
- **Redeemable.** The receipted charges of cycle c are redeemable by the buyer's `settleTab`
  naming c during cycle c or c+1. They are on time until `end(c) + grace_ms`. After that, the
  seller refuses new calls on the tab (`past_due`) until `settled_total` covers them. The buyer can
  still pay.
- **Default evidence.** From `end(c) + grace_ms + settle_window_ms`, the seller may report the
  cycle with the highest voucher per lane issued in `[opened_at, end(c)]`, at most 16 (ccd-tab
  §3.7). The vouchers prove `Σ max(recorded, acked_cumulative)`, capped at `settled_total + limit`.
  The seller keeps reporting later cycles while the tab stays Defaulted. A `settleTab` that brings
  `settled_total` to `reported_total` cures the tab.
- **End of the tab.** The tab expires with the line's `valid_until`, and new credit stops at the
  first `check_spend` after a CIS-8 revocation or displacement of the session key. A buyer-side
  `closeTab` completes only after the seller had a full window to report the last cycle that can
  hold debt (ccd-tab §3.8).

---

## Trust model

The generic scheme defines two commitment models. Its credit-backed definition reads:

> The client's commitment is backed by a verified identity associated with a billing account
> managed by a trusted network intermediary. No onchain capital is required from the client. The
> network authenticates the identity, underwrites the access obligation, and settles with the
> resource server through off-chain infrastructure on a defined schedule.

This binding is credit-backed: no capital is locked, and the commitment is backed by a verified
identity. But **no intermediary underwrites the access obligation, and nobody guarantees
repayment.** The seller underwrites each tab itself. This draft therefore proposes a
**seller-underwritten** credit profile for item 7 of the generic network requirements. What the
seller is guaranteed instead:

- **Bounded exposure, set by the seller.** The seller signed the tab's `limit` and cycle in the
  agreement, within its own on-chain `SellerPolicy`. That policy sets the largest tab, the minimum
  buyer tier and standing, the cycle bounds and a daily new-tab budget. Its receipted but
  unsettled charges never exceed `limit`: `check_spend` counts calls in flight, and a past-due tab
  stops getting service. The line caps the buyer's total exposure across sellers (`line_limit`,
  `per_seller_max`, the tier cap ladder).
- **Proof and a freeze at every seller.** The buyer's own signed vouchers prove a default
  on-chain, with no seller testimony. The default flags the owner's standing key, and the linked
  account key for T1/T2. `check_spend` then answers `OwnerDefaulted` for the owner's other tabs,
  and the bureau refuses new lines and tabs (`Flagged`), at **every seller that reads the bureau**,
  until the default is cured, the flag is cleared after review, or the flag expires (`flag_ttl_ms`).
- **Accountable identity.** Every line is opened by a CIS-8004 agent owner with a Concordium
  identity, after an eligibility proof bound to the line's terms. Accountable is not endorsed: the
  proof does not show that the owner will pay, and identity is not uniqueness (see
  [`docs/trust-notes.md`](../docs/trust-notes.md)).
- **Atomic CCD settlement.** Payment and record are one transaction. The CCD reaches the snapshot
  seller wallet in the same `settleTab`, with no witness and nothing held by the contract.
- **Later: a capital-backed tier.** A planned extension backs lines with funds locked through
  Concordium Protocol-Level Locks, which would make that tier capital-backed in the generic sense.
  It is not part of this draft.

Like every batch-settlement binding, the seller delivers before value moves; see
[x402-foundation/x402#3464](https://github.com/x402-foundation/x402/issues/3464) for the
capital-backed version of this risk. Here the risk is explicit and priced by the seller: no escrow
can be withdrawn under it, and the remedy is the default proof and the freeze above, bounded by the
limit.

---

## Error codes

The codes are bare snake_case, as tab-gate sends them.

| Code | Where | Meaning |
|---|---|---|
| `payment_required` | seller | no payment on a paid route |
| `malformed_payment` | seller, facilitator | the header or payload is not this binding's |
| `unsupported_scheme`, `wrong_network` | seller, facilitator | another scheme or network |
| `wrong_domain` | seller, facilitator | another genesis or bureau |
| `request_hash_mismatch` | seller | the voucher binds another request |
| `voucher_stale` | seller, facilitator | `issued_at` more than 120 s behind or 15 s ahead, or before the tab opened |
| `unknown_tab`, `wrong_seller`, `lane_out_of_range` | seller, facilitator | the tab is unknown, with another seller, or has no such lane |
| `key_not_bound`, `bad_signature` | seller, facilitator | not signed by the line's pinned session key, in its scheme (ccd-tab §2.0) |
| `max_price_too_low` | seller, facilitator | `max_price < amount` |
| `tab_not_active`, `line_not_active`, `line_expired`, `owner_defaulted`, `registry_changed`, `agent_revoked`, `owner_changed`, `key_revoked_or_displaced`, `seller_not_active`, `over_limit` | seller, facilitator | check_spend NoGo reasons (ccd-tab §3.9) |
| `lane_out_of_sync` | seller | corrective: the voucher does not continue its lane |
| `lane_busy`, `voucher_in_flight`, `voucher_conflict` | seller | concurrency on a lane or a commitment |
| `past_due` | seller | a finished cycle is unsettled past its grace |
| `unproven_limit` | seller | the charges no voucher acknowledges yet would pass the seller's bound (optional) |
| `rate_limited` | seller | too many refused requests from this client (`429`, `Retry-After`) |
| `request_too_large`, `response_not_retained`, `receipt_unavailable`, `chain_unavailable` | seller | limits and availability |
| `close_mismatch` | seller | the close does not match the receipts (corrective snapshot) |
| `accepted_mismatch` | facilitator | the payload's `accepted` names another scheme or network than the requirement |
| `invalid_payload_type` | facilitator | `settle` of a voucher |
| `invalid_redeem_payload`, `invalid_transaction`, `entrypoint_not_allowed`, `wrong_instance`, `not_sponsored`, `tab_id_mismatch` | facilitator | the redemption is not a sponsored `settleTab` of this tab |
| `nothing_due`, `amount_mismatch`, `total_mismatch`, `payto_not_seller_wallet`, `tab_not_found` | facilitator | the amount or payee is not what the contract would accept |
| `settlement_pending` | facilitator | submitted, not yet finalized (non-terminal; carries `transaction`) |
| `/redeem` codes | facilitator | passed through from `services/facilitator/API.md` |

---

## Security considerations

1. **Replay prevention.** A voucher is single-use by construction. Its `commitmentId` is unique in
   the seller's store, so a replay gets the original receipt and no new charge. Its lane position
   `(tab_id, lane, seq)` is taken once, and `issued_at` must be at most 120 s old and 15 s ahead.
   Domain tags keep one ccd-tab message kind from being replayed as another; `genesis` and
   `bureau` keep a message to one chain and one contract instance. On-chain, settlements only move
   `settled_total` up, and agreements are single-use.
2. **Authorization scope.** A voucher authorizes one request (`request_hash`) to one seller (the
   tab's on-chain agreement) for at most `max_price`. The seller's charge must continue the lane's
   cumulative total. keyd caps the buyer's total exposure per tab at `settled_total + limit`, and
   the line caps it across sellers.
3. **Settlement atomicity.** `settleTab` records the settlement and forwards exactly the attached
   CCD to the snapshot seller wallet in one transaction. If the transfer fails, the whole call is
   rejected (`TransferFailed`), so payment and record cannot diverge, and the contract holds
   nothing afterwards.
4. **Concurrent double execution.** A voucher is claimed in the store before the handler runs. A
   concurrent copy gets `voucher_in_flight` and is not served twice.
5. **Response integrity.** The receipt binds `response_hash` over the bytes as sent, and the buyer
   checks it before building on the lane. Content coding is disabled (`accept-encoding:
   identity`) so the bytes do not change in transit. Compare
   [x402-foundation/x402#3140](https://github.com/x402-foundation/x402/pull/3140), which hashes
   the decoded entity body instead.
6. **Lost state.** A buyer resyncs a lane only from a seller-signed receipt sent with the
   buyer-signed voucher it answers, within that voucher's `max_price` and acked total, and never
   back to an older receipt; keyd checks the same, also after a restore of its state, and refuses
   any close above `settled_total + limit`. A seller that leaves receipts out of an end-of-cycle
   snapshot can make a restarted buyer under-state that cycle; the buyer reads the snapshot again
   until the cycle is settled. A seller that loses receipts loses those charges: the buyer's
   vouchers prove only `acked_cumulative`.
7. **Hot session key.** Anything signed before a revocation binds the line up to its limits. A
   provable default is capped at `settled_total + limit` per tab.
8. **Clocks.** OnTime comes from block time. PastDue and default evidence are dated by the seller
   from its receipts and the buyer's `issued_at`.
9. **Facilitator scope.** Through x402 `/settle`, the facilitator co-signs only a `settleTab` of the
   bureau it serves, naming one of its sponsor accounts, with an attached amount equal to what the
   contract will accept and a payee that is the tab's snapshot seller wallet. Sponsoring any other
   bureau call, such as the out-of-band `openTab`, is a separate deployment policy outside this
   binding. `services/facilitator` has such a policy: it also sponsors `openTab` and `closeTab`
   (`/sponsor/submit`) and `openLine`, `registerSeller` and `closeLine` (`/sponsor/build`), and
   relays `reportDefault` and `pruneExpired` from an account of its own (`/relay`), each with its
   own allow-list, parameter checks and fee caps (`services/facilitator/API.md`).

---

## Appendix

### Network requirements

How this binding answers the seven requirements of the generic scheme:

| # | Requirement | Section |
|---|---|---|
| 1 | Commitment format | [`VoucherV1`](#commitment-voucherv1), [`PAYMENT-SIGNATURE`](#payment-signature), `CloseVoucherV1` in [Redemption](#redemption) |
| 2 | Verification rules | [Verification rules](#verification-rules): pinned CIS-8 session key, `seq` and acked totals, freshness, `check_spend` |
| 3 | Storage behavior and commitment identifier | [Storage](#storage-and-the-commitment-identifier): `commitmentId = SHA-256(VoucherV1)`; idempotency by `commitmentId` is normative |
| 4 | Double-spend prevention | [Double-spend prevention](#double-spend-prevention) |
| 5 | Commitment expiry | [Commitment expiry](#commitment-expiry) |
| 6 | Redemption | [Redemption](#redemption): the buyer, one sponsored `settleTab` per cycle |
| 7 | Trust model | [Trust model](#trust-model): seller-underwritten credit |

### Deviations from x402 v2

- **tab-gate's `PAYMENT-RESPONSE`** is the bare receipt object, not a `SettleResponse`. An x402 SDK
  client decodes it without error, but its `parsePaymentResult` reports `payment_required` for it.
  This package's server sends the `SettleResponse` form. A later ccd-tab draft should move tab-gate
  to it.
- **The compact `PAYMENT-SIGNATURE`** names `scheme` and `network` at the top level instead of
  `accepted`. tab-gate accepts both forms. `@x402/core`'s resource server needs `accepted`.
- **Refusal statuses.** tab-gate uses 400/403/409/413/503 next to 402. An x402 SDK server answers
  every verification refusal with 402.
- **Error codes** are not prefixed. The EVM and SVM bindings use `invalid_batch_settlement_<network>_*`.

### Upstream proposal

The version proposed for `specs/schemes/batch-settlement/` of x402-foundation/x402 (pull
request [#4456](https://github.com/x402-foundation/x402/pull/4456), opened 26 Nov 2026, ready for review since 28 Nov) is
self-contained:

- it inlines the byte layouts of `VoucherV1`, `ReceiptV1`, `CloseVoucherV1`, `CloseAckV1`,
  `SettleTabParams` and `TabAgreementV1`, the handshake in outline, the parts of `tab_bureau` it
  relies on, and two golden vectors, instead of citing ccd-tab;
- it keeps only the x402 v2 forms: the standard `PAYMENT-SIGNATURE`, the `SettleResponse` receipt,
  refusals as 402, and `extra.corrective`. The tab-gate forms under
  [Deviations](#deviations-from-x402-v2) are left out;
- it names no OpenTab service; OpenTab appears once, as the reference implementation;
- it proposes adding a seller-underwritten credit model to requirement 7 of the generic scheme.

`packages/x402-batch-settlement-concordium/UPSTREAM.md` describes the matching mechanism package.

### Related work

- [x402-foundation/x402#2051](https://github.com/x402-foundation/x402/pull/2051) added the generic
  `batch-settlement` scheme and its EVM binding, whose voucher-only response, dynamic pricing and
  corrective state this binding mirrors.
- [x402-foundation/x402#2612](https://github.com/x402-foundation/x402/pull/2612) (open) proposes a
  credit-backed binding. It makes idempotency normative and requires audience and resource
  binding, as this binding does with `commitmentId`, `tab_id` and `request_hash`.
- `github.com/coinbase/x402` is a fork of `x402-foundation/x402`; the references above are in the
  latter.

### Version history

| Version | Date | Changes |
|---|---|---|
| 0.1 | 2026-11-18 | Initial draft against ccd-tab/v1 draft 0.2 |
| 0.2 | 2026-11-26 | Aligned with the upstream proposal: on-chain components, the seller's public origin, numbered client verification rules, the facilitator's sponsor check, flag expiry, the NoGo codes in full, facilitator scope |
| 0.3 | 2026-11-29 | The summary's wording follows the upstream proposal; `issued_at` strictly increases per lane, is accepted at most 120 s behind and 15 s ahead, and not at or after a close request or the line's expiry; snapshot entries MUST carry their vouchers, and a buyer resyncs only on a voucher it signed; `GET /tab/:id?cycle=<n>`; receipts verify under the key the contract checks; optional `unproven_limit` and `rate_limited`; the facilitator's tab checks are required, and no deployed facilitator serves this binding yet |
