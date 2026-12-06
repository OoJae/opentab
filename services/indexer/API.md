# Indexer / standing API

This file is the authoritative HTTP contract of `@opentab/indexer`. `@opentab/indexer-client`
exports a zod schema for every response below, the types, a typed fetch client and an SSE helper;
the service's own tests validate every response against those schemas.

## Conventions

- Base URL: configuration (`INDEXER_URL` for clients). All bodies are JSON (`/v1/events` is
  `text/event-stream`).
- Token ids, line ids, tab ids, block heights, amounts and counters are **decimal strings** without
  leading zeros. Amounts are microCCD (1 CCD = 1 000 000 microCCD) or microEUR.
- Account addresses are base58check; bytes (hashes, keys, raw values) are lowercase hex; contract
  addresses are `<index,subindex>`; times are ISO-8601 UTC (`2026-11-19T10:00:00.000Z`).
- Event `data` is a flat record of strings or `null` (booleans as `"true"`/`"false"`).
- Errors: `4xx`/`5xx` with `{ "error": "<snake_case>", "message": "..." }`. Codes: `invalid_request`
  (400, bad path or query parameter, or body schema), `invalid_json` (400), `not_found` (404),
  `body_too_large` (413), `unsupported_media_type` (415), `rate_limited` and `too_many_streams`
  (429, with `Retry-After` in seconds), `internal_error` (500, no details), `chain_unavailable`,
  `chain_busy` (with `Retry-After`) and `too_many_clients` (503).
- Limits: `limit` is 1–500 (default 100). Each client gets `RATE_LIMIT_PER_MINUTE` requests per
  minute (default 300; `/healthz` is exempt); each caller on Railway's private network (another
  OpenTab service) gets `PRIVATE_RATE_LIMIT_PER_MINUTE` (default 3 000) in a window of its own. CORS
  allows exactly the origins in `CORS_ORIGINS`.
- Clients: with `TRUST_PROXY=railway` (or `true` on Railway) a client is its `X-Real-IP`, which
  Railway's public edge sets and replaces, else the leftmost `X-Forwarded-For` entry; a request with
  neither came over the private network. A service calling for one of its own clients (the Bureau)
  passes the client's address in `X-Forwarded-For`. With `last-hop` (behind Caddy) it is the last
  `X-Forwarded-For` entry; with `false`, the socket address. IPv6 clients count per /64.
- Every answer carries `Strict-Transport-Security: max-age=31536000; includeSubDomains` and
  `X-Content-Type-Options: nosniff`.
- Cursors (`cursor`, `next`, `since`) are opaque strings; pass `next` back unchanged.
- **ours**: an account listed in `docs/provenance.md` (team-controlled). Every metric is reported
  split `ours` vs `external`.
- **Standing key** (path `:key`): the owner account (base58) for a T0 line, or the 32-byte subject
  key (64 hex characters) for a T1/T2 line.

## Agents (CIS-8004)

```ts
AgentSummary { token, owner, agentWallet: string|null, uri: string|null, status: 'Active'|'Revoked',
               registeredAt, updatedAt, badge: BadgeResult|null, ours: boolean }
BadgeResult  { valid: boolean, source: 'local'|'hosted', checkedAt, reasons: string[] }
AgentEvent   { kind: 'registered'|'uriChanged'|'walletChanged'|'metadataChanged'|'transferred'|'revoked',
               txHash, blockHeight, at, data }
Cis8Key      { namespace, keyType, keyId, owner, status: 'Active'|'Revoked', registeredAt, txHash,
               revokedAt: string|null }
```

