# @opentab/handshake

The ccd-agent-auth/v1-lite handshake of ccd-tab/v1 (`spec/ccd-tab-v1.md` §5). A buyer agent and a
seller agent authenticate each other with CIS-8-bound session keys, check each other against the
chain, and come out with a `TabAgreementV1` signed by both, ready for `openTab`. No human and no
transaction are involved.

```
buyer                                                   seller
  preflight: sellerOf, agentOf(seller), lineOf, standingOf,
             seller key binding, terms vs policy
  POST /.well-known/ccd-tab/handshake  {hello, sig} ───►  parse (JCS, strict schema)
                                                          times, aud, signature
                                                          lineOf, standingOf, ownerOfKey, agentOf,
                                                          module pins, own records (cached)
                                                          line binds the key and badge, then nonce
                                                          line-level check_spend, P1 checks, policy
                                      ◄─── {accept, sig}  agreement signed, accept signed
  verify accept + agreement against the pinned
  seller key, transcript hash, payTo, every term,
  grace floor
  sign the agreement → OpenTabParams
```

## Wire format

Request body `{ "hello": HandshakeHello, "sig": hex(64) }`; `200` body
`{ "accept": HandshakeAccept, "sig": hex(64) }`. `sig` is the session key's signature over
`"CCD-TAB/v1/hello" ‖ JCS(hello)` or `"CCD-TAB/v1/accept" ‖ JCS(accept)`: ed25519 for the seller,
and for the buyer in the scheme of the key the line pins (spec §2.0). The hello names an ed25519
buyer key in `iss.sessionKey` (64 hex digits) and an EVM buyer key (`eip155:<chain id>` /
`secp256k1-compressed`, signing with EIP-191 `personal_sign` as 64-byte `r‖s`, low S) in
`iss.sessionKeyId`, the lowercase hex of its serialized ExternalKeyId (spec §5); exactly one of the
two. The responder checks the signature under the presented key id before any chain read, then
requires the line to pin exactly that key id (`key_mismatch`), so the line's key decides the
scheme. An ed25519 hello is parsed and answered as before. Both bodies must be the
RFC 8785 serialization of the envelope byte for byte; anything else is refused. Errors are
`{ "error": "<snake_case>", "message": "...", "explain"?: "<url>" }`, with the status listed in
`RESPONDER_ERRORS` (`src/errors.ts`), for example `401 bad_signature`, `403 wrong_audience_url`,
`403 key_revoked_or_displaced`, `403 owner_defaulted`, `409 replayed_nonce`, `413 body_too_large`,
`422 limit_out_of_range`, `429 rate_limited` (with `Retry-After`), `429 daily_budget_exhausted`
(with `Retry-After` to 00:00 UTC), `503 chain_unavailable`.

### A2A JSON-RPC binding (`src/a2a.ts`, spec §5.1)

The same envelopes over A2A v1.0: the buyer sends `{ hello, sig }` as the one data part
(`mediaType: application/json`) of a `SendMessage` to the seller's A2A endpoint, with
`A2A-Version: 1.0`, `A2A-Extensions: urn:ccd-tab:v1`, the message's `extensions: ["urn:ccd-tab:v1"]`
and `metadata["urn:ccd-tab:v1"] = { handshake: "hello" }`. The seller answers with an agent
Message whose one data part is the HTTP answer body, with `metadata["urn:ccd-tab:v1"]` =
`{ handshake: "accept" }` or `{ handshake: "error", status, retryAfterSec? }` (the HTTP status and
`Retry-After` of the same code). JSON-RPC errors are left to the A2A envelope.

Only the transport differs. The signatures are over `JCS(hello)` and `JCS(accept)` of the parsed
values; the seller hands `JCS(data part)` to the same `HandshakeHttpHandler` and responder, so
expiry, replay (one nonce store for both bindings), the audience and every P1 check run unchanged.
`aud.url` is the A2A endpoint URL dialled, which the seller lists in `publicUrls`.

