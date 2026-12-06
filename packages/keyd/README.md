# @opentab/keyd

keyd is the only process that holds OpenTab's session and attestor keys:

- the buyer session key Ks: ed25519, or an EVM secp256k1 key (spec §1.2, §2.0);
- the seller session key Ks_seller;
- the Bureau attestor key;
- a separate CI attestor key, which is flagged and used only for CI lines.

It signs typed ccd-tab/v1 messages only, after role and message checks. For vouchers and closes it also applies a durable lane policy. Every decision goes to a hash-chained audit log. There is no method that signs caller-supplied bytes. The one signature that is not a ccd-tab/v1 message, the opt-in AAuth request signature, is over a base keyd builds itself (see AAuth request signatures).

Account keys (sponsors, agent wallets, anchor accounts, deployer, admin) never enter keyd. On the hosted services they are Browser Wallet key-file exports: each arrives as a base64 Railway variable (`SECRET_FILE__…`), `infra/entrypoint.mjs` writes it to a 0600 file on a tmpfs, and the service signs with this package's `KeyFileAccountSigner` (`docs/decisions.md`, S5, 25 Nov 2026). This package also ships `CcdSignerAccountSigner`, an adapter for `@ccd-agent-kit/ccd-signer`; it is tested against fakes only and no hosted service uses it. KMS- or HSM-backed signing of account keys is planned before mainnet (threat model §5.2, §5.9).

## API

```ts
import {
  createLocalSigners, LocalKeyring,          // in-process signers (tests, CI)
  KeydClient, KeydServer, startDaemon,       // the daemon and its client
  KeyFileAccountSigner, CcdSignerAccountSigner, agentWalletProof,
  newDrpRequest, encodeDrpRequestV1, encodeDrpAuthHeader,   // DRP-1 claimant requests
  BureauTabDirectory, ReadRetry,              // tab terms from the chain, with retries
  type BuyerSigner, type SellerSigner, type AttestorSigner, type AccountTxSigner, type VoucherPolicy,
} from '@opentab/keyd';
```

- **`src/signer.ts`** holds the interfaces shared by every package: `KeyIdentity`, `VoucherPolicy`, `BuyerSigner`, `SellerSigner`, `AttestorSigner`, and `AccountTxSigner`. `AccountTxSigner` signs web-sdk 12 `Transaction.Signable` objects and returns `AccountTransactionSignature`. Each signature is detached and is attached with `Transaction.addSignature` or `addSponsorSignature`.
- **`createLocalSigners({ bureau, now?, stateDir?, ciOwners?, buyerKeyType?, buyerNamespace?, ... })`** returns `{ buyer, seller, attestor, ciAttestor, tabs, keyring }` with the full keyd core in-process. Register each tab before signing vouchers on it: `tabs.set({ tabId, maxLanes, openedAt, cycleMs, sellerKeys })`. `buyer.resyncLane(receipt, sig, answered?)` resyncs a lane from a corrective 402 or the seller's lane snapshot; `answered` is the buyer-signed voucher the receipt answers (`{ voucher, signature }`, as the seller sends it with each snapshot lane), which a lane needs after a restore. With `buyerKeyType: 'secp256k1'` the buyer key is an EVM key (`buyerSeed` is then its secret, `buyerNamespace` its `eip155:<chain id>`, default `eip155:84532`).
- **`new KeydClient({ socketPath, maxInflight?, timeoutMs?, recycleAfterMs? })`** gives `.buyer(name)`, `.seller(name)` (with `signDrpRequest` and `signLimit`) and `.attestor(name)` signers over the socket (each with `signCard`), plus `.status()`. The client checks every returned signature against the key's public key, in the key's scheme, and fails closed if it does not verify (for `signCard`, also unless the protected header is keyd's fixed one naming this key). It keeps at most `maxInflight` (default 8, the daemon's per-connection limit) requests on its connection and queues the rest, so 16 lanes signing at once never trip `too_many_requests`. A request that times out client-side (`timeoutMs`, default 60 s, `DEFAULT_KEYD_TIMEOUT_MS`) keeps its slot until the daemon answers it, because the daemon still counts it; if every slot stays held that way for `recycleAfterMs` (default 4 × `timeoutMs`), the client gives the connection up and opens a new one. The daemon goes on with a request the client gave up on, so a voucher may still be signed after a client timeout: the first voucher on a tab keyd has not read waits for the tab's terms (below), up to about 45 s on a slow node, and at most about 55 s when a refusal over the on-chain bound is read again. The default stays above that; do not pass a shorter `timeoutMs` to a buyer's client (the testnet runner gives it 90 s).
- **`KeyFileAccountSigner.fromFile(path)`** loads an exported Browser Wallet key file (owner-only; the path is given at runtime and must be outside the repo). It signs as sender, or as sponsor for a Protocol 10 sponsored `AccountTransactionV1`.
- **`new CcdSignerAccountSigner({ address })`** runs `ccd-signer-mcp` as a long-lived stdio child process and calls its `sign_transaction` tool with `role: sender | sponsor`.
- **`agentWalletProof(wallet, { tokenId, owner, walletSetNonce, deadline })`** makes the offline raw ed25519 proof over the 162-byte CIS-8004 `setAgentWallet` message. It also returns the full parameter.

## Key files and key types

One owner-only JSON file per key in `KEYD_KEY_DIR`, named `<name>.key.json`. Two formats are read; a v1 file loads exactly as before.

| Format | Key | Fields |
|---|---|---|
| `opentab-keyd-key/v1` | ed25519, any role | `{ format, name, role, seed, publicKey, createdAt }` (hex, 32 bytes each) |
| `opentab-keyd-key/v2` | secp256k1, an EVM buyer session key | `{ format, name, role: "buyer", keyType: "secp256k1", namespace: "eip155:<chain id>", secret (hex, 32 bytes), publicKey (hex, 33 bytes compressed), address (EIP-55), createdAt }` |