`badge` is the local recomputation when there is one (agentOf, SSRF-safe card fetch, hash and badge
checks), else the hosted check-badge result; `reasons` are the failed checks or issues. Agent
history maps CIS-8004 events: `Registered`→`registered`, `URIUpdated`→`uriChanged`,
`AgentWalletSet`→`walletChanged`, `MetadataSet` and `ExternalReferenceSet`→`metadataChanged` (with
`data.field`), CIS-2 `Transfer`→`transferred`, `Revoked`→`revoked` (`Mint` and operator events are
not part of an agent's history). `keyId` is the hex of the key bytes; `keyType` is part of the
CIS-8 ExternalKeyId and is included so a key is identified completely.

### `GET /v1/agents?status=&owner=&limit=&cursor=`

Ordered by token. `status` is `Active` or `Revoked`; `owner` a base58 account.

```json
{
  "items": [
    {
      "token": "1004",
      "owner": "4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d",
      "agentWallet": "4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d",
      "uri": "https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json",
      "status": "Active",
      "registeredAt": "2026-11-04T23:40:17.188Z",
      "updatedAt": "2026-11-05T00:32:33.188Z",
      "badge": { "valid": true, "source": "local", "checkedAt": "2026-11-19T10:00:00.000Z", "reasons": [] },
      "ours": false
    }
  ],
  "next": null
}
```

### `GET /v1/agents/:token`

`AgentSummary` plus `history` (chain order, at most 1 000) and `keys` (the CIS-8 keys the agent's
owner registered). `404 not_found` for an unknown token.

```json
{
  "token": "882", "owner": "4XvKUB5DupfotZED6ZCP1a1tVg3KCM65fsfq6cGUzGtX3TWsnX", "agentWallet": "3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta",
  "uri": "https://agent.example/card.json", "status": "Active", "registeredAt": "2026-10-22T09:12:01.000Z",
  "updatedAt": "2026-10-24T17:40:11.000Z", "badge": null, "ours": false,
  "history": [
    { "kind": "registered", "txHash": "<64 hex>", "blockHeight": "48657191", "at": "2026-10-22T09:12:01.000Z",
      "data": { "tokenId": "882", "owner": "4XvK…", "agentUri": "https://agent.example/card.json", "metadataHash": "<64 hex>",
                "externalNamespace": "solana:devnet", "externalKeyType": "ed25519", "externalKey": "<hex>",
                "externalContract": "<12801,0>", "registeredAt": "2026-10-22T09:12:01.000Z" } },
    { "kind": "walletChanged", "txHash": "<64 hex>", "blockHeight": "48657255", "at": "…",
      "data": { "tokenId": "882", "wallet": "3TQP…", "updatedAt": "…" } }
  ],
  "keys": [
    { "namespace": "solana:devnet", "keyType": "ed25519", "keyId": "34857e40…", "owner": "4XvK…", "status": "Active",
      "registeredAt": "2026-09-25T21:34:20.108Z", "txHash": "<64 hex>", "revokedAt": null }
  ]
}
```

### `GET /v1/agents/:token/wallet-history`

```json
{ "items": [ { "wallet": "3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta", "txHash": "<64 hex>", "at": "2026-10-22T09:14:09.000Z" } ] }
```

### `GET /v1/owners?limit=&cursor=`

Ordered by owner address. `badgeValid` counts the owner's agents whose current badge is valid.

```json
{ "items": [ { "owner": "3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB", "agents": "120", "active": "97", "badgeValid": "12", "ours": false } ],
  "next": "WyIzZHQzVU1QelJBU1puZGptS3BTV2dDUDJIaG1veFpyZ3M4RkRQdFpqTkhaemoxM2hoQiJd" }
```

## CIS-8 keys

Enumerated from CIS-8 events (the hosted `/cis8/keys` returns an empty row). Keys registered before
the follower's start come from the targeted backfill (see README). A key is named as the registry
stores, lists and answers it: a secp256k1 key registered as `secp256k1-uncompressed` appears as its
`secp256k1-compressed` key (README, "CIS-8 key identity"), in `Cis8Key`, in agents' `keys` and in
the `cis8` SSE items; an event's `data` keeps the key as logged.

### `GET /v1/cis8/keys?owner=&namespace=&status=&limit=&cursor=`

Ordered by (namespace, keyType, keyId). `{ "items": Cis8Key[], "next": string|null }`.

### `GET /v1/cis8/keys/:namespace/:keyId`

One `Cis8Key` (URL-encode the namespace; `keyId` is lowercase hex). When several key types share a
namespace and key bytes, the Active one, then the most recently registered, is returned.

```json
{ "namespace": "ccdtab:session-v1", "keyType": "ed25519", "keyId": "9f2c…", "owner": "4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X",
  "status": "Active", "registeredAt": "2026-11-20T10:01:02.000Z", "txHash": "<64 hex>", "revokedAt": null }
```

## tab_bureau

```ts
BureauEvent { kind: 'SellerRegistered'|'LineOpened'|'TabOpened'|'TabSettled'|'CapStepped'|'DefaultReported'|
                    'DefaultCured'|'TabClosed'|'LineClosed'|'FlagCleared'|'ParamsChanged',
              txHash, blockHeight, at, data }
```

`data` holds the event's fields (spec §3.10) plus what the indexer read from the views at the end of
that block and from the call's parameters:

| kind | data |
|---|---|
| SellerRegistered | `sellerToken`, `policyHash`, `owner`, `wallet` |
| LineOpened | `lineId`, `commitment`, `owner`, `standingKey`, `buyerToken`, `tier`, `lineLimit`, `ci` |
| TabOpened | `tabId`, `lineId`, `sellerToken`, `owner` (line owner), `limit`, `sellerOwner`, `sellerWallet` |
| TabSettled | `tabId`, `cycle`, `onTime`, `acked`, `lineId`, `sellerToken`, `owner`, `amountMicroCcd` (CCD forwarded to the seller in the same transaction), `calls` (calls the close voucher proved: Σ over its lanes of the seq increase) |
| CapStepped | `lineId`, `k`, `owner`, `standingKey` |
| DefaultReported | `tabId`, `evidenceHash`, `lineId`, `sellerToken`, `owner`, `cycle`, `vouchers` |
| DefaultCured, TabClosed | `tabId`, `lineId`, `sellerToken`, `owner` |
| LineClosed | `lineId`, `owner`, `standingKey` |
| FlagCleared | `evidenceHash`, `standingKey` |
| ParamsChanged | `what`, `whatName` (`setParams`, `setAllowLists`, `repinRegistry`, `upgrade`, `acceptAdmin`) |

### `GET /v1/bureau/sellers/:token` · `/v1/bureau/lines/:lineId` · `/v1/bureau/tabs/:tabId`

`{ "view": <decoded view>, "events": BureauEvent[] }`. The view is the record as `sellerOf`,
`lineOf` or `tabOf` returned it after the latest event touching it (accounts base58, hashes hex,
timestamps ISO, durations and amounts decimal strings). `events` are the record's latest 500 events
in chain order (a seller's include those of its tabs). `404 not_found` when the indexer has not seen
the record.

```json
{
  "view": {
    "tabId": "1", "lineId": "1", "sellerToken": "7", "sellerOwner": "3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG",
    "sellerWallet": "3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE", "sellerKey": "<64 hex>", "limit": "100000000",
    "cycleMs": "3600000", "graceMs": "600000", "settleWindowMs": "600000", "maxLanes": 16, "openedAt": "2026-11-21T09:00:00.000Z",
    "lanes": [ { "seq": "5", "chargedCumulative": "5000000" } ], "settledTotal": "6000000", "lastSettledCycle": "1",
    "lastSettledAt": "2026-11-21T11:05:00.000Z", "lastAcked": true, "lastOnTime": true, "reportedTotal": "0", "status": "Active",
    "closeRequestedAt": null, "curedAt": null, "agreementHash": "<64 hex>"
  },
  "events": [
    { "kind": "TabOpened", "txHash": "<64 hex>", "blockHeight": "51040001", "at": "2026-11-21T09:00:00.000Z",
      "data": { "tabId": "1", "lineId": "1", "sellerToken": "7", "owner": "4s68…", "limit": "100000000", "sellerOwner": "3dEY…", "sellerWallet": "3Wpy…" } },
    { "kind": "TabSettled", "txHash": "<64 hex>", "blockHeight": "51041800", "at": "2026-11-21T10:05:00.000Z",
      "data": { "tabId": "1", "cycle": "0", "onTime": "true", "acked": "true", "lineId": "1", "sellerToken": "7", "owner": "4s68…",
                "amountMicroCcd": "3000000", "calls": "3" } }
  ]
}
```

Seller views: `{ token, owner, wallet, idp, createdAt, sessionKey: { namespace, keyType, publicKey },
policy: { maxTabLimit, minBuyerTier, minBuyerK, minCycleMs, maxCycleMs, maxNewTabsPerDay,
priceScheduleHash, admitBadgeInvalid }, registeredAt, day, tabsToday }`. Line views: `{ lineId,
buyerToken, owner, buyerWallet, sessionKey, tier, standingKey, lineLimit, perSellerMax, maxCycleMs,
validUntil, openTotal, ci, status, steppedBy, openTabs, termsHash, openedAt }`.

### `GET /v1/bureau/module`

The module tab_bureau runs, the module the indexer expects, and every module change it has seen.
`upgrade` is an admin entrypoint that takes effect in the transaction that calls it (no timelock on
testnet), so this is how an off-chain reader notices one.

```json
{
  "contract": "<13064,0>",
  "expected": "0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229",
  "live": { "moduleRef": "0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229", "height": "51041801",
            "checkedAt": "2026-11-21T11:05:00.000Z" },
  "matches": true,
  "error": null,
  "history": [
    { "kind": "init", "moduleRef": "cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d", "previous": null,
      "blockHeight": "50981655", "txHash": "d20ff69f5a62869770c43a6a2c4372e9412a1ae179702bd44b17103e29371cd6", "at": "…" },
    { "kind": "upgrade", "moduleRef": "0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229",
      "previous": "cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d",
      "blockHeight": "51037877", "txHash": "e2ddc3854bb3fe2f8385f375a74de1afbe21ff188215e760b8bced65cf9bf1c9", "at": "…" }
  ],
  "historyThrough": "51041800"
}
```

- `expected`: the indexer's `EXPECTED_BUREAU_MODULE`, or null when it is not set (nothing is checked).
- `live`: the module `getInstanceInfo` reports at the last finalized block, read every
  `BUREAU_MODULE_CHECK_SECONDS` (default 60) whatever the follower's height; null before the first
  successful read. A failed read keeps the last value and sets `error`.
- `matches`: `live.moduleRef = expected`; null when either is unknown. While it is `false` the
  indexer logs at `error` on every check and `/healthz` is `degraded`.
- `history`: oldest first, at most 1000 entries. `init` is the module the instance was created from
  (the `ContractInitialized` event); each `upgrade` is an `Upgraded` trace element of the instance
  (`previous` → `moduleRef`), recorded with its block by the follower. The bureau also logs
  `ParamsChanged` with `whatName: "upgrade"` in the same transaction.
- `historyThrough`: the follower height through which `history` is complete; null while an index
  built before the history existed is still read again (a one-off job at start that re-reads the
  init block and the blocks with an `upgrade` call), and before the follower starts.

### `GET /v1/bureau/events?since=&kind=&limit=`

Bureau events in chain order. `since` is a block height (events in later blocks) or the `next` of a
previous page; `next` is the position of the last item returned (null when the page is empty), so a
poller keeps its previous cursor when nothing is new.

```json
{ "items": [ { "kind": "LineOpened", "txHash": "<64 hex>", "blockHeight": "51039000", "at": "…", "data": { "lineId": "1", "…": "…" } } ],
  "next": "WyI1MTAzOTAwMCIsIjAiLCIwIl0" }
```

## Standing

### `GET /v1/standing/:key`

`standingOf`/`capOf` after the latest event touching the key, plus counters over the indexed
history. `404 not_found` for a key the indexer has never seen.

```json
{
  "key": "4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X",
  "tier": 0,
  "k": 1,
  "openLimits": "500000000",
  "flagUntil": null,
  "counters": { "openDefaults": "0", "defaultsTotal": "0", "onTimeCycles": "2", "settledCycles": "2", "lateCycles": "0",
                "onTimeUnackedCycles": "0", "settlements": "2", "cures": "0", "resolutions": "0",
                "lines": "1", "openLines": "1", "tabs": "1", "linkedLines": "0" },
  "history": [ { "kind": "LineOpened", "txHash": "<64 hex>", "blockHeight": "51039000", "at": "…", "data": { "…": "…" } } ]
}
```

`tier` is 0 for an owner-account key, 1 or 2 for a subject key (null if unknown); `flagUntil` is the
flag's end while the key has open defaults (it may lie in the past: a flag stops affecting decisions
after it, the chain history stays), else null. `history` is the key's latest 500 bureau events.

The counters, as tab_bureau counts them:

- `openDefaults`, `defaultsTotal`, `onTimeCycles` are the contract's own (`standingOf`).
  `onTimeCycles` counts a cycle once, by its first settlement, and only when that settlement was on
  time and acknowledged by the seller.
- `lines`, `openLines`, `tabs`, `settlements` (settleTab transactions) and the cycle counters cover
  the lines whose own standing key this is: for an owner-account key, the owner's T0 lines, as the
  contract's `k`, `openLimits` and `onTimeCycles` do. `linkedLines` (owner-account keys only) counts
  the owner's T1/T2 lines, which count under their subject keys; a default on one of them also
  counts in this key's `openDefaults` and `defaultsTotal` (spec §3.4).
- `settledCycles`: (tab, cycle) pairs with a settlement, the cycle taken from block time
  (`(settlement time - openedAt) / cycleMs`, the contract's `current_cycle`), each counted once by
  its first settlement. Of those, `lateCycles` had a late first settlement and
  `onTimeUnackedCycles` an on-time one without the seller's acknowledgement (which `onTimeCycles`
  leaves out).
- `cures`: defaults cured by a settlement. `resolutions`: defaults the bureau's admin resolved with
  `resolveDefault` after a human review (a `DefaultCured` that a `FlagCleared` follows in the same
  transaction), without payment.

Indexers before 29 Nov 2026 counted settlement transactions as `settledCycles` and `lateCycles`,
counted an owner account's T1/T2 lines in its `lines` and `tabs`, and counted resolutions as cures.

### `GET /v1/standing/:key/explain`

Deterministic template sentences filled with the key's facts; no model writes them.

```json
{
  "key": "4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X",
  "facts": [
    "This standing key is the owner account 4s68…: it records the owner's T0 lines and is the linked key of the owner's T1 and T2 lines.",
    "Ladder step k = 1; at tier T0 the bureau caps the line limits open under this key at 1000 CCD.",
    "Line limits open under this key: 500 CCD of 1000 CCD.",
    "The owner's T0 lines under this key: 1 opened, 1 still open; 1 tab opened with sellers.",
    "Cycles counted as on time (the first settlement in the cycle was on time and acknowledged by the seller): 2.",
    "Last settlement: tab 1, cycle 1, on time, at 2026-11-21T11:05:00.000Z.",
    "No default has been reported against this key.",
    "Not flagged.",
    "Read from tab_bureau <13064,0> as of block 51041800.",
    "To ask for a human review, send POST /v1/review with this key and a reason. A person decides every review."
  ],
  "explanation": "This is the payment standing that tab_bureau records for this key, which sellers reading the bureau check before they extend a tab. This standing key is …",
  "generatedBy": "template"
}
```

### `POST /v1/review`

`Content-Type: application/json`, body at most 4 096 bytes, strict schema:

```json
{ "key": "<standing key>", "reason": "1-2000 characters", "contact": "optional, 1-200 characters" }
```

`202 { "reviewId": "<uuid>" }`. The request is stored for a person to decide; nothing else about the
requester is kept (no IP address). Limits, checked in this order:

1. `REVIEWS_PER_HOUR` per client (default 5): beyond it `429 rate_limited`, and the request counts
   toward no key.
2. 20 stored requests per key in 24 hours (counted and stored in one transaction under a lock on
   the key, so requests arriving together cannot store more): beyond it the request is not stored
   and the answer is `200 { "reviewId": "<uuid>", "existing": true }`, naming the key's newest
   open request, so requests from other clients cannot lock a key out of review. Nothing of the
   refused request is kept, its reason and contact included; the reviewer decides the open request
   with the key's whole record, and `reviewId` may be a request someone else sent for the same key
   (`GET /v1/review/:id` shows its status and decision transaction only). Once the operator has
   closed every open request of the key, a new one is stored again.

With `REVIEW_WEBHOOK_URL` set, each stored request is announced by one POST of
`{ "type": "review.requested", "reviewId", "at", "text", "content" }`: the id and the time, never
the key, reason or contact (`text` and `content` repeat the id for chat webhooks).

### `GET /v1/review/:id`

`200 { "status": "open", "txHash": null }`: the request's status (`open`, `resolved` or `declined`,
set by the operator who closes it; `unknown` for any other value) and the decision's transaction,
once one was sent (`clearFlag` or `resolveDefault`; null for a decision that changes nothing on
chain). Nothing else about the request is returned. `400 invalid_request` for an id that is not a
lowercase UUID, `404 not_found` for an unknown one.

