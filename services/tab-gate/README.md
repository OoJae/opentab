# tab-gate

A reverse proxy that puts any HTTP API on OpenTab tabs. It is the seller side of ccd-tab/v1 in one
container: the handshake, the terms document, voucher checks and receipts (`@opentab/seller`),
close acks, PastDue, the check_spend cache and automatic `reportDefault`. The seller session key
stays in keyd; tab-gate reaches it over keyd's socket.

## Routes

| Route | What |
|---|---|
| `POST /.well-known/ccd-tab/handshake` | the seller side of the handshake (spec §5): the HTTP binding, and the hellos the agent's A2A endpoint relays for the A2A binding (§5.1, `HANDSHAKE_A2A_URL`) |
| `GET /.well-known/ccd-tab/terms` | the canonical (JCS) terms document; `H(bytes)` is every agreement's `terms_hash` |
| `POST /tab/:id/close` | `{ ack, sig }` or `409 close_mismatch` with a lane snapshot |
| `GET /tab/:id` | for the tab's buyer only (`CCD-TAB-AUTH`, below): receipted, settled, outstanding, `settlementDue`, `pastDue`, lane snapshot; `401` for anyone else |
| `GET /healthz`, `GET /metrics` | health; Prometheus counters (charged calls, refusals, rate-limited requests, handshakes, reports, check_spend reads, the finalized-block watcher; "Metrics" below) and the handshake latency histograms (below) |
| every priced route | paid by a voucher (batch-settlement) or by x402 `exact`, then proxied |
| `POST /mcp` (with `MCP_TOOLS`) | priced routes as MCP tools, each call paid in `_meta["x402/payment"]` (below) |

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

## Limits on paid calls