```ts
// Buyer: dial the A2A endpoint with the A2A transport.
const initiator = new HandshakeInitiator({ ...config, transport: a2aTransport() });
await initiator.open({ ...request, url: 'https://api.example/a2a/v1' });
chooseHandshakeTarget('auto', origin, verifiedCard?.json ?? null); // { binding, url }

// Seller: an agent-kit A2A extension in front of the responder's HTTP handler.
const ext = a2aHandshakeExtension(handlerForward(handler));           // responder in this process
const ext = a2aHandshakeExtension(gateForward({ gateUrl: TAB_GATE_URL })); // responder in tab-gate
createAgentApp({ ..., a2a: { extensions: [ext] } });
```

`gateForward` posts the envelope to the gate's handshake route as the agent's edge forwards an HTTP
hello, passing `X-Forwarded-For` on unchanged, so the gate's per-source limit counts the real
client (the gate reads it only behind `TRUST_PROXY=1`); a gate that does not answer gives the
edge's own `502 gate_unavailable`. `handlerForward` puts every A2A hello in one per-source bucket
by default, since the headers it sees are the client's own; pass `lastForwardedFor` as its
`sourceOf` only behind a proxy that appends the client's address to `X-Forwarded-For`. A card declares
the bindings it answers in its `urn:ccd-tab:v1` params as `handshakeBindings` (`["http", "a2a"]`;
absent means `["http"]`); `chooseHandshakeTarget('auto', …)` dials A2A only when a card declares it
alone. It only ever picks a URL on the origin it is given: a card's A2A endpoint on another host is
ignored, as the HTTP binding only ever dials `<origin>/.well-known/ccd-tab/handshake`.
The card readers (`declaredHandshakeBindings`, `statesHandshakeBindings`, which tells a stated list
from that default, `a2aEndpointUrl`, `declaredUrls`, `isUrlDeclared`) are pure and load on their own
as `@opentab/handshake/card` (codec and zod only), so the web app's `/agents` page reads a card's
A2A endpoint and bindings the way a buyer does.