## Transactions

### `GET /v1/tx/:hash`

A recorded transaction (every transaction touching tab_bureau, CIS-8 or CIS-8004 after the
cut-over, every transaction a team sponsor paid for, team RegisterData anchors), else, when
`LIVE_TX_LOOKUP` is on, any finalized account transaction read once from the node (`503
chain_unavailable` if the node cannot be read, `404` if it is unknown or not finalized). Those
reads have a budget of their own, so public lookups cannot slow the follower: node reads one at a
time at `LIVE_TX_READS_PER_SECOND` (default 1) inside the indexer's shared read budget, and at most
`LIVE_TX_MAX_PENDING` lookups reading the node at once (default 4, then `503 chain_busy` with
`Retry-After: 5`). One client may hold at most 2 of those places; its further lookups wait their
turn (at most 4 waiting, then `429 rate_limited` with `Retry-After: 5`), so one client cannot keep
everyone else out. A client may start `LIVE_TX_PER_CLIENT_PER_MINUTE` node reads a minute (default
20, then `429 rate_limited` with `Retry-After`). Answers from memory cost nothing: a transaction
already decoded, a hash the node did not know in the last 10 seconds (answered `404`; short, because
a transaction that is not finalized yet reads as unknown too, and a page polling for it should find
it soon after finalization), and a read of the same hash already under way, which concurrent
lookups share. A client should retry a `429` or `503` after its `Retry-After`.