| Limit | Refuses | Setting |
|---|---|---|
| charges no voucher acknowledges yet, per tab | `409 unproven_limit` with `limit` and `unproven`, before the call is claimed; nothing is charged | `MAX_UNPROVEN_MICROCCD` (two calls of the highest price plus 16 of the lowest; `0` turns it off) |
| refused paid, status and close requests, per client | `429 rate_limited` with `Retry-After`, before any chain read | `PAID_REFUSAL_BURST` (60), `PAID_REFUSAL_PER_MINUTE` (60); a burst of 0 turns it off |
| a tab id more than 100 above the highest tab id the gate knows exists, after the gate raised the bound from the chain (at most once per 10 s) | `402 unknown_tab` (`404` on `GET /tab/:id`, `400` on a close), without a read of that id | `MAX_TAB_ID_AHEAD` (100; the seller SDK's `maxTabIdAhead`, whose own default is 1000) |
| a voucher dated more than 15 s ahead of the gate's clock, or at or after the tab's `close_requested_at` or the line's `valid_until` | `402 voucher_stale`, `403 tab_not_active`, `403 line_expired` | the seller SDK's `maxFutureSkewMs` |

**Unacknowledged charges.** A voucher proves its lane's charges up to its `acked_cumulative`, and
a default report proves nothing more, so the last call on each lane stays unproven until the buyer
calls on that lane again. A buyer that stops calling could otherwise leave one call per lane
unpaid, up to 16 per tab. The gate bounds what a tab may leave unacknowledged at once (less what
is already settled). The default is two calls of the highest price plus the lowest price on each of
the 16 lanes a tab can have. On Meter's prices that is 6.08 CCD: its 3 CCD ask stands
unacknowledged at most twice at a time, while 0.005 CCD data calls still run on all 16 lanes. On a
gate with one price (Notary's 2 CCD lint) the default never refuses, since one call per lane is the
most a tab can leave unacknowledged there anyway; `MAX_UNPROVEN_MICROCCD` bounds it further (4 CCD:
two lints at a time). The refused buyer's lane is rewound and nothing is charged; it goes on on a
lane that holds a receipt, or after a call in flight ends. The bound must be at least the highest
price, or the gate refuses to start.

**Refused requests.** A voucher, a status request or a close is checked against the chain (the
tab, its line, check_spend) before its signature can be, because the signing key is the line's. So
a client sending forged ones with fresh tab ids would make the gate read the public node for each.
The gate keeps a token bucket per client (as `TRUST_PROXY` finds it, "Handshake checks" below).
Each paid, status, close or MCP request takes a token before anything is read for it, and a client
with none left is answered `429`. The token goes back as soon as the request is admitted to a call
(its voucher or payment checked out, before the upstream is called), or when its answer is not a
refusal. A refusal is a `400`, `401`, `402`, `403`, `404`, `413` or `503` the gate gave itself,
without a receipt, before admitting the request (an upstream's own answer never counts), and a
refused paid MCP tool call. So:

- requests sent at once are counted at once: a client never has more requests being checked against
  the chain than it has tokens, however many it sends together;
- a `503` (the chain could not be read for the request) counts, so while the node is failing a
  client's forged requests are not read for free; an honest buyer retrying through an outage is
  slowed to the refill rate (one a second by default) once its burst is spent;
- refusals beyond the burst take the bucket below zero (down to minus the burst), so a flood is
  paid back at the refill rate;
- a buyer whose calls are served is not slowed by how many it makes (Scout's 16-lane bursts): a
  call holds its token only while it is checked (an exact payment through `/verify`), not while the
  upstream answers or the payment settles, so only more than `PAID_REFUSAL_BURST` (60) of its calls
  being checked at the same moment would wait;
- a tab whose buyer's signature verified here in the last 10 minutes (a paid call admitted, a status
  request or a close answered) skips the bucket: a client address can be shared (Railway's outbound
  address serves other tenants), and requests naming such a tab cost no chain read the gate has not
  just made (its tab and line are cached), so another client draining the address's bucket with
  forged requests cannot stop that buyer's calls, status reads and closes.

`409`s (a lane or voucher in flight, which an honest buyer retries) do not count. A request without
a payment header is answered `402` from the price table and never limited.
`tabgate_rate_limited_total{route}` (`paid`, `status`, `close`, `mcp`) counts the `429`s.

**Tab ids.** Tab ids are the bureau's counter. A tab id more than `MAX_TAB_ID_AHEAD` (100) above the
highest tab id the gate knows exists (a tab in its store at start, a tab it read, a `TabOpened` event)
is refused without reading that id, so forged ids cost nothing beyond it, and those within it are
read at most once per 30 s each, by all clients together. When more than 100 tabs opened bureau-wide
since the gate last saw one (the finalized-block watcher was down that long, `tabgate_watcher_*` on
`/metrics`), the first such id makes the gate raise the bound from the chain: it reads the tabs 100,
200, 400... above the bound while they exist, then narrows down (at most 16 reads, at most once per
10 s, and never the id asked for), so a new tab is found again within seconds. A gate with an empty
store bounds nothing until it reads its first tab or sees one open.

**Pending timeout.** A tab call in flight longer than `PENDING_TIMEOUT_MS` is stale: a replay of
its voucher is served again, and another voucher on its lane closes it with a zero-charge receipt.
The default is the larger of 120 s and `UPSTREAM_TIMEOUT_MS` + 30 s, and the gate refuses to start
when `UPSTREAM_TIMEOUT_MS` is at or above `PENDING_TIMEOUT_MS`, so a slow call is never served twice
while it still runs.

## MCP tools (spec §4.1)

With `MCP_TOOLS` set (a JSON list of `@opentab/mcp` tool definitions, each over one priced route:
`{ name, title?, description, inputSchema, annotations?, route: { method, path, query?, body? } }`,
`{arg}` in the path), the gate serves those routes as MCP tools at `POST /mcp` (Streamable HTTP,
stateless, JSON answers; GET and DELETE answer 405; a JSON-RPC batch answers 400, so one POST is
one call). `tools/list` is free and names each tool's price (its route's `PRICES` entry) in the
description and in `_meta["ccd-tab/v1"]`. A `tools/call`:

1. maps the arguments onto the route (an undeclared, missing or dot-segment argument is
   `invalid_arguments` before any payment is read);
2. runs the payment in `_meta["x402/payment"]` through the same exact and tab middlewares as HTTP,
   as the request the voucher binds: `POST /mcp/tools/<name>` whose body is the JCS form of the
   arguments. No HTTP route serves that path, so a tool voucher pays only the tool call. The
   payment must be a PaymentPayload object: any other value (a JSON string, base64) is refused
   `malformed_payment` without being decoded, so an edge that reads the object (Meter's ask limit)
   sees every payment the gate accepts;
3. forwards the route to the upstream (no payment header reaches it), receipts the answer
   (`ccd-tab-charge` honoured, 400 and above charged 0) and answers the tool result: the body as one
   content item, the receipt in `_meta["x402/payment-response"]` as an x402 SettleResponse
   (`extra` = the receipt object). An unpaid or refused call is `isError` with the x402
   PaymentRequired of the route (`error` = the refusal code) in `structuredContent` and
   `content[0].text`; `_meta["ccd-tab/v1"]` carries the HTTP status and tab-gate's refusal body.

Lanes, limits, PastDue, idempotent replays and exact single use are shared with the HTTP routes:
one store, one exact payment log. Why in tab-gate and not in front of an MCP server: the payment is
inside the JSON-RPC body, and only the process that holds the receipt store can admit a voucher.
`tabgate_mcp_calls_total{outcome}` counts paid and refused tool calls, each once (the unpaid run
that reads a refusal's offer is not counted). The buyer's side is
`@opentab/mcp`'s local proxy (`packages/mcp/README.md`). MCP needs `MODE=full`.

## Handshake checks

The handshake (`@opentab/handshake`) always runs its P0 checks: the hello's signature, audience,
times and nonce, the line, the buyer's standing and agent, the session keys' CIS-8 bindings, the
registry module pins and the proposed terms. tab-gate also runs the P1 checks, each on unless
configured off (`src/handshake.ts`; `main.ts` builds them from `registryAdapters`):

| Check | Refuses | Reads, cold | Setting |
|---|---|---|---|
| the buyer's badge, recomputed locally | `403 badge_invalid`, unless the seller policy has `admitBadgeInvalid`; `503 chain_unavailable` when its card could not be fetched (admitted under the same policy) | `agentOf`, one card fetch (SSRF-safe, hashed against `metadata_hash`) | `HANDSHAKE_BADGE_CHECK` |
| every credential of the line owner valid through the line's `valid_until` | `403 owner_credential_expired` | `getAccountInfo` | `HANDSHAKE_CREDENTIAL_CHECK` |
| this seller's card hashes to its `metadata_hash`, declares `aud.url`, and, when it carries a signature (spec §2.12), is signed by a key CIS-8 binds to the seller's owner | `503 card_unavailable`, `403 url_not_in_card`, `503 card_signature_invalid` | `agentOf`, one card fetch; `ownerOfKey` per signing key of a signed card | `HANDSHAKE_CARD_CHECK` |
| per buyer badge, as soon as the line authenticates it, before the badge and credential reads (a replayed hello gives its token back) | `429 rate_limited` with `Retry-After` | none | `HANDSHAKE_BADGE_BURST` (5), `HANDSHAKE_BADGE_PER_MINUTE` (6) |
| per client, before the body is read | `429 rate_limited` with `Retry-After` | none | `HANDSHAKE_SOURCE_BURST` (30), `HANDSHAKE_SOURCE_PER_MINUTE` (60) |

The badge and credential reads start only once the line pins the presented key and names the
presented badge, and only within that badge's budget, so an unauthenticated hello never makes the
gate fetch a card. Badges, cards and credentials are cached per token or account for
`HANDSHAKE_CACHE_TTL_MS` (5 min). A failed read or card fetch is never cached: a buyer whose card
host fails once is answered `503` for that handshake and checked again on the next, not refused for
5 minutes; a card host that keeps failing is fetched once per handshake its badge's budget allows.
At start the gate
fetches its own card and logs an error when handshakes would be refused for it (`own card does not
declare the handshake URL`, `own card is missing or does not hash to its on-chain metadata_hash`);
it still starts, since the tabs already open keep being served.

Every per-client limit (this one, and the bucket of refused requests in "Limits on paid calls")
finds the client as `TRUST_PROXY` says:

- `railway`: `X-Real-IP`, which Railway's public edge sets to the client's address (it replaces
  any copy the client sent), then the leftmost `X-Forwarded-For` entry. Railway's handling of
  `X-Forwarded-For` varies (sometimes appended, sometimes stripped), so it comes second. An agent's
  edge in front of the gate forwards both headers as Railway set them.
- `caddy`: the last `X-Forwarded-For` entry, behind a proxy that appends the address it saw (the
  self-hosted Caddy front, a local edge); a client's own entries come before it.
- `none` (or `0`, the default): the socket's remote address.
- `1`, the older spelling, is `railway` when Railway runs the process (it sets
  `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID` and `RAILWAY_ENVIRONMENT_ID`) and `caddy` elsewhere.

An IPv6 client counts as its /64, and an IPv4-mapped IPv6 address as its IPv4 address. Each mode
falls back to the socket address, which behind the edge is the edge's own: every client then
shares one bucket (30 at once, then 60 a minute), which shows as `rate_limited` on `/metrics`. A
burst of 0 turns a limit off.

### New tabs

The bureau counts a seller's `max_new_tabs_per_day` for the seller as a whole and accepts any tab
limit above 0, so one owner's lines could take every new tab of the day with 1-microCCD tabs. The
gate's handshake (the responder's `localPolicy`) refuses, on top of the on-chain policy:

| Limit | Refuses | Setting |
|---|---|---|
| a proposed tab limit under the floor | `422 limit_out_of_range` | `HANDSHAKE_MIN_TAB_LIMIT_MICROCCD` (1000000, 1 CCD; `0` or `1`: no floor) |
| a new tab past the line owner's count for the UTC day | `429 daily_budget_exhausted` with `Retry-After` up to 00:00 UTC | `HANDSHAKE_NEW_TABS_PER_OWNER_PER_DAY` (3; `0`: no cap beyond the on-chain policy) |

Scout's tabs (20 CCD with Meter, 5 CCD with Notary) are above the floor, and the Lapse probe's
(1 CCD) is at it. The count of new tabs:

- is kept per line owner: an account and all its aliases count as one owner; for a T1/T2 line it
  is also kept per identity (the line's subject key), so one identity cannot pass it through
  several owner accounts. A T0 line names no identity, so one person with several accounts, each
  with a T0 line, still gets the count per account;
- counts agreements as the gate signs them, so an agreement whose tab is never opened still
  counts, and a failed `openTab` retried with a new handshake counts twice; an agreement the gate
  could not sign gives its count back;
- is kept in the store file (`STORE_PATH`), so a restart or a deploy does not reset it; several
  instances of one seller would need one shared store.

Runs that open several tabs a day with one seller under one owner (repeated hosted runs, Lapse
drills, retries) reach the cap: raise `HANDSHAKE_NEW_TABS_PER_OWNER_PER_DAY` on the gate for such
days. The cap does not stop several owners together from using up the seller's on-chain
`max_new_tabs_per_day` (20 in the policies Meter and Notary registered with): with 3 a day per
owner, 7 owners do.

### The A2A binding (spec §5.1)

A buyer may run the handshake over A2A JSON-RPC instead: a `SendMessage` to the seller agent's A2A
endpoint (`/a2a/v1` on Meter and Notary) carrying the same `{ hello, sig }`. The agent serves A2A
and this gate holds the responder, so the agent's endpoint relays each hello to this gate's
handshake route, as its edge forwards an HTTP hello (`@opentab/handshake`'s `a2aHandshakeExtension`
with `gateForward`, `X-Forwarded-For` passed on), and wraps the answer in an A2A message. Set
`HANDSHAKE_A2A_URL` to that endpoint (the URL in the seller's card): a hello dialled there names it
in `aud.url`, and the gate's one responder then answers at both URLs. Both bindings share its nonce
store, per-badge and per-client budgets, P1 checks and `/metrics`; with the card check on, the card
must declare the A2A endpoint too (a JSON-RPC `supportedInterfaces` entry does), and `main.ts` logs
at start whether it does. Without `HANDSHAKE_A2A_URL` a relayed hello is refused
`403 wrong_audience_url`.

`/metrics` carries, as Prometheus histograms (seconds, buckets from 5 ms to 30 s):

- `tabgate_handshake_duration_seconds{outcome}`: each handshake request, from arrival to answer,
  by outcome (`accepted` or the refusal code);
- `tabgate_handshake_check_duration_seconds{check,result}`: each `badge`, `credentials` and `card`
  call, cache hits included (`result` is `error` when it threw);
- `tabgate_handshake_chain_read_duration_seconds{read,result}`: each chain read of the responder.

Quantiles come from the buckets, for example
`histogram_quantile(0.95, rate(tabgate_handshake_duration_seconds_bucket{outcome="accepted"}[1h]))`.

`scripts/preflight.ts` runs the same checks, read-only, against OpenTab's hosted agents (and any
`--buyer <token>`), and `scripts/bench-handshake.ts` times whole handshakes, cold and warm, with and
without the P1 checks, over fakes with configurable delays:

```sh
pnpm --dir services/tab-gate exec tsx scripts/preflight.ts            # node reads and HTTPS GETs only
CHAIN_MS=150 CARD_MS=650 pnpm --dir services/tab-gate exec tsx scripts/bench-handshake.ts
```

LOCAL SIMULATION: measured 26 Nov 2026 on a laptop shared with other jobs (load average 6 to 20),
over fakes with the delays shown, 30 handshakes per cell (15 in `e2e/local`), p50 / p95 in ms. "Gate" is the gate's answer; "buyer" is the buyer's whole
`open()`, its own checks of the seller included:

| Setting | P0 cold | P0 warm | P1 cold | P1 warm |
|---|---|---|---|---|
| bench, no delay: gate | 7.9 / 27.8 | 6.5 / 24.6 | 10.7 / 18.0 | 7.4 / 15.0 |
| bench, reads 50 ms, cards 100 ms: gate | 113 / 127 | 110 / 123 | 232 / 325 | 124 / 165 |
| bench, reads 50 ms, cards 100 ms: buyer | 228 / 254 | 222 / 270 | 426 / 556 | 260 / 410 |
| bench, reads 150 ms, cards 650 ms: gate | 312 / 343 | 310 / 321 | 966 / 972 | 311 / 318 |
| bench, reads 150 ms, cards 650 ms: buyer | 628 / 695 | 624 / 653 | 1,785 / 1,810 | 623 / 634 |
| `e2e/local` (LOCAL SIMULATION: HTTP, keyd sockets, no delay): buyer | 32.0 / 35.2 | 30.9 / 40.0 | 36.4 / 43.3 | 30.2 / 32.7 |

150 ms and 650 ms are the p50 of one testnet node read and of one cold fetch of Meter's card,
measured from the same laptop (`LIVE=1 pnpm --dir packages/handshake bench`). Cold, the gate waits
for `lineOf`, then for the buyer's `agentOf` and card fetch: about one card fetch more than P0. The
buyer's checks of the seller add about the same before it dials. Warm, every P1 answer comes from a
cache. Handshakes are rare (one per tab), so most hosted ones will be cold; their numbers come from
`/metrics`.

The bench also runs each binding (`BINDINGS`, default `http,http-edge,a2a`): `http` straight into
the gate (the table above), `http-edge` through agent-kit's edge in front of the gate, and `a2a`
through agent-kit's A2A route relaying to the gate, the last two as Meter and Notary serve them.
LOCAL SIMULATION: measured 26 Nov 2026 on the same laptop (load average about 3 to 5), 30 handshakes
per cell, p50 / p95 in ms. "Seller" is the seller's answer (the agent and the gate); "buyer" is the
whole `open()`:

| Setting | P0 cold | P0 warm | P1 cold | P1 warm |
|---|---|---|---|---|
| no delay, `http-edge`: seller | 3.3 / 5.3 | 3.0 / 4.9 | 5.3 / 11.5 | 3.0 / 4.5 |
| no delay, `a2a`: seller | 3.8 / 6.8 | 3.4 / 5.5 | 4.6 / 7.2 | 3.1 / 4.4 |
| no delay, `http-edge`: buyer | 8.3 / 10.8 | 7.7 / 10.6 | 13.3 / 22.3 | 8.1 / 10.1 |
| no delay, `a2a`: buyer | 8.5 / 12.3 | 8.3 / 11.2 | 10.7 / 13.5 | 8.2 / 9.9 |
| reads 150 ms, cards 650 ms, `http`: buyer | 622 / 640 | 622 / 629 | 1,778 / 1,809 | 620 / 663 |
| reads 150 ms, cards 650 ms, `http-edge`: buyer | 620 / 629 | 622 / 634 | 1,775 / 1,781 | 618 / 622 |
| reads 150 ms, cards 650 ms, `a2a`: buyer | 618 / 622 | 618 / 621 | 1,777 / 1,784 | 618 / 623 |
| reads 150 ms, cards 650 ms, `a2a`: seller | 309 / 311 | 309 / 310 | 964 / 968 | 309 / 312 |

With no delays, the A2A binding's seller answer is within about a millisecond of `http-edge`,
which is within run-to-run noise: +0.5, +0.4, −0.7 and +0.1 ms at p50 in the table above, and
+1.1 ms (3.0 against 4.1) for P1 warm in a rerun at a similar load (20 per cell), whose other cells
were within 0.2 ms. Its extra work is one more JSON parse and JCS serialization of the envelope each
way, and the JSON-RPC wrapping. With network-like delays the difference is lost in the noise.

In `e2e/local` (LOCAL SIMULATION: real HTTP and keyd on one machine, `test/a2a.test.ts`) the
buyer's handshake through the agent takes 34.0 / 38.3 cold and 31.9 / 36.1 warm over HTTP, 33.3 /
39.0 and 32.4 / 34.1 over A2A.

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

## AAuth agent tokens (opt-in)

Off unless `AAUTH_ISSUERS` is set. A buyer agent may present an AAuth agent token (AAuth Protocol
draft -11) on any request: a JWT from an AAuth agent provider, such as Concordium's
(`https://aauth-testnet.agentcards.site`), that names the agent's badge and binds its session key
(`cnf`), with each request signed by that key (RFC 9421: `Signature-Input`, `Signature`,
`Signature-Key: sig=jwt;jwt="…"`, `Content-Digest` with a body). The provider issues a token only
for a key that is Active in CIS-8 under `ccdtab:session-v1` and linked by a live CIS-8004 badge of
the same owner, and only to whoever proves the key. Scout (`AAUTH_PROVIDER`) and `opentab mcp`
(`--aauth-provider`) present one; `@opentab/aauth` is the client and the verifier.

The gate verifies it when present and says what it found. It never refuses a request for it: a
request without AAuth, or with an AAuth signature that does not verify, is served exactly as
before, and the voucher still decides what is paid.

1. **Verification** (`src/aauth.ts`): the request signature over the method, `AAUTH_AUTHORITY` (the
   host buyers sign for: default the host of `PUBLIC_URL`, the right one behind the agent's edge),
   the path and query, the body's digest and the token; `created` within 60 s; the token signed by
   a key in its issuer's published JWKS (`/.well-known/aauth-agent.json`, then its `jwks_uri`;
   cached, refetched for an unknown `kid` at most once a minute), `typ` `aa-agent+jwt`, `iss` in
   `AAUTH_ISSUERS`, not expired; the request signed by the token's `cnf` key.
2. **The tab.** On a paid call (HTTP or an MCP tool call), whether the token is the tab's buyer:
   `match` when its key is the line's pinned session key and its badge the line's buyer agent with
   the line's owner, `key_only` when only the key is, `mismatch` otherwise. The voucher already
   proves the key; the token adds that a live badge linked it when the provider issued it (at most
   an hour ago) and a standard identity the upstream can read without ccd-tab.
3. **What it says.** The forwarded call carries `x-aauth-agent` (the token's `sub`), `x-aauth-issuer`,
   `x-aauth-badge` (the CIS-8004 token id, when the badge is in this network's registry) and, on a
   paid call, `x-aauth-tab-buyer` (`match`, `key_only` or `mismatch`). While AAuth is on, a client's
   own `x-aauth-*` headers are always dropped, so the upstream can trust them. `/metrics` counts
   `tabgate_aauth_requests_total{result}` (`match`, `key_only`, `mismatch`, `verified` for a request
   that is not a paid call, `invalid`) and `tabgate_aauth_invalid_total{code}`; the log has one line
   per agent token (`AAuth agent`: agent, issuer, badge, expiry, result, tab) and, at most once a
   minute per reason, `AAuth signature not verified; request served without it`.

Nothing is sent to the buyer: receipts, terms and every answer are unchanged.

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

The proxy drops hop-by-hop headers both ways (with `Expect`, `Proxy-Connection` and every field a
`Connection` header names), asks the upstream for `accept-encoding: identity` and removes any
`content-encoding`, because the receipt hashes the exact bytes the buyer receives. The gate reads a
request body in full before it forwards it, so a client's `Expect: 100-continue` is the gate's own
server's to answer; forwarded, fetch would refuse it and the call would fail `502`.

Payment headers (`PAYMENT-SIGNATURE`, `X-PAYMENT`, `PAYMENT-RESPONSE`) never reach the upstream in
full mode, nor on a tab-paid call in passthrough mode: an `exact` PAYMENT-SIGNATURE is a
sender-signed transaction still waiting for the sponsor's signature, and a voucher is the buyer's
commitment. Only an unpaid passthrough call keeps them, for the upstream's own x402.

Upstream response bodies are streamed by the proxy, never buffered there. A passthrough body goes
to the client as it arrives. A tab-paid body is necessarily read in full before the answer is sent,
because its `ReceiptV1` (with `response_hash`) travels in the `PAYMENT-RESPONSE` header: the seller
middleware reads it chunk by chunk, hashing as it goes, up to 8 MiB; a larger body is cut off there
(the upstream stream is cancelled) and answered `502` charged 0. A body that fails part way (the
upstream reset, or `UPSTREAM_TIMEOUT_MS`, which covers the body too, fired while it streamed) is
answered `502 upstream_failed` charged 0 with its receipt, so the lane moves on at once instead of
staying busy for the pending timeout. An exact-paid body is read in full before settling (below).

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
| settled and answered, but the answer is not written in full (the client, or the edge in front of the gate, gave up) | the write is dropped, logged as a warning | yes; the payment stays settled, and sent again its call is served |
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
- **delivered**: written once the whole answer has been handed to the HTTP server (the server read
  the last byte of its body), once per payment and once per settlement transaction. Until then the
  request keeps its claim on the payment, so the same payment sent meanwhile is answered
  `payment_in_flight`; a write dropped first leaves the payment settled. An answer nothing has read
  in full after 15 minutes is cut off (the connection is dropped) as its claim goes, logged as a
  warning, so it can never be recorded delivered after the same payment was served again. Every
  later replay gets `payment_already_used` with the settlement, and nothing reaches the facilitator
  or the upstream.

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
`exactPayments`) the records live in memory and a restart loses them. A call is recorded delivered
only after its answer was handed over, so a process that stops while it writes leaves the payment
settled, and the same payment sent again is served. Bytes the HTTP server has taken can still be
lost on the way (the gate cannot see the buyer's side); a replay then gets the settlement, not the
body. If recording the delivery itself fails after the write, the error is logged and the payment
stays settled.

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

## Metrics

Besides the handshake histograms and the MCP counter above, `/metrics` carries:

- `tabgate_paid_calls_total{payment,via}`: charged calls, `payment` `tab` (a receipt with
  `charged > 0`) or `exact` (a delivered exact payment), `via` `http` or `mcp`. A zero-charge receipt
  (an upstream error, `ccd-tab-charge: 0`, a body too large or one that failed) is not a paid call.
  Like every counter here it starts at 0 when the process starts, so a deploy resets it: compare its
  increase over a window, not its value with an all-time count;
- `tabgate_refusals_total{status}`: `402` and `403` answers of calls that were not admitted;
- `tabgate_rate_limited_total{route}`: requests refused by the per-client bucket of refused requests;
- `tabgate_reports_total{outcome}`, `tabgate_check_spend_reads`, `tabgate_check_spend_invalidations`;
- the finalized-block watcher: `tabgate_watcher_streams_total`, `tabgate_watcher_errors_total`,
  `tabgate_watcher_blocks_total`, `tabgate_watcher_last_block_height` and
  `tabgate_watcher_last_block_seconds` (Unix time the gate received the last finalized block). A
  stream stuck reconnecting shows as growing errors and a last block that stops moving; the check_spend
  cache then relies on its 30 s TTL alone. Each stream error is logged as a warning
  (`finalized-block stream failed; reconnecting`);
- with AAuth on: `tabgate_aauth_requests_total{result}` and `tabgate_aauth_invalid_total{code}`
  ("AAuth agent tokens" above).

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
`PAY_TO`, `STORE_PATH` (the receipt store, and the exact payments' delivery state in a table of the same file), the handshake settings (`HANDSHAKE_*`, `TRUST_PROXY` (`0`/`none`, `caddy`, `railway`, or `1`): "Handshake checks" above; `HANDSHAKE_A2A_URL`: "The A2A binding"), `HOST`, `PORT` (8403), `GRPC_*` (the finalized-block watcher streams on its own client with
`GRPC_STREAM_TIMEOUT_MS`, default 24 h, because the web-sdk applies a client's call deadline to streams too), `REPORT_INTERVAL_MS`,
`UPSTREAM_TIMEOUT_MS` (30 s), `PENDING_TIMEOUT_MS`, `MAX_UNPROVEN_MICROCCD`, `PAID_REFUSAL_BURST`, `PAID_REFUSAL_PER_MINUTE` and `MAX_TAB_ID_AHEAD` ("Limits on paid calls" above), `HANDSHAKE_MIN_TAB_LIMIT_MICROCCD` and `HANDSHAKE_NEW_TABS_PER_OWNER_PER_DAY` ("New tabs" above), `MAX_REQUEST_BYTES` (1 MiB; larger bodies get 413, also on unpaid passthrough calls), `MCP_TOOLS`
(the MCP endpoint's tools, above; every route must be in `PRICES`; full mode only), `AAUTH_ISSUERS`
and `AAUTH_AUTHORITY` ("AAuth agent tokens" above; off while unset). At start it checks the node is testnet and the seller is registered, and
takes `payTo` from the seller's registered snapshot wallet.

## Run

```sh
pnpm --dir services/tab-gate start                                   # tsx src/main.ts
docker build -f services/tab-gate/Dockerfile -t opentab-tab-gate .   # from the repo root
pnpm --dir services/tab-gate exec vitest run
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
`test/limits.test.ts` covers the limits on paid calls, a body that fails part way and the metrics.
`test/handshake.test.ts` runs the handshake with the real P1 adapters over an in-memory chain and
cards served over HTTP (`test/handshakeWorld.ts`): every refusal of the table above, at the gate and
at the buyer, and the metrics.
`e2e/local` runs two tab-gates over real HTTP against the facilitator, keyd daemons and a fake
bureau; `startLoop({ handshakeChecks: true })` runs them with every handshake check on
(`e2e/local/test/handshake.test.ts`). `main.ts` wires the live adapters: `GrpcBureauReader`,
`FinalizedBlockWatcher`, `registryAdapters` (the handshake's chain, badges, cards and credentials),
`HttpRelayClient`, `SqliteSellerStore` and `KeydClient`.

## Proven on testnet

Meter's and Notary's hosted gates run against `tab_bureau` <13064,0>; the hosted record of 28 Nov
2026 ([`e2e/runs/2026-11-28-hosted-211449Z.md`](../../e2e/runs/2026-11-28-hosted-211449Z.md))
re-checks with `opentab verify demo --bundle`:

- a seller registered with `registerSeller` ([`0ace9c2d…`](https://ccdexplorer.io/testnet/transaction/0ace9c2def2825fff46cb55fa1910850c3de36a4541fe8b0b9585bcae2823682),
  19 Nov, CI), and live lines and tabs served through the gate: Scout's tab 33 with Meter, opened by
  [`8731bba0…`](https://ccdexplorer.io/testnet/transaction/8731bba0fa9320581a13bafe88cca072ff366d24b949e017cd1b77092c1719c6)
  and settled with Meter's close ack eight times, the last by
  [`c0b1c063…`](https://ccdexplorer.io/testnet/transaction/c0b1c0631e1c04b7894a5c07344cf42e64a62d69fa62b896e3f45511c345b088)
  (1,363 calls, 28 Nov); a burst of 400 calls on 16 lanes on tab 46, settled once by
  [`91a26f10…`](https://ccdexplorer.io/testnet/transaction/91a26f101fd125162d653246ff88c213e6f02a0fa7a9008966b29369f0c0af70);
  two Notary lints on tab 48, settled by [`d942c65b…`](https://ccdexplorer.io/testnet/transaction/d942c65bf9ec035c644e8182ba17b34836ef1ce83da8fd8e9fdf74f3e48d6f2a);
- `reportDefault` relayed by the facilitator's relay account: Meter's gate reported the STAGED
  Lapse-1's default from its own vouchers, [`fc24fa47…`](https://ccdexplorer.io/testnet/transaction/fc24fa47f7da2df9b8f2531f1afc71a1137f640928e117bb728ac31f2e936777)
  (28 Nov), sent by SPONSOR2;
- a default refused at a second gate: Notary's gate refused Lapse-3 STAGED's handshake `403
  owner_defaulted` 4.6 s after the block of that report (28 Nov), and in the CI golden path of the
  same day ([`e2e/runs/2026-11-28-golden-path-115933Z.md`](../../e2e/runs/2026-11-28-golden-path-115933Z.md))
  CI seller 2's gate answered a fresh handshake `403 owner_defaulted` 2.2 s after `DefaultReported`
  finalized;
- an x402 `exact` CCD payment through a gate (CI seller 2's tab-gate, run locally against testnet
  with a facilitator whose sponsor paid the fee):
  [`7ed6dc33…`](https://ccdexplorer.io/testnet/transaction/7ed6dc336b387e8cf38ecea37e3cf9418ce90640b4a3ae863bd3eec8d84a71b7)
  (0.05 CCD, 28 Nov, CI).

Not yet measured on testnet: the time from a finalized `DefaultReported` to a refused paid call of
a tab already open at a second gate (the finalized-block watcher dropping its check_spend answer).