Both are parsed strictly; unknown fields are refused. The file and its directory must have no group or world access, symlinks are refused, and the file name must match `name`. The public key must match the seed or secret, and a v2 `address` must be exactly the EIP-55 address of the public key (`key_file_invalid` otherwise). A v2 secret must be in 1..n-1, and its namespace is `eip155:` and a chain id of 1 to 32 digits with no leading zero. A v2 file whose role is not `buyer` is refused with `role_forbidden`.

The key id follows the key type:

- ed25519: `ccdtab:session-v1` (buyer and seller keys) or `ccdtab:attestor-v1` (attestor keys), key type `ed25519`, 32 bytes;
- secp256k1: the file's `eip155:<chain id>` namespace (default `eip155:84532`, Base Sepolia), key type `secp256k1-compressed`, 33 bytes.

A secp256k1 key signs the exact ccd-tab/v1 bytes with EIP-191 `personal_sign`: ECDSA over `keccak256("\x19Ethereum Signed Message:\n" ‖ len ‖ m)`, deterministic, low S, as the 64-byte `r‖s` in the same slot an ed25519 signature fills (`Secp256k1Secret.sign`). Its CIS-8 binding proof (`ethereum-personal-sign`) is the same signature over the CIS-8 canonical bytes followed by `v` = 27 or 28, 65 bytes (`Secp256k1Secret.signCis8Proof`). Both secret classes keep the secret in a private field; `JSON.stringify` and `util.inspect` show only the public key. `test/evmKeys.test.ts` checks the signatures against the `evm` entries of `spec/vectors/{VoucherV1,TabAgreementV1,CloseVoucherV1}.json` and the proof against `packages/codec/test/fixtures/cis8-evm-canonical.json`.

`keyInfo` (and `identity` over the socket) adds `keyType: "secp256k1"` and `address` for an EVM key; an ed25519 key's description is unchanged.

## Voucher policy (buyer key)

The policy state is kept per (buyer key, bureau, tab, lane). For an EVM key the state key holds the hex of its 33-byte public key; the rules are the same. Signing voucher n tells keyd receipt n-1 exactly: the voucher carries `acked_cumulative` and `prev_receipt_hash`. It also bounds receipt n, which can charge at most `max_price`.

| Rule | Refusal |
|---|---|
| `lane < tab.max_lanes` and `lane < 16` | `lane_out_of_range` |
| `seq` is exactly the last seq + 1 (1 on a fresh lane), or 1 again while the lane's seq-1 voucher has no receipt (a different voucher, never the same one twice) | `seq_not_next` |
| `acked_cumulative` equals the known receipt total, or lies within `[acked, acked + max_price]` of the pending voucher (the largest `max_price` of the vouchers signed at that position); 0 for any seq-1 voucher | `acked_mismatch` |
| `prev_receipt_hash` chains (zero for seq 1) | `prev_receipt_mismatch` |
| Σ over lanes of the worst-case exposure (`acked + max_price` for a pending voucher, counting replaced vouchers at that position) ≤ `tabLimit`, clamped to the on-chain bound | `over_tab_limit` |
| Σ `max_price` in this cycle ≤ `cycleBudget` (optional), clamped to the on-chain bound | `over_cycle_budget` |
| `issued_at` at most 120 s behind keyd's clock and at most 15 s ahead (`MAX_VOUCHER_AHEAD_MS`; `KEYD_MAX_SKEW_MS` when that is smaller), ≥ the tab's `opened_at`, later than the lane's last voucher (replaced ones included), and not in an earlier cycle than it | `clock_skew` |
| the voucher's cycle is after any cycle a signed close named | `cycle_closed` |
| the lane is synced (see restore) | `lane_unsynced` |
| `max_price` ≤ `KEYD_MAX_PRICE` (operator cap) | `over_price_cap` |

**Lane liveness.** A seq-1 voucher refused before the lane's first receipt (a `503 chain_unavailable`, a `403`, a proxy error) has no receipt to rewind to, so keyd lets the buyer sign a different seq-1 voucher (acked 0) in its place. keyd remembers the vouchers it replaced at a lane's open position (also the vouchers `resyncLane` rewinds), up to 16 per position (`MAX_SUPERSEDED`). A buyer that keeps calling through refusals (a seller outage, a `past_due` window) can pass that; keyd then forgets the replaced voucher with the smallest `max_price`, never the newest, and keeps signing. The lane's exposure counts only the largest `max_price` at a position, so it stays exact. A receipt for a forgotten voucher is refused by `resyncLane` unless it charges nothing, but its charge is within the bound the lane still counts, so the next voucher can acknowledge it. `resyncLane` accepts a seller receipt for any remembered voucher within that voucher's own `max_price`, plus a zero-charge receipt for any voucher at the open position (the seller closing a stale call; it adds no debt). This cannot charge twice: the seller serves one voucher per lane position (`seq` = last receipted + 1) and charges each commitmentId once, so only one voucher per position is ever receipted. It cannot inflate default evidence either: `reportDefault` proves `acked_cumulative`, which is 0 for every seq-1 voucher and the same known total for every voucher re-signed at a later position.

**Voucher time.** A voucher may be dated at most 15 s ahead of keyd's clock (and 120 s behind it). The contract stops credit 60 s after a close is requested; a voucher dated further ahead could fall in a cycle the buyer can leave unreported. On a lane, `issued_at` strictly increases: the contract takes a voucher dated exactly at a cycle's end as evidence for that cycle, while keyd (and every cycle clock) puts it in the next one. With a strict increase, at most one voucher on a lane is dated at that instant, and it acknowledges the lane's last receipt of the cycle, which the close of that cycle states. The buyer client dates a voucher 1 ms after the lane's last one when its clock has not moved on.