The seller builds the agreement from the hello: the proposed `limit`, `cycleMs` and `maxLanes`
exactly, `seller_wallet` = its registered snapshot wallet, `price_schedule_hash` from its on-chain
policy, its configured `terms_hash`, `grace_ms` from its configuration, a random `nonce`, and
`handshake_hash = H(JCS(hello) ‖ JCS({helloHash, iat}))`. The buyer requires each of these to be
the value it proposed or the one the chain gives (and `terms_hash` to be the hash it was given, when
it passes `expectedTermsHash`). The seller picks `grace_ms`, `nonce` and `expiry`: the buyer refuses
a `grace_ms` above `cycle_ms` or below its floor (`minGraceMs`, by default a tenth of the cycle,
which is the responder's default grace), and an `expiry` that leaves less than `minOpenWindowMs`.

`price_schedule_hash` is compared with the seller's on-chain policy only; no price is checked
against a schedule. What one call may charge is the buyer's own `maxPricePerCall`, which every
request must name together with a per-cycle `cycleBudget`. A request may also pass the seller's
quoted price (`offeredPricePerCall`, for example its 402's `maxPricePerCall`); above either cap the
handshake is refused `price_above_cap` before any read. The outcome's `caps` carries both caps for
the tab's vouchers.

## API

```ts
import {
  HandshakeInitiator, HandshakeResponder, createHandshakeHandler, handshakeRoutes, registryAdapters,
} from '@opentab/handshake';

// Default adapters over gRPC (read-only).
const { chain, cards, badges, credentials } = registryAdapters({ client: createTestnetGrpcClient(), bureau });

// Seller
const responder = new HandshakeResponder({
  chain, signer /* keyd SellerSigner */, genesis, bureau, sellerToken: 202n,
  publicUrls: ['https://api.example/.well-known/ccd-tab/handshake'], termsHash,
  localPolicy: { minTabLimit: 1_000_000n, maxNewTabsPerOwnerPerDay: 3 }, // tab-gate's defaults
  perBadgeLimit: { capacity: 5, refillPerSecond: 0.1 }, badges, credentials, cards, // P1, optional
});
const handler = createHandshakeHandler(responder, { perSourceLimit: { capacity: 20, refillPerSecond: 2 } });
app.route('/', handshakeRoutes(handler));          // Hono
await handler.fetch(request, remoteAddress);       // any Fetch API server
await handler.handle({ method, contentType, contentLength, body, source }); // node:http, Express

// Buyer
const initiator = new HandshakeInitiator({ chain, signer /* keyd BuyerSigner */, genesis, bureau, buyerToken: 101n, lineId: 7n, cards, badges });
const { openTab, handshakeHash, agreement, caps } = await initiator.open({
  url: 'https://api.example/.well-known/ccd-tab/handshake', sellerBadge, limit: 10_000_000n, cycleMs: 3_600_000n, maxLanes: 4,
  maxPricePerCall: 10_000n, cycleBudget: 2_000_000n, // the buyer's own caps, required
  offeredPricePerCall, expectedPayTo, expectedTermsHash, // optional
});
encodeOpenTabParams(openTab); // the openTab parameter
```

`url` may also be a promise: the initiator awaits it alongside its preflight reads, so a buyer
that picks the binding from the seller's card (`chooseHandshakeTarget`) starts its chain reads
without waiting for that card. A promise that rejects, or a URL that is not canonical, is
`invalid_url`.

### P1 checks: what each one verifies and costs

| Port | Side | Verifies | Reads, cold | Cache (`registryAdapters`) |
|---|---|---|---|---|
| `badges.verifyBadge(token)` | seller: the buyer; buyer: the seller | `recomputeBadge` of `@opentab/registry`: Active agent, card at `agent_uri` fetched (SSRF-safe), SHA-256 = `metadata_hash`, the badge extension block (token address, owner, contracts, verify URL). A card that could not be fetched throws rather than counting as an invalid badge | `agentOf`, one HTTPS card fetch | per token, `cache.ttlMs` (5 min); failures not cached |
| `cards.verifiedCard(token)` | seller: its own card; buyer: the seller's | the card at `agent_uri` hashes to `metadata_hash`; `isUrlDeclared` then checks `aud.url` / the dialled URL against it. Its A2A signature, when it carries one (spec §2.12), through `@opentab/registry`'s `verifyCardSignature`: an OpenTab signature (`urn:ccd-tab:cis8` kid) must be by a key CIS-8 binds, Active, to the agent's owner; signatures by keys outside CIS-8 are not checked and never refused. A card that could not be fetched, or whose signer's binding could not be read, throws | `agentOf`, one HTTPS card fetch; for a signed card, `ownerOfKey` until a signer's binding stands (at most 4 keys) | per token, 5 min, with the signature verdict; failures not cached; the seller also memoizes its own for `selfCacheTtlMs` |
| `credentials.credentialExpiries(owner)` | seller | every credential of the line owner stays valid through the line's `valid_until` | `getAccountInfo` | per account, 5 min |
| `perBadgeLimit` | seller | token bucket per buyer badge, taken as soon as the line authenticates the badge, and given back when the hello's nonce is not fresh (a replay); a hello over budget starts no badge or credential read | none | |
| `perSourceLimit` | seller (`createHandshakeHandler`) | token bucket per client source (an IPv6 client by its /64), before the body is read | none | |

The seller takes the hello's nonce only once `lineOf` shows that the line pins the presented
session key and names the presented badge, and only within that badge's budget, so hellos signed by
throwaway keys cannot fill its nonce store. A replayed hello gives its badge's token back, so
replays of a captured hello cannot use up the badge's budget. It starts the badge and credential checks only for a
hello that took a fresh nonce, so a hello from a key no line pins, or a replay, never makes it fetch
a card. A badge check that throws (its card could not be fetched) is not an invalid badge: the
seller answers `503 chain_unavailable`, or admits the buyer when its policy admits invalid badges,
and the buyer reports `card_unavailable` when the seller's card host is down (`chain_unavailable`
when only the badge check failed). They run alongside the other chain reads, so a cold P1
handshake costs about one card fetch more than a P0 one; a warm one costs nothing more. The bench
below measures both.

Every failure is a `HandshakeError` with a `code` (`seller_rejected` carries the seller's answer in
`remote`). `lineSpendDecision`, `checkTerms`, `isSameOwner`, `keyBoundTo` and `isUrlDeclared` are
exported for tab-gate and the client.

The signers are the keyd interfaces (`src/signer.ts` re-exports them from `@opentab/keyd`);
the handshake uses `keyId`, `publicKey`, `signHello` / `signAccept` and `signAgreement` only.

## Configuration

| Option | Side | Default | Meaning |
|---|---|---|---|
| `publicUrls` | seller | required | exact URLs the seller answers at (its HTTP handshake URL, and its A2A endpoint when it serves the A2A binding); `aud.url` must be one |
| `termsHash` | seller | required | `H(seller terms document)` |
| `graceMs(cycleMs)` | seller | `cycleMs / 10` | clamped to `0..cycleMs` |
| `agreementTtlMs` | seller | 10 min | agreement `expiry` |
| `maxClockSkewSec` | both | 10 | tolerance on `iat` / `exp` |
| `maxLanes` | both | 16 | the bureau's `max_lanes` |
| `localPolicy` | seller | none | limits stricter than the on-chain `SellerPolicy`: `minBuyerTier`, `minBuyerK`, `minTabLimit`, `maxTabLimit`, `minCycleMs`, `maxCycleMs`, `maxLanes`, and `maxNewTabsPerOwnerPerDay` (below) |
| `localPolicy.minTabLimit` | seller | none (1 microCCD) | the smallest tab limit, else `422 limit_out_of_range`. Every new tab takes one of the seller's on-chain `max_new_tabs_per_day`, whatever its limit |
| `localPolicy.maxNewTabsPerOwnerPerDay` | seller | none | new tabs per line owner (an account and its aliases) per UTC day, and per identity for a T1/T2 line (its subject key), else `429 daily_budget_exhausted` with `Retry-After` to 00:00 UTC. Counted as agreements are signed (an agreement whose tab is never opened still counts) in `ownerBudgetStore`: in memory by default, so a restart forgets the day's counts unless a persistent store is given (tab-gate keeps them in its SQLite file), and several instances of one seller need one store |
| `replay` | seller | in memory, 100 000 | nonce store; share one across instances. Only hellos of keys a line pins take an entry |
| `selfCacheTtlMs` | seller | 30 s | cache of the seller's own `sellerOf`/`agentOf`/`ownerOfKey` |
| `perBadgeLimit`, `perSourceLimit` | seller | off | P1 token buckets; the per-source one counts an IPv6 client by its /64 and an IPv4-mapped address as its IPv4 address (`sourceKey`) |
| `badges`, `credentials`, `cards` | seller | off | P1 badge recomputation, owner credential expiry, `aud.url` in own card; with `cards`, `503 card_signature_invalid` while its own pinned card carries an OpenTab signature that does not stand |
| `explainUrl(lineId)` | seller | none | link sent with `owner_defaulted` |
| `cards` | buyer | off | P1: the seller's card at `agent_uri` hashes to its `metadata_hash` and declares the dialled URL; a card that carries an OpenTab signature that does not stand is refused (`seller_card_signature_invalid`). A signature is never required |
| `badges` | buyer | off | P1: the seller's badge recomputes valid, else `seller_badge_invalid` |
| `checkSellerKeyBinding` | buyer | true | read `ownerOfKey` for the seller key |
| `helloTtlSec` | buyer | 30 | `exp - iat`, at most 60 |
| `minOpenWindowMs` | buyer | 60 s | the agreement must leave this long to land `openTab` |
| `minGraceMs(cycleMs)` | buyer | `cycleMs / 10` | the least `grace_ms` accepted, clamped to `0..cycleMs`, else `agreement_mismatch` |
| `maxPricePerCall`, `cycleBudget` (request) | buyer | required | the buyer's own caps, at least 1 microCCD each; returned as `caps` |
| `offeredPricePerCall` (request) | buyer | none | the seller's quoted price; above either cap, `price_above_cap` |
| `transport` | buyer | `fetchTransport()` | https only, no redirects, 10 s, 16 KiB; `a2aTransport()` for the A2A binding, with the same guards |

## Run

```
pnpm --dir packages/handshake exec vitest run
pnpm --dir packages/handshake typecheck
pnpm --dir packages/handshake bench                      # fake reads, warm/cold p50/p95
READ_LATENCY_MS=25 pnpm --dir packages/handshake bench   # with simulated read latency
LIVE=1 BUREAU='<i,0>' LINE_ID=… SELLER_TOKEN=… pnpm --dir packages/handshake bench   # live read set, P1 reads too
```

The bench reports in-process numbers with fake reads. They measure this package's own work and
the round structure of its reads (two sequential read rounds per side), not network latency. Its
live mode times the responder's read set and each P1 read against testnet, read-only, paced by
`PAUSE_MS` (1 s) under the public node's rate limit. From a laptop on 26 Nov 2026 (line 3, Meter
1494, 12 samples, p50 / p95 ms): read set 337 / 456; badge cold 812 / 954, warm 0.1 / 17; credentials
cold 165 / 242; own card cold 794 / 891; the three P1 reads in parallel, cold, 815 / 1,013. Whole
handshakes through tab-gate, with and without the P1 checks: `services/tab-gate/scripts/bench-handshake.ts`.

