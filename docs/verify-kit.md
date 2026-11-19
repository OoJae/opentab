# The verify kit

`opentab verify` re-checks what OpenTab claims from public chain data and signed bytes alone. It
decodes every parameter, event and message with `@opentab/codec`, recomputes hashes, verifies
ed25519 signatures, and reads `tab_bureau` views at the exact blocks involved. An indexer, when
configured, is only used to find transaction hashes; everything it points to is checked on chain.

```sh
opentab verify tx <hash>
opentab verify settlement <txHash>
opentab verify line <id> [--tx <openLine tx>]
opentab verify tab <id> [--tx <openTab tx>] [--settlement <hash>]...
opentab verify receipts <file> [--offline]
opentab verify demo [--bundle <path-or-url>]
```

Add `--json` for machine-readable output. The exit code is 0 only when every check passed.

## What each command checks

**settlement** (a `tab_bureau.settleTab`):

1. finalized, successful, a call to `settleTab` on this bureau;
2. the `CloseVoucherV1` names this network and bureau, and is signed by the line's pinned session key;
3. it logged `TabSettled` for the close's tab and cycle;
4. the attached amount equals `total − settled_total`, read from `tabOf` at the block before, and is positive;
5. exactly one transfer left the bureau in the transaction: that amount, to the tab's snapshot seller wallet;
6. after the block, the tab's settled total equals the close's total and the bureau holds 0 CCD;
7. `TabSettled.acked` equals whether the CloseAck signature verifies with the seller's key;
8. the sender is the buyer wallet or the line owner.

**line** (an `openLine`): `LineOpened(line_id, commitment)` with
`commitment = H(terms_hash ‖ H(ConsentAttestationV1))`; the terms name this network and bureau, are
sent by their owner, and pin the session key the line stores; the attestation is for the same owner
and terms and is signed by a key in the bureau's `attestors` (or `ciAttestors`, reported as a CI line)
at the block before; its CCDVRA and CCDVAA anchors are finalized `RegisterData` transactions from
the verifier's anchor account that decode as those anchor types and come before the line; `lineOf`
matches the terms and the tier.

**tab** (an `openTab`): `TabOpened` for the tab, line and seller; `H(agreement)` is the tab's
`agreement_hash`; the buyer signed with the line's session key and the seller with the key the tab
snapshotted; `tabOf` has the agreed wallet, limit, cycle, grace and lanes; then each settlement.

**tx**: the transaction's calls, events (decoded for tab_bureau, CIS-8004 and CIS-8), transfers and
fee, plus the checks of its kind: registry calls must log their registry event (`setAgentWallet`
must set a wallet that is not the owner), `settleTab`, `openLine` and `openTab` run the checks above,
`reportDefault` re-proves the default (evidence hash = H(the reported vouchers), every voucher
signed by the line's session key and issued in the reported cycle), anchors must come from the
anchor account, an exact payment must be a CCD transfer.

**receipts**: see the receipt log below.

**demo**: everything in an evidence bundle, 8 checks at a time, within 60 seconds by default
(`--timeout`); items not reached in time fail as "not checked".

## Evidence bundle (`opentab-evidence/v1`)

An end-to-end run writes this JSON (and publishes it, e.g. at `<PUBLIC_BASE_URL>/evidence/latest.json`).
The schema is `evidenceBundleSchema` in `packages/cli/src/bundle.ts`; it is parsed strictly (unknown
fields are refused), at most 16 MiB.

```json
{
  "format": "opentab-evidence/v1",
  "network": "testnet",
  "genesis": "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796",
  "bureau": "<13064,0>",
  "generatedAt": "2026-11-28T10:00:00.000Z",
  "run": { "id": "golden-path-2026-11-28", "label": "golden path", "ci": false },
  "transactions": [
    { "hash": "<64 hex>", "kind": "registerAgent", "label": "Meter registered", "expect": { "sender": "<owner>" } },
    { "hash": "<64 hex>", "kind": "settleTab", "expect": { "tabId": "7", "amountMicroCcd": "8000000" } }
  ],
  "lines": [{ "lineId": "3", "openTx": "<64 hex>" }],
  "tabs": [{ "tabId": "7", "openTx": "<64 hex>", "settlements": ["<64 hex>"] }],
  "receipts": [ { "format": "opentab-receipts/v1", "...": "see below" } ]
}
```

| Field | Rules |
|---|---|
| `genesis` | must be the testnet genesis |
| `bureau` | `<index,subindex>`; must be the bureau the CLI is configured for |
| `run.ci` | true for runs that use the flagged CI attestor (excluded from metrics) |
| `transactions[].hash` | 64 lowercase hex digits; at most 5000 entries |
| `transactions[].kind` | `deployModule`, `initContract`, `registerAgent`, `setAgentWallet`, `setAgentURI`, `registerExternalKey`, `registerSeller`, `openLine`, `openTab`, `settleTab`, `reportDefault`, `closeTab`, `closeLine`, `anchorVRA`, `anchorVAA`, `exactPayment`, `other` |
| `transactions[].expect` | optional: `sender` (base58), `tabId`, `lineId`, `amountMicroCcd` (decimal strings) |
| `lines[]`, `tabs[]` | the opening transaction of each line and tab; a tab lists its settlement transactions |
| `receipts[]` | receipt logs (below), at most 256 |

Amounts and ids are decimal strings; hashes and bytes lowercase hex.

## Receipt log (`opentab-receipts/v1`)

One tab's metered calls, as a buyer or seller kept them (`receiptLogSchema`):

```json
{
  "format": "opentab-receipts/v1",
  "genesis": "4221332d…f796",
  "bureau": "<13064,0>",
  "tabId": "7",
  "buyerKey": "<32-byte session public key, hex>",
  "sellerKey": "<32-byte seller session public key, hex>",
  "calls": [
    {
      "voucher": "<VoucherV1 signed bytes (tag ‖ body), hex>",
      "voucherSig": "<64 bytes hex>",
      "receipt": "<ReceiptV1 signed bytes (tag ‖ body), hex>",
      "receiptSig": "<64 bytes hex>",
      "request": { "method": "POST", "pathAndQuery": "/v1/agents", "bodyHex": "<request body hex>" },
      "responseSha256": "<SHA-256 of the response body, hex>"
    }
  ]
}
```

`request` and `responseSha256` are optional; when present, `request_hash` and `response_hash` are
recomputed. Checks per call: both messages decode and name the log's network, bureau and tab; the
voucher signature verifies with `buyerKey` and the receipt's with `sellerKey`; the receipt answers
the voucher (`voucher_hash` = its commitment id, same lane and seq); `charged ≤ max_price`;
`charged_cumulative = acked_cumulative + charged`. Per lane: seqs run 1, 2, 3… without gaps or
repeats; each voucher's `acked_cumulative` is the previous receipt's cumulative (0 first) and its
`prev_receipt_hash` is the previous receipt's hash (32 zero bytes first). Unless `--offline`:
`buyerKey` is the line's pinned session key, `sellerKey` is the tab's seller key, and every lane's
settled record on chain is covered by the receipts.

## Trust

The kit trusts the Concordium node it reads (`OPENTAB_GRPC_HOST`, the public testnet node by
default) and the `@opentab/codec` decoders. It does not trust the bundle, the indexer or any
service: a bundle only says which transactions to look at and what they should be.