**Cycles and closes.** A call belongs to the cycle of its voucher's `issued_at`, the instant `reportDefault` judges evidence by. Per lane, keyd keeps the cycle of its last voucher and the last receipt of the lane's previous cycle segment (learned exactly from the first voucher of the new cycle, which carries its cumulative and hash). A close names the current or the previous cycle, no earlier than the last close; its lanes are strictly increasing; and each stated lane is the lane's last receipt of the named cycle:

- when every voucher of the lane is from that cycle or before: the head, i.e. the pending seq with a cumulative inside that voucher's bound, or the seq before it, or the known receipt exactly;
- when the lane went on into a later cycle: exactly the receipt that ended the named cycle;
- a lane whose vouchers are all from later cycles is not stated.

A close also never states a total above the tab's on-chain bound (`settled_total + limit`, `over_tab_limit`): `settleTab` pays the total less `settled_total` and has no cap of its own, while every honest call passed `check_spend` against that bound. A refusal over a cached bound is decided again on a fresh read.

Every lane whose last receipt of the named cycle differs from what the last close stated must be stated, and `total` must equal the sum over all lanes of the stated (or last closed) cumulatives.

*Decision (cycle-close liveness).* A close of the current cycle refuses vouchers until the next cycle, so a buyer that calls continuously must not close the current cycle. It closes the previous cycle inside the next cycle's grace period, stating each lane's last receipt of that cycle. `settleTab` accepts that close: it names the previous cycle, and each lane is at least its recorded state. The seller acks it, because it matches the seller's receipts of that cycle by voucher time. The settlement is OnTime, because it lands within `grace_ms` of the cycle start. It also covers every voucher of the cycle, so no default can be proven for that cycle. Vouchers of the current cycle are never refused.

**The on-chain bound.** `tabLimit` caps the lifetime cumulative; the client passes `settled_total + limit`. keyd does not trust the caller for it: when the `TabDirectory` reads the chain it returns `onChainLimit = settled_total + limit` from `tabOf`, and keyd clamps the caller's `tabLimit` and `cycleBudget` to it (a caller can tighten the bound, never widen it). A refusal over a cached bound is decided again on a fresh `tabOf` read, because settlements raise `settled_total`. That second read happens only when the first one answered within 10 s (`FRESH_REREAD_WITHIN_MS`, a cache hit or a quick node read); a slower first read was itself a node read, so its bound is current, and one voucher never waits for two slow lookups. The daemon (`serve`) uses `BureauTabDirectory` and requires the bound: if the tab cannot be read, or its terms carry no bound, it refuses with `unavailable` (fail closed). In-process signers with a `StaticTabDirectory` and no bound keep the caller's values (tests).

The tab's `max_lanes`, `opened_at`, `cycle_ms`, seller keys and on-chain bound come from a `TabDirectory`. In production that is `BureauTabDirectory`, which reads tab_bureau `tabOf`/`sellerOf` over gRPC.