## Mocked and live

- Tests use an in-memory chain, seed-backed signers and the in-process transport. Nothing in the
  test suite touches the network.
- `adapters/registry.ts` is the live implementation: gRPC `InvokeInstance` for CIS-8004, CIS-8 and
  `tab_bureau` views parsed by `@opentab/codec`, the module-ref check of `@opentab/registry`, card
  fetches through its SSRF-safe fetch, its local badge recomputation and `getAccountInfo`. It is
  unit-tested against a fake gRPC client.
- `fetchTransport` refuses http, redirects and private or loopback IP literals, but does not pin
  DNS answers. Use a pinning transport when dialling untrusted names from a privileged network.

## Proven on testnet

Meter's and Notary's hosted gates answer handshakes with this package's responder, and Scout's
buyer client opens tabs with its initiator, against `tab_bureau` <13064,0>. Each tab below opened
with an agreement both session keys signed in a handshake, and `openTab` accepted both signatures.
The hosted record of 28 Nov 2026
([`e2e/runs/2026-11-28-hosted-211449Z.md`](../../e2e/runs/2026-11-28-hosted-211449Z.md)), which
`opentab verify demo --bundle` re-checks, holds:

- Scout's tab 33 with Meter (20 CCD, 30 min cycle, 3 min grace), opened by
  [`8731bba0…`](https://ccdexplorer.io/testnet/transaction/8731bba0fa9320581a13bafe88cca072ff366d24b949e017cd1b77092c1719c6)
  on 25 Nov, and Scout's tab 48 with Notary, opened by
  [`88821b9a…`](https://ccdexplorer.io/testnet/transaction/88821b9aa7e20d3552a792c62f1a7ae50bd8b810896f89ce0d6ae3f79771d5c4)
  on 28 Nov;
- a refusal: Notary's gate answered Lapse-3 STAGED's hello `403 owner_defaulted` 4.6 s after the
  block of the default report
  [`fc24fa47…`](https://ccdexplorer.io/testnet/transaction/fc24fa47f7da2df9b8f2531f1afc71a1137f640928e117bb728ac31f2e936777)
  (28 Nov); the record quotes the signed hello and the answer.

Over the A2A binding: Scout's tab 35 with Notary, opened by
[`fbc9ff55…`](https://ccdexplorer.io/testnet/transaction/fbc9ff55450a846df904263fad9ad7ae2a23c0d2a9b7d37cb6bf68e6bc307e37)
on 26 Nov ([`e2e/runs/2026-11-26-hosted-192824Z.md`](../../e2e/runs/2026-11-26-hosted-192824Z.md)),
and tab 45 of the CI golden path of 28 Nov
([`e2e/runs/2026-11-28-golden-path-115933Z.md`](../../e2e/runs/2026-11-28-golden-path-115933Z.md)),
whose tabs 43 and 44 were agreed over HTTP. Its CI gates ran on the CI machine against testnet,
with the responder's badge and credential checks on.

Not yet shown on testnet: the local policy on new tabs (`minTabLimit`,
`maxNewTabsPerOwnerPerDay`), the buyer's price caps and grace floor, the nonce taken after the line
read and the IPv6 /64 source key. The tests in `test/` cover them.