```json
{
  "hash": "<64 hex>",
  "blockHeight": "51041800",
  "at": "2026-11-21T10:05:00.000Z",
  "sender": "4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj",
  "sponsor": "3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE",
  "costMicroCcd": "50000",
  "costEurMicro": "25000",
  "events": [ { "contract": "<13064,0>", "kind": "TabSettled", "data": { "tabId": "1", "cycle": "0", "onTime": "true", "acked": "true" } } ],
  "transfers": [ { "from": "<13064,0>", "to": "3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE", "amountMicroCcd": "3000000" } ]
}
```

`costMicroCcd` is the whole fee (sender's part plus sponsor's part); `costEurMicro` converts it at the
chain's `microGTUPerEuro` in that block (nearest microEUR). `transfers` lists CCD transfers (a plain
transfer, or CCD a contract sent to an account).

## Metrics

```ts
Metrics { sellers, buyers, lines, tabs, settledCycles, settledMicroCcd, settledCalls, defaults, cures, resolutions,
          vouchersReported, notaryPaidRepairs, notaryRepairs, sponsoredTx, sponsorSpendMicroCcd, paidCallsPerSponsoredTx: string|null }
```

### `GET /v1/metrics/summary`

```json
{ "ours": { "sellers": "2", "buyers": "1", "lines": "1", "tabs": "2", "settledCycles": "6", "settledMicroCcd": "400000000",
            "settledCalls": "2400", "defaults": "0", "cures": "0", "resolutions": "0", "vouchersReported": "0", "notaryPaidRepairs": "2",
            "notaryRepairs": "1", "sponsoredTx": "12",
            "sponsorSpendMicroCcd": "600000", "paidCallsPerSponsoredTx": "33.33" },
  "external": { "…": "0", "paidCallsPerSponsoredTx": null },
  "ci": { "sellers": "1", "sponsoredTx": "8", "sponsorSpendMicroCcd": "400000", "notaryPaidRepairs": "1", "notaryRepairs": "1" },
  "paidCallsSource": "facilitator",
  "generatedAt": "2026-11-21T12:00:00.000Z" }
```