**Reading tab terms on a slow node.** The first voucher on a tab makes keyd read its terms: `tabOf`, then `sellerOf`, and once per process a genesis check, which runs beside the first `tabOf` (each call has the gRPC client's 15 s deadline). `BureauTabDirectory`:

- keeps one read per tab in flight: lookups of a tab while it runs (16 lanes opening the tab at once) share it, and a failed read fails all of them;
- retries each call on transient errors only (`ReadRetry`, `src/chain/retry.ts`): gRPC `UNAVAILABLE`, `DEADLINE_EXCEEDED` and `RESOURCE_EXHAUSTED`, and HTTP 429 (which grpc-js reports as `UNAVAILABLE` "Received HTTP status code 429"). At most 4 attempts per call, waits of 250 ms doubling to at most 4 s, each drawn between half and all of its step (jitter), and no wait that would end more than 30 s after the lookup began. After a 429 or `RESOURCE_EXHAUSTED`, every read of that directory waits out the same pause. A rejected view, malformed bytes, a wrong network or any other status is never retried;
- stays fail closed: a read that still fails is refused with `unavailable` (nothing signed), a missing tab with `tab_unknown`; nothing of a failed read is cached, and terms are returned only once the genesis check passed;
- answers a `fresh` lookup (a receipt that failed against cached seller keys, a refusal over a cached bound) never from the cache and never with a read started for a plain lookup. It starts a read of its own, or joins a fresh read of the same tab that is already in flight; that read may have begun before this lookup asked, though always after the earlier fresh lookup that started it skipped the cache. A read that began earlier never replaces the cached terms of a later one.

A lookup on a node that never answers can take about 45 s (the 30 s retry budget plus a last 15 s call) before keyd refuses.

**Status requests.** `signStatusRequest` (buyer keys) signs a `TabStatusRequestV1` (`"CCD-TAB/v1/status" ‖ genesis ‖ bureau ‖ tab_id ‖ issued_at`, 81 bytes, `src/statusRequest.ts`), after checking the network, the bureau and that `issued_at` is within the clock skew. It is the buyer's proof of the line key for a seller's `GET /tab/:id` (`CCD-TAB-AUTH` header); it carries no policy state. Spec §2.10 defines it, and §4 the header and its 60 s window.

**DRP-1 requests.** `signDrpRequest` (seller keys only) signs a `DrpRequestV1` (`"CCD-TAB/v1/drp" ‖ genesis ‖ bureau ‖ seller_token ‖ body_hash ‖ nonce ‖ issued_at`, 126 bytes, `src/drpRequest.ts`), the claimant seller's request for a DRP-1 pack at the Bureau's `POST /v1/drp/packs` (`CCD-TAB-DRP` header, `services/drp`). services/drp defines the message; keyd's encoder is tested byte for byte against it, and its signatures against services/drp's `authorizeDrpRequest`. keyd checks the network and the bureau, that `issued_at` is within 60 s of its clock (the route's window; `KEYD_MAX_SKEW_MS` applies instead only when it is smaller), and that the nonce and `body_hash` are not zero; field sizes are the encoder's. keyd never sees the body: `newDrpRequest({ genesis, bureau, sellerToken, body, issuedAt })` builds the request with `body_hash = H(body)` and a random nonce, and the route checks the hash against the body it receives, the signature against `sellerOf(seller_token)`'s pinned key, and the nonce once. A signature naming another seller's token is useless, because it does not verify against that seller's key. Like the status request, it carries no policy state. Spec §2.11 defines it; its golden vector, `spec/vectors/offchain/DrpRequestV1.json` (TS-generated by services/drp), is checked here too: keyd's encoder rebuilds every case, and its seller signer reproduces the first case's signature (`test/drpVector.test.ts`).

**Attestations.** `signAttestation` (attestor keys) signs a `ConsentAttestationV1` after checking the network and the bureau, the tier and subject key (zero for T0, non-zero for T1 and T2), a non-zero `statements_hash`, and, for the production attestor, non-zero `vra_tx` and `vaa_tx` (the verification request and audit anchors; a CI line has no ID proof, so the CI attestor may leave them zero). `valid_until` must be in the future and at most `KEYD_MAX_ATTESTATION_TTL_MS` (default and largest value 7 days, the verifier's own cap) plus the clock skew away, so whatever a brief compromise of the verifier could have signed stops being usable within that time. The CI attestor signs only for `KEYD_CI_OWNERS`, and the production attestor never signs for them.

**Limit raises.** `signLimit` (seller keys only) signs a `LimitV1` (`"CCD-TAB/v1/limit" ‖ genesis ‖ bureau ‖ tab_id ‖ new_limit ‖ nonce ‖ expiry`, 96 bytes, spec §2.9), the seller's grant that `raiseLimit` verifies against the seller's current pinned key. keyd checks the network and the bureau, that `new_limit` is positive and within `KEYD_MAX_TAB_LIMIT` (`over_limit_cap`), and that `expiry` is in the future (`expired`) but at most 15 minutes away (`MAX_LIMIT_TTL_MS`): the contract records each grant's hash once, but an unsent grant stays usable by whoever holds it until it expires, so keyd signs only grants about to be sent. It then reads the tab from its tab directory (`tab_unknown` when it does not exist) and signs only when this key is one of the tab's seller keys; a miss is read again fresh before keyd refuses with `not_tab_seller`. The cap ladder, the line's headroom, the seller policy's `max_tab_limit` and `per_seller_max` over the seller's open tabs are the contract's checks; `@opentab/seller`'s `planLimitRaise` computes the same ceiling before anything is signed. The golden vector `spec/vectors/LimitV1.json` is reproduced byte for byte and signature for signature (`test/limit.test.ts`). It carries no policy state.

**Agent card signatures.** `signCard` (buyer, seller and attestor keys) signs an agent's A2A card (spec §2.12, `spec/cis8-namespace-ccdtab.md` §9). keyd takes the card, never bytes: it canonicalizes the card itself (`@opentab/codec`'s `a2aCardPayload`: the A2A v1.0 AgentCard as its SDKs read it, without `signatures`, as RFC 8785 JSON) and signs the JWS signing input `BASE64URL(header) ‖ "." ‖ BASE64URL(payload)` under the protected header it fixes, `{"alg":"EdDSA","kid":"urn:ccd-tab:cis8:<chain>:<cis8 index>.<subindex>:<hex ExternalKeyId>","typ":"JOSE"}`, whose `kid` names this key's own CIS-8 key id (`KeydCoreOptions.cis8`, default testnet `<12801,0>`). The result is the `AgentCardSignature` `{ protected, signature }` (base64url) to append to the card's `signatures`. The input starts with the header's base64url (`eyJ`), so it can never equal a domain-tagged message or the CIS-8 canonical message. keyd signs only a complete A2A card (every REQUIRED member present and non-empty; `invalid_message` otherwise, also for a card over 60 KiB) that declares the ccd-tab/v1 extension once, for this network (`wrong_network`) and bureau (`wrong_bureau`), with the agent role this key serves: a buyer key a `buyer`'s card, a seller key a `seller`'s, the attestor key the `operator`'s (`role_forbidden`; the CI attestor signs no card). The golden vector `spec/vectors/offchain/AgentCardSignatureV1.json` is generated by `test/cardVector.ts` (`UPDATE_CARD_VECTOR=1`) and reproduced by `test/cardVector.test.ts`. It carries no policy state. Only the offline card scripts (`scripts/testnet/render-cards.ts`, `register-agents.ts`) sign cards, through an in-process core; the daemon refuses `signCard` with `method_disabled` (audited) unless `KEYD_SIGN_CARDS=1`, because every agent that reaches its socket could otherwise have it sign cards with changed A2A content, which verify wherever a card is read without its pin (`KeydCoreOptions.cardSigning`, default true in process).

## AAuth request signatures (buyer key, opt-in)

A buyer agent may present an AAuth agent token (AAuth Protocol draft -11) for its session key, issued by an AAuth agent provider that reads the key's CIS-8 binding and the badge that links it (`@opentab/aauth`). Each request it sends is then an RFC 9421 HTTP message signature by the session key: once to enrol at the provider, with the key inline (`Signature-Key: sig=hwk`), then on each request to a seller, with the token (`sig=jwt`). `signAAuthRequest` signs those, and only those (`src/aauth.ts`).

- **Off by default.** keyd refuses it (`method_disabled`, audited) unless `KEYD_AAUTH_AUTHORITIES` lists the hosts it may sign for: the provider's and the sellers' (`aauth-testnet.agentcards.site,meter.useopentab.com,notary.useopentab.com`), `host[:port]` or an https origin, compared exactly. A request for any other host is refused the same way.
- **No caller bytes.** The caller sends the request's parts (`{ method, authority, path, query, contentType, contentDigest, token, created }`: the body's SHA-256, not the body) and keyd builds the signature base itself (`@opentab/codec`'s `aauthSignatureBase`). Each part must be one line of visible ASCII (`invalid_message` otherwise), so no part can add a line to the base. Inline, the key is always keyd's own.
- **Never confusable.** The base always starts with `"@method": ` (bytes `0x22 0x40`). No ccd-tab/v1 message (`CCD-TAB/v1/…`), CIS-8 canonical message (`CIS-8/v1/…`) or card signing input (`eyJ…`) starts that way, and an EVM key signs no AAuth request. An AAuth signature never verifies as a voucher, receipt, hello, close, report, card or binding proof, and none of those as an AAuth signature.
- **Policy.** `created` must be within `KEYD_MAX_SKEW_MS` of keyd's clock (`clock_skew`). A presented token must be an `aa-agent+jwt` whose `cnf.jwk` is this key (`invalid_message`), so keyd never signs for another agent's token; the token's issuer signature is the seller's to check (keyd has no network). It changes no lane state and takes no tab: a refusal or signature is one audit entry, like any other.
- **Cost.** With AAuth on, a paid call takes two signatures (the voucher and the request), so the audit log grows by two entries a call.

## Spend alerts

keyd can tell the line's owner when the agent's spending nears its caps, so a person hears of a runaway agent before keyd's refusals stop it (`src/alerts.ts`). It is off unless `KEYD_ALERT_URL` is set.

- **What is measured.** After each voucher keyd signs: the tab's worst-case exposure that is not settled yet (Σ over lanes of the exposure `over_tab_limit` counts, less the tab's `settled_total`) against what is left of its limit (`tabLimit`, clamped to the on-chain bound, less `settled_total`); and, when the buyer sets a `cycleBudget`, the cycle's Σ `max_price` against it. `settled_total` comes from the tab directory's cached `tabOf` read (up to 5 minutes old), so before a tab-limit alert goes out keyd reads the tab once more from the node and drops the alert when a settlement brought the share back under the threshold.
- **When.** A voucher crosses a threshold when the share was below it before the voucher and is at or above it after. Each (tab, cycle, kind, threshold) alerts at most once: a voucher that crosses several thresholds sends one alert, for the highest, and the share dipping under a threshold and crossing it again in the same cycle sends nothing. The cycle budget starts again each cycle, so its thresholds alert again; the open exposure falls back only when the tab settles. What was sent is kept in `alerts.json` in `KEYD_STATE_DIR` (mode 0600, the last 4,096 keys), so a restart does not send it again. A refused voucher never alerts.
- **Format.** To an ntfy server (`ntfy.sh`, or a host whose name starts with `ntfy.`): the text as the body, with ntfy's `Title` (for example `OpenTab: agent at 80% of its tab limit`), `Priority` (`default`, `high` at 80 % and more, `max` at 100 %), `Tags` and, when the tab directory knows the tab's line, an `Actions` button "Freeze this agent" that opens `<web app>/close/<line id>`, the page where the owner closes the line in Browser Wallet. To any other https URL: a JSON body `{ source: "opentab-keyd", kind: "tab-limit" | "cycle-budget", threshold, percent, tabId, lineId, cycle, key, usedMicroCcd, capMicroCcd, title, message, closeUrl }`.
- **Never in the way.** The alert is computed after the signature is released, and the POST is only queued: at most 8 in flight, 5 s each, no redirects. A slow, failing or unreachable endpoint never holds up, slows or fails a signature; a failed POST is logged and not retried. The URL is a capability (an ntfy topic, a webhook token): keyd logs only its host (`keyd alert sent to ntfy.sh: tab 12 at 80% of its tab limit`), and on Railway the entrypoint keeps `KEYD_ALERT_*` from the service.
- **Limits.** The alerts come from the buyer's own keyd and go where its operator points them; OpenTab stores no contact data and runs no alert service. An ntfy topic is readable by anyone who knows its name: pick an unguessable one, or a server with access control. Closing the line needs the owner's wallet; the link only opens the page.

## Durability and restore

- The new lane head is committed before a signature is released. The commit writes `generation.json` first (counter + 1), then `state.json`. Each write goes to a temp file, is fsynced, renamed into place, and the directory is fsynced.
- Commits are grouped. Rules are applied to the planned state one request at a time, in arrival order; requests planned while a commit is being written share the next commit (the counter still moves by one per commit). No signature is released before the commit that covers it is durable, and a failed commit refuses every request it carried and stops keyd signing. Audit appends share fsyncs the same way. On a development Mac, durable signing measured about 20 ms per voucher one at a time; 400 vouchers signed concurrently on 16 lanes took about 1.8 s in all (about 4.5 ms of throughput each).
- If a commit or an audit append fails, keyd stops signing until it restarts. `serve` then exits 1, after 1 s so that refusals in flight reach their clients, and its supervisor restarts it from disk. On Railway the entrypoint stops the service and exits 1 when keyd exits, so the container restarts. `opentab-keyd status` prints the reason in `failure` and exits 1 while keyd refuses to sign.
- After a crash between persist and return, the seq is burnt. The client then calls `resyncLane` with the receipt it already holds, which rewinds the lane by one, and signs a new voucher at that seq.
- keyd treats the state as restored, and makes every recorded lane unsynced, when any of these is true:
  - the marker is missing;
  - the state file is missing;
  - the generations differ;
  - the counters disagree, beyond the one-ahead crash window;
  - neither the state nor the marker exists, unless this is keyd's first start (`serve --init` or `KEYD_INIT=1`): a lost, detached or unmounted volume, or a renamed `KEYD_STATE_DIR`, must not look like a first start;
  - the operator sets a restore flag keyd has not applied before (`serve --restored <when>` or `KEYD_RESTORED=<when>`, the restore's date and time, for example `2026-11-29T10:00Z`).
- On a restored state, lanes with no record on tabs opened before the restore are unsynced too. An unsynced lane signs nothing until `resyncLane` verifies a seller-signed `ReceiptV1` against the tab's seller key (the snapshot key, or the seller's current key while the owner is unchanged) together with the voucher it answers. A receipt alone never moves an unsynced lane forward, because a seller could then set any debt. The voucher must:
  - hash to the receipt's `voucher_hash` and sit at its tab, lane and seq;
  - carry this buyer key's signature (it is keyd's own decision from after the backup);
  - fit where keyd's record of the lane ends: right after the known receipt it continues it exactly (after a pending voucher, within that voucher's bound), further on it acknowledges at least the known total, and it is dated after keyd's last voucher on the lane.

  The receipt must charge at most the voucher's `max_price`, and its cumulative must be exactly the voucher's `acked_cumulative` plus that charge. The lane then takes its high-water mark from that receipt and its cycle from the voucher's `issued_at`. A forged, foreign or older receipt is refused, and so is a receipt sent without its voucher or with one that does not fit. The seller's `GET /tab/:id` and corrective answers send each lane's voucher with its receipt, and `@opentab/client` passes it on.
- Cycle tails after a restore. When the resynced voucher comes right after keyd's record, keyd knows the receipt before it exactly and dates it as before. After a gap it knows that receipt only from the voucher (its cumulative and hash), not its date: a close of an earlier cycle may then state it exactly or leave the lane out. An earlier receipt sent with its voucher (the seller's snapshot as of that cycle's end, which the client reads) dates it, and from then on a close states exactly that receipt. A later receipt sent the same way, dated no earlier and still in an earlier cycle, moves that tail forward, never past the receipt the voucher acknowledged, so a snapshot that left receipts out can be corrected by a later honest one (the close then states more in that cycle, which pays earlier and never more in all). `resyncLane` answers the lane's head: for a receipt that only dated a tail, the last receipt keyd knows exactly on the lane, not the older receipt.
- Restore detection from the files only works if the marker is not restored along with the state. Point `KEYD_MARKER_PATH` at a location your backups exclude.
- The restore flag is one-shot. The state records the value it applied, so a `KEYD_RESTORED` left set does nothing on later starts (`status` warns until it is removed). After restoring a volume whose marker came back with the state (on Railway every keyd's marker is on its volume), set `KEYD_RESTORED` to the date and time of this restore before keyd starts on the restored volume, check that `opentab-keyd status` shows `restored` and the unsynced lanes, then remove it. keyd accepts only an ISO 8601 date and time, at least to the minute (`1` and a bare date are refused), because a backup taken after an earlier restore records that restore's value: restoring it under the same value is not detected by the flag, and `status` then warns that the restore was not applied. `KEYD_INIT=1` is for the very first start only: once a state exists it is ignored and `status` warns until it is removed, because left set it would make a later lost volume look like a first start again.
- Size. `status()` reports `storage` (the state and audit log sizes, against the 16 MiB and 512 MiB keyd reads at startup; a larger file stops the start) and `warnings` from half of either. The daemon drops tabs that are Closed on chain from its state, a minute after it starts and then once a day (`KEYD_PRUNE_INTERVAL_MS`, 0 or at least 60 s): a Closed tab takes no settle and no report, so nothing keyd knows about it can matter again.
- Audit segments. The audit log is never pruned. When keyd starts on a log of 64 MiB or more (`AUDIT_ROTATE_BYTES`), it seals it unchanged under its last seq (`audit.jsonl` becomes `audit.<seq>.jsonl`) and begins a new log whose first entry, `rotated`, continues the chain. The startup check reads only the current log. `opentab-keyd audit-verify` checks the current log, the sealed segments beside it, and that each continues the one before. Sealed segments stay on the volume: move the oldest ones off it and keep them; the check then starts at the oldest segment present. A daemon that runs for a long time without a restart can still pass half of the 512 MiB; `status` warns, and a restart seals the log.
- Rolling back. The state now records each lane's last `issuedAt`, the applied `restoreFlag`, and on a cycle tail dated after a restore its `bound`. keyd versions before 29 Nov 2026 read the state strictly and refuse these fields (`state_corrupt`), so a rolled-back keyd image does not start on a state this version wrote. Before rolling back, stop keyd and remove the fields, for example `jq -c 'del(.restoreFlag) | .tabs[].lanes[] |= (del(.issuedAt) | if .boundary then .boundary |= del(.bound) else . end)' state.json`, written back with mode 0600 and the same owner. Older versions also do not know the `rotated` audit entry, so keep the audit log below 64 MiB, or move the sealed segments and the current log aside, before rolling back.

## Daemon protocol

- **Transport.** A Unix socket, mode 0600, inside a 0700 directory. Messages are newline-delimited JSON-RPC 2.0, and every request needs an `id`. Batches and notifications are not accepted.
- **Methods.** `identity`, `status`, `signHello`, `signAccept`, `signAgreement`, `signVoucher`, `signClose`, `signReceipt`, `signCloseAck`, `signReport`, `signAttestation`, `signStatusRequest` (`{ key, request }`), `signDrpRequest` (`{ key, request }`, the nonce as 16 bytes of hex), `signLimit` (`{ key, limit }`), `signCard` (`{ key, card }`, the card as JSON; its result is `{ protected, signature }` in base64url), `signAAuthRequest` (`{ key, request }`, the request's parts with `contentDigest` as 32 bytes of hex or null; off unless `KEYD_AAUTH_AUTHORITIES` is set) and `resyncLane` (`{ key, receipt, signature, answered? }`, `answered` being `{ voucher, signature }`). Params are `{ key: "<name>", <message>: ... }`.
- **Encodings.** u64 values are decimal strings, bytes are lowercase hex of the exact length, and a ContractAddress is `{ index, subindex }`. Params are parsed strictly with zod into codec types.
- **Results.** `{ signature: hex }` for the sign methods.
- **Errors.** `{ code, message, data: { error: "<snake_case>" } }`.
- **Limits.**
  - A line may be at most 64 KiB; an oversized line closes the connection.
  - At most 8 requests in flight per connection.
  - At most 32 connections.
  - A connection idle for 5 minutes is closed.
- **Roles.**
  - `buyer` may call `signHello`, `signAgreement`, `signVoucher`, `signClose`, `signStatusRequest`, `signCard`, `signAAuthRequest` and `resyncLane`. A secp256k1 buyer key may call all of them except `signCard` and `signAAuthRequest`, which are refused with `key_type_unsupported` (a card signature is EdDSA; AAuth signs with Ed25519).
  - Only a buyer key may be a secp256k1 key: a seller, attestor or CI attestor secp256k1 key is refused with `role_forbidden` when it is created or loaded.
  - The hello names the buyer key in `iss.sessionKey` (64 hex digits) for an ed25519 key and in `iss.sessionKeyId` (the lowercase hex of the serialized ExternalKeyId) for an EVM key (spec §5). keyd signs a hello only in the form that names its own key; an ed25519 hello is parsed exactly as before.
  - `seller` may call `signAccept`, `signAgreement`, `signReceipt`, `signCloseAck`, `signReport`, `signDrpRequest`, `signLimit` and `signCard`.
  - `attestor` and `ci-attestor` may call `signAttestation`; `attestor` may also call `signCard` (the operator agent's card).
  - The CI attestor signs only for `KEYD_CI_OWNERS`, and the production attestor never signs for them.
- **Audit.** The log is append-only JSONL with a hash chain: `{ v, seq, time, method, keyName, keyId, keyType?, messageHash, outcome, error?, prev, hash }`. `keyType` is `"secp256k1"` on every entry for an EVM key, signed or refused, and absent for an ed25519 key, whose entries are unchanged. An fsync covering each entry completes before its release (concurrent appends share one fsync); it never holds key material, and is verified on startup. A large log is sealed into a segment at startup (see Durability). `opentab-keyd audit-verify` checks the log and its segments.

## CLI and configuration

```sh
pnpm --dir packages/keyd keyd keygen --role buyer --name scout          # prints public key + CIS-8 ExternalKeyId only
pnpm --dir packages/keyd keyd create --key-type secp256k1 --namespace eip155:84532 --role buyer scout-evm   # an EVM buyer key (v2 file); also prints its address
pnpm --dir packages/keyd keyd cis8-proof --key scout --account <owner>   # solana-ed25519 proof (ethereum-personal-sign for an EVM key) + registerExternalKey parameter
pnpm --dir packages/keyd keyd agent-wallet-proof --wallet ~/opentab-keys/W.export \
    --token-id <id> --owner <owner> --nonce <getAgentWalletNonce> --deadline <ms>
KEYD_BUREAU=<index>,0 pnpm --dir packages/keyd keyd serve --init   # first start; later starts without --init
pnpm --dir packages/keyd keyd status
pnpm --dir packages/keyd keyd audit-verify
```

The `opentab-keyd` bin runs the same CLI through the workspace's `tsx`. `create` is `keygen` with the key name as its one argument; both take `--key-type ed25519|secp256k1` (default ed25519) and, for a secp256k1 key, `--namespace eip155:<chain id>` (default `eip155:84532`).

| Variable | Default |
|---|---|
| `KEYD_KEY_DIR` | `~/.opentab/keyd` (0700; key files 0600, symlinks refused) |
| `KEYD_STATE_DIR` | `~/.opentab/keyd-state` |
| `KEYD_MARKER_PATH` | `<state>/generation.json` |
| `KEYD_AUDIT_LOG` | `<state>/audit.jsonl` |
| `KEYD_SOCKET` | `~/.opentab/run/keyd.sock` |
| `KEYD_BUREAU` | required: the tab_bureau `index,subindex` |
| `KEYD_GENESIS` | testnet genesis |
| `KEYD_GRPC_HOST` / `KEYD_GRPC_PORT` | `grpc.testnet.concordium.com` / `20000` (TLS, read-only) |
| `KEYD_CI_OWNERS` | comma-separated CI owner accounts |
| `KEYD_MAX_TAB_LIMIT`, `KEYD_MAX_PRICE` | optional operator caps, in microCCD (`KEYD_MAX_TAB_LIMIT` caps agreements and limit raises) |
| `KEYD_MAX_SKEW_MS` | `120000` |
| `KEYD_INIT` | `1` on keyd's first start only (no state yet); otherwise a missing state counts as a lost volume |
| `KEYD_RESTORED` | the restore's date and time (ISO 8601, at least to the minute, for example `2026-11-29T10:00Z`), set before keyd starts on a restored volume; applied once |
| `KEYD_MAX_ATTESTATION_TTL_MS` | `604800000` (7 days, also the largest value) |
| `KEYD_PRUNE_INTERVAL_MS` | `86400000` (daily drop of Closed tabs; `0` turns it off, otherwise at least `60000`) |
| `KEYD_SIGN_CARDS` | `1` to serve `signCard` over the socket (off by default) |
| `KEYD_AAUTH_AUTHORITIES` | the hosts `signAAuthRequest` may sign AAuth requests for, comma-separated `host[:port]` or https origins; unset, it is refused (see AAuth request signatures) |
| `KEYD_ALERT_URL` | spend alerts' https URL: an ntfy topic (`https://ntfy.sh/<topic>`) or any webhook; unset, no alerts (see Spend alerts) |
| `KEYD_ALERT_AT` | `50,80,100` (alert thresholds, whole percents 1 to 100) |
| `KEYD_ALERT_WEB_URL` | the web app an alert's close link opens: else `OPENTAB_PUBLIC_BASE_URL`, else `https://app.useopentab.com` |

## Tests: what is mocked, what is live

Run the tests and the typecheck with:

```sh
pnpm --dir packages/keyd test
pnpm --dir packages/keyd typecheck
```

The tests cover:

- every policy edge, including a re-signed seq 1, replaced vouchers whose receipts come late, closes of the previous cycle while the lane goes on, and the on-chain bound (`test/lanes.test.ts`);
- tab terms on a slow or flaky node: which errors are retried, backoff and jitter, the attempt and time bounds, the shared pause after a 429, one shared read per tab (16 lanes opening a tab sign after one read), fresh reads, and refusals while the node stays down (`test/tabDirectory.test.ts`);
- `signDrpRequest`: the encoding against services/drp's, its checker accepting keyd's signatures, roles, network and bureau, the 60 s window, the audit entries, and the daemon socket (`test/drpRequest.test.ts`);
- `signCard`: the AgentCardSignatureV1 golden vector, the fixed header and kid, determinism, roles, network and bureau, incomplete and oversized cards, the audit entries, the daemon socket and a client that fails closed on a wrong header, key or signature (`test/card.test.ts`, `test/cardVector.test.ts`);
- `signLimit`: the LimitV1 golden vector's bytes and signature, roles, network and bureau, the operator cap, the expiry window, unknown tabs, tabs sold under another key, the fresh re-read, the audit entries, and the daemon socket (`test/limit.test.ts`);
- the voucher time window (15 s ahead, 120 s behind), `issued_at` strictly increasing on a lane at a cycle boundary, and a position replaced more often than keyd remembers (`test/rules.test.ts`, `test/lanes.test.ts`);
- a crash between persist and return;
- restore, refuse, resync, and a forged-receipt resync; the 50-on-10 probe (a seller-signed 50 CCD receipt for a voucher keyd never signed, on a 10 CCD tab) refused, with and without a foreign voucher, and a close never above the on-chain bound; a missing state without `--init`; a restore flag that applies once, and a reused one; one slow terms read per voucher at most (`test/durability.test.ts`);
- resyncs of an unsynced lane only with the voucher each receipt answers, within that voucher; earlier cycle tails dated from an older receipt and its voucher (`test/rules.test.ts`);
- `serve` exiting 1 after a failed persist, `status` exiting 1 while keyd reports a failure, and `onFailure` after a failed persist or audit append (`test/cli.test.ts`, `test/core.test.ts`);
- attestation validity and proof references; storage sizes, warnings and the drop of Closed tabs (`test/core.test.ts`);
- the client's default timeout outlasting a 45 s terms read (`test/rpc.test.ts`);
- role checks for every method and role;
- socket permissions, and malformed and oversized RPC;
- audit-chain tamper detection, and sealed audit segments with the links between them (`test/audit.test.ts`);
- EVM buyer keys: the `evm` signatures of the spec vectors and the CIS-8 proof fixture, the recovery byte checked by an independent key recovery, v2 key files and their corruption cases, the role restrictions, the CLI (`test/evmKeys.test.ts`); the `sessionKeyId` hello, vouchers and closes on lanes, the 33-byte state key, a resync after a lost state, status requests, `key_type_unsupported` for cards, the audit `keyType`, and the daemon socket (`test/evmBuyer.test.ts`);
- spend alerts: each threshold of the tab limit and of the cycle budget once per (tab, cycle), again in the next cycle for the budget, one alert for several thresholds crossed at once, a dip under a threshold and back sending nothing, the re-read that drops an alert a settlement made wrong, the ntfy headers and the JSON body, signing at once while the endpoint hangs, fails or the observer throws, the host-only log, `alerts.json` across a restart, the configuration, and the daemon sending one from its socket (`test/alerts.test.ts`);
- signatures, all checked with the codec's verify functions.

What is mocked:

- **Chain reads.** A fake gRPC node feeds encoded `tabOf`/`sellerOf` results (lane terms, seller keys and `settled_total + limit`); it can delay its answers and throw the errors the web-sdk's transport throws (`code` set to a gRPC status name). Retry waits run on a fake clock.
- **ccd-signer.** Tested against an in-process fake and a stdio child-process fake (`test/fixtures/fake-ccd-signer.mjs`). That fake parses the unsigned transaction hex with web-sdk and signs the real digest.
- **Alert endpoints.** A recording fetch; nothing is sent to ntfy or any webhook.

Nothing in the tests touches a network or sends a transaction.

Proven on testnet:

- registering a keyd session key in CIS-8 (`registerExternalKey`) with the binding `cis8-proof` signs, and `setAgentWallet` with keyd's raw 162-byte `agentWalletProof`: the onboarding of `ci-seller-3`, `ci-probe-2` and `ci-probe-3` in the run of 20 Nov 2026 ([`e2e/runs/2026-11-20-golden-path-extended-082242Z.md`](../../e2e/runs/2026-11-20-golden-path-extended-082242Z.md));
- sponsored `openTab` and `settleTab`, signed by the buyer's wallet through `KeyFileAccountSigner` and sponsored through the facilitator, with keyd signing every voucher and close: the run of 28 Nov 2026 ([`e2e/runs/2026-11-28-golden-path-115933Z.md`](../../e2e/runs/2026-11-28-golden-path-115933Z.md)).

Not run: the real `ccd-signer-mcp` (the adapter is tested against fakes only).

`@opentab/drp` (the workspace's services/drp) is a dev dependency only: the tests check keyd's DRP-1 signatures with its `authorizeDrpRequest`. keyd itself does not import it.

`@ccd-agent-kit/ccd-signer@0.0.1` is not a dependency. It needs a native `pcsclite` build that this workspace does not allow, and it is meant to be installed globally. The adapter follows its documented `sign_transaction` MCP interface.