- Lines opened with a flagged CI attestor are excluded from `buyers`, `lines`, `tabs`, the
  settlement figures, `defaults`, `cures`, `resolutions` and `vouchersReported`.
- `sellers` split by seller owner; `buyers` (distinct buyer tokens), `lines`, `tabs`,
  `settledCycles` (settleTab transactions; the standing counters above count cycles instead),
  `settledMicroCcd` (CCD forwarded by settleTab), `settledCalls` (the paid calls the settlements'
  close vouchers proved: per lane, the seq increase over the tab's previous settlement, the `calls`
  of each `TabSettled`), `defaults`, `cures` (defaults cured by a settlement), `resolutions`
  (defaults the bureau's admin resolved with `resolveDefault` after a human review, without
  payment: a `DefaultCured` that a `FlagCleared` follows in the same transaction; indexers before
  29 Nov 2026 counted them in `cures` and did not send `resolutions`), `vouchersReported` (vouchers
  in reportDefault parameters) split by line owner.
- `sponsoredTx`, `sponsorSpendMicroCcd` (the sponsor's fee share) and `notaryPaidRepairs` (sponsored
  exact payments into Notary's agentWallet) count finalized transactions a team sponsor paid for,
  split by sender.
- `notaryRepairs` counts the paid repairs that were completed: after the payment (by block and
  transaction index), an Active agent the payer controls (its owner or its agentWallet) logged
  `URIUpdated` (setAgentURI), and that agent's badge verdict (local first, as `/v1/agents` shows it),
  checked at or after its latest URI change, is valid. A payment names no agent on chain, so a
  repair paid for another account's agent is not counted: the figure errs low. Split by payer.
- `paidCallsPerSponsoredTx` (two decimals) comes from the team's facilitator
  (`facilitator_ledger_paid_calls / facilitator_ledger_onchain_transactions`). Those counters cannot
  tell buyers apart, so the value is under `ours`; `external` is always null, and both are null when
  the facilitator's metrics are not configured or did not answer in the last 10 minutes. The
  tab-gates' `tabgate_paid_calls_total` is no longer used for it (since 29 Nov 2026): it resets on
  every gate restart, so over the all-time sponsored count it meant nothing. `paidCallsSource` says
  which source gave it (`facilitator`, or null with no value; `tabGates` only from indexers deployed
  before 29 Nov 2026). The facilitator's figure is every paid call
  it recorded (each settlement's close-voucher calls, one per exact payment) over every transaction
  it put on chain, rejected ones included: settlements, but also openLine, openTab, closeTab,
  relayed reportDefault and pruneExpired calls, and exact payments. It is not paid calls per
  settlement.
- `ci` is the part of `ours` that the CI accounts (`docs/provenance.md` labels starting `CI_`: the
  nightly end-to-end run and CI's badge repairs) account for, in the metrics that count by account
  and so include CI: `sellers` by owner, `sponsoredTx` and `sponsorSpendMicroCcd` by sender,
  `notaryPaidRepairs` and `notaryRepairs` by payer. The nightly run's transactions are sponsored by
  the team's sponsor, so they are in those totals. Every other metric leaves CI lines out. A
  transaction of a CI run that a team account not labelled `CI_` sends is in `ours` but not in `ci`.

### `GET /v1/metrics/ledger`

Per-call EUR cost from measured fees only; a line is null (with a reason) until a transaction of its
kind has been measured. `steadyStateTab` and `firstCycleAllIn` exclude tabs on CI lines (opened with
a flagged CI attestor), as the summary does, so the nightly CI run's settlements never enter them.
`firstCycleAllIn` sums the openLine (once per line), openTab and first settleTab fees only: the
identity proof's CCDVRA and CCDVAA anchors the verifier's anchor account sends before each line are
not in it, whatever the name says.
`exact` counts sponsored transfers by sponsor, whoever sent them; they are not tied to a line, so
CI's exact payments are included, and its basis says how many CI accounts sent.

`txHashes` are the transactions a line's figure is computed from, newest first, at most 100;
`txCount` is how many there are (decimal string, `"0"` on a null line). The list is complete exactly
when its length equals `txCount`, so the figure can be recomputed from the chain
(`scripts/ops/reconcile-euro.ts`): for `exact` the sponsored transfers, for `steadyStateTab` the
settleTab transactions, for `firstCycleAllIn` each counted tab's first settleTab and openTab and the
openLine of each line counted once. The three lines are read from one snapshot of the index, so a
line's figure, `txCount` and hashes agree while the follower applies blocks. An indexer deployed
before `txCount` listed at most 10 hashes per line (30 for `firstCycleAllIn`) and does not send it.

```json
{
  "exact": { "perCallEurMicro": "2500", "basis": "Mean fee of 2 sponsored exact-payment transfers (1 of them sent by CI accounts); each paid call is one transaction.", "txHashes": ["<64 hex>", "<64 hex>"], "txCount": "2" },
  "steadyStateTab": { "perCallEurMicro": "3333", "basis": "Fees of 1 settleTab transactions after each tab's first cycle, divided by the 3 calls their close vouchers proved.", "txHashes": ["<64 hex>"], "txCount": "1" },
  "firstCycleAllIn": { "perCallEurMicro": "12857", "basis": "openLine, openTab and first settleTab fees of 2 tabs (each line's fee counted once), divided by the 7 calls their first settlements proved.", "txHashes": ["<64 hex>", "…"], "txCount": "6" }
}
```

## Anchors

### `GET /v1/anchors`

Daily standing roots, newest first (at most 366). `txHash` is set once the RegisterData anchor is
finalized. `asOfHeight` is the block of the latest standing change the root includes, so the root
is that of the standing records as they stood after that block (to reproduce it, read `standingOf`
for each key at that block), and `leaves` is the number of records in it. `anchoring` is `off`
when this indexer has no anchor key: the roots are computed and served, and none is ever sent on
chain.

```json
{ "items": [ { "date": "2026-11-21", "root": "<64 hex>", "txHash": null, "asOfHeight": "51424305", "leaves": 12 },
             { "date": "2026-11-20", "root": "<64 hex>", "txHash": "<64 hex>", "asOfHeight": "51381102", "leaves": 11 } ],
  "anchoring": "off" }
```

The production indexer (`https://index.useopentab.com`) has no anchor key: on 29 Nov 2026 every
root it served had `txHash: null`, so its daily roots are not anchored on chain and cannot be
checked against one. Anchoring is opt-in (`ANCHOR_KEY_FILE`; `infra/railway/topology.ts`).

Root: RFC 6962 Merkle tree over every standing record, leaf = `encodeStandingKey(key) ‖
encodeStanding(standing)` (the contract's byte layouts), leaves sorted by the encoded key, leaf hash
`SHA-256(0x00 ‖ leaf)`, node hash `SHA-256(0x01 ‖ left ‖ right)`, empty tree `SHA-256()`. The anchor
is `RegisterData(ascii("OTSTD1") ‖ root)` (38 bytes) sent by the ANCHOR account shortly after UTC
midnight for the day that ended, once the follower has applied a block from after that midnight (the
root covers the standing records as of that block).

## Events (SSE)

### `GET /v1/events`

`text/event-stream`. Each message has `id:` (the indexer's event sequence number), `event:` and one
`data:` JSON line:

| event | data |
|---|---|
| `bureau` | `BureauEvent` |
| `registry` | `AgentEvent` plus `token` |
| `cis8` | `{ kind: 'registered'|'revoked'|'metadataUpdated', namespace, keyType, keyId, owner: string|null, txHash, blockHeight, at }` |
| `resync` | `{ reason }`: the server cannot replay what you missed; refetch any state you cache |

```
retry: 3000

id: 1842
event: bureau
data: {"kind":"DefaultReported","txHash":"…","blockHeight":"51042000","at":"…","data":{"tabId":"2","…":"…"}}

: heartbeat
```

Reconnect with `Last-Event-ID: <id>` (or `?lastEventId=`) to replay up to 1 000 missed events; more
than that gives `resync`. The replay is written as the client reads it, so it may be longer than
`SSE_BUFFER`; live events that arrive meanwhile follow it. A live client more than `SSE_BUFFER`
messages behind gets `resync` and is disconnected. A comment line is sent every
`SSE_HEARTBEAT_MS`. `429 too_many_streams` beyond `SSE_MAX_PER_CLIENT` streams from one client
(default 5); `503 too_many_clients` beyond `SSE_MAX_CLIENTS` in all.

## Health

### `GET /healthz`

`200` (`ok` or `degraded`) or `503` (`down`, the database is unreachable).

```json
{ "status": "ok", "database": "ok",
  "follower": { "height": "51041800", "tip": "51041801", "lag": "1", "halted": null, "tipReadAt": "2026-11-21T11:05:00.000Z" },
  "bootstrap": { "cis8004": "done", "cis8": "done (2 not located)" },
  "undecodable": { "recorded": 0 },
  "bureauModule": { "expected": "0e9c4127…1229", "live": "0e9c4127…1229", "matches": true, "checkedAt": "2026-11-21T11:05:00.000Z" } }
```

`bureauModule` is the summary of `GET /v1/bureau/module` (full 64-character module references).

`undecodable.recorded` counts the logged events the codec could not decode that came from history
before the module the indexer pins for their contract; they are stored raw and skipped (README,
"Undecodable events"). It does not make the status degraded. Indexers older than the field do not
send the field.

`follower.tipReadAt` is when the node last answered the follower's read of the finalized tip. While
the node cannot be reached, `tip` and `lag` keep their last values, so a lag of 0 alone does not show
that the follower is following. Indexers older than the field do not send it.

`degraded`: the follower halted (an undecodable event that may come from a pinned module, an SDK
that cannot read a block, or an upgraded registry: `halted` gives the reason), lags more than 120
blocks, has not had an answer from the node for `FOLLOWER_STALE_SECONDS` (default 90), has not run
yet, a one-off job failed (`bootstrap.*` starts with `failed:`) or halted (the
CIS-8 backfill met an undecodable event that may come from the pinned module: `halted: …`, not
retried), or tab_bureau runs a module other than `EXPECTED_BUREAU_MODULE` (`bureauModule.matches` is
`false`). An unknown live module (`live` null, the node not read yet) does not make it degraded.
