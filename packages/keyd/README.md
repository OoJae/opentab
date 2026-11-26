# @opentab/keyd

keyd is the only process that holds OpenTab's hot, non-treasury keys:

- the buyer session key Ks;
- the seller session key Ks_seller;
- the Bureau attestor key;
- a separate CI attestor key, which is flagged and used only for CI lines.

It signs typed ccd-tab/v1 messages only, after role and message checks. For vouchers and closes it also applies a durable lane policy. Every decision goes to a hash-chained audit log. There is no method that signs caller-supplied bytes.

Treasury, sponsor and agent-wallet keys never enter keyd. Those stay in `@ccd-agent-kit/ccd-signer`. This package only ships the `AccountTxSigner` adapters that talk to it, plus a key-file signer for dev and CI.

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
- **`createLocalSigners({ bureau, now?, stateDir?, ciOwners?, ... })`** returns `{ buyer, seller, attestor, ciAttestor, tabs, keyring }` with the full keyd core in-process. Register each tab before signing vouchers on it: `tabs.set({ tabId, maxLanes, openedAt, cycleMs, sellerKeys })`. `buyer.resyncLane(receipt, sig)` resyncs a lane from a corrective 402.
- **`new KeydClient({ socketPath, maxInflight?, timeoutMs?, recycleAfterMs? })`** gives `.buyer(name)`, `.seller(name)` (with `signDrpRequest` and `signLimit`) and `.attestor(name)` signers over the socket (each with `signCard`), plus `.status()`. The client checks every returned signature against the key's public key and fails closed if it does not verify (for `signCard`, also unless the protected header is keyd's fixed one naming this key). It keeps at most `maxInflight` (default 8, the daemon's per-connection limit) requests on its connection and queues the rest, so 16 lanes signing at once never trip `too_many_requests`. A request that times out client-side (`timeoutMs`, default 10 s) keeps its slot until the daemon answers it, because the daemon still counts it; if every slot stays held that way for `recycleAfterMs` (default 4 × `timeoutMs`), the client gives the connection up and opens a new one. The daemon goes on with a request the client gave up on, so a voucher may still be signed after a client timeout: the first voucher on a tab keyd has not read waits for the tab's terms (below), so a buyer's client should allow more than a lookup can take on a slow node (the testnet runner gives it 90 s).
- **`KeyFileAccountSigner.fromFile(path)`** loads an exported Browser Wallet key file (owner-only; the path is given at runtime and must be outside the repo). It signs as sender, or as sponsor for a Protocol 10 sponsored `AccountTransactionV1`.
- **`new CcdSignerAccountSigner({ address })`** runs `ccd-signer-mcp` as a long-lived stdio child process and calls its `sign_transaction` tool with `role: sender | sponsor`.
- **`agentWalletProof(wallet, { tokenId, owner, walletSetNonce, deadline })`** makes the offline raw ed25519 proof over the 162-byte CIS-8004 `setAgentWallet` message. It also returns the full parameter.

## Voucher policy (buyer key)

The policy state is kept per (buyer key, bureau, tab, lane). Signing voucher n tells keyd receipt n-1 exactly: the voucher carries `acked_cumulative` and `prev_receipt_hash`. It also bounds receipt n, which can charge at most `max_price`.

| Rule | Refusal |
|---|---|
| `lane < tab.max_lanes` and `lane < 16` | `lane_out_of_range` |
| `seq` is exactly the last seq + 1 (1 on a fresh lane), or 1 again while the lane's seq-1 voucher has no receipt (a different voucher, never the same one twice) | `seq_not_next` |
| `acked_cumulative` equals the known receipt total, or lies within `[acked, acked + max_price]` of the pending voucher (the largest `max_price` of the vouchers signed at that position); 0 for any seq-1 voucher | `acked_mismatch` |
| `prev_receipt_hash` chains (zero for seq 1) | `prev_receipt_mismatch` |
| Σ over lanes of the worst-case exposure (`acked + max_price` for a pending voucher, counting replaced vouchers at that position) ≤ `tabLimit`, clamped to the on-chain bound | `over_tab_limit` |
| Σ `max_price` in this cycle ≤ `cycleBudget` (optional), clamped to the on-chain bound | `over_cycle_budget` |
| `issued_at` within ±120 s of keyd's clock, ≥ the tab's `opened_at`, and not in an earlier cycle than the lane's last voucher | `clock_skew` |
| the voucher's cycle is after any cycle a signed close named | `cycle_closed` |
| the lane is synced (see restore) | `lane_unsynced` |
| `max_price` ≤ `KEYD_MAX_PRICE` (operator cap) | `over_price_cap` |

**Lane liveness.** A seq-1 voucher refused before the lane's first receipt (a `503 chain_unavailable`, a `403`, a proxy error) has no receipt to rewind to, so keyd lets the buyer sign a different seq-1 voucher (acked 0) in its place. keyd remembers every voucher it replaced at a lane's open position (up to 16; also the vouchers `resyncLane` rewinds), and `resyncLane` accepts a seller receipt for any of them within that voucher's own `max_price`, plus a zero-charge receipt for any voucher at the open position (the seller closing a stale call; it adds no debt). This cannot charge twice: the seller serves one voucher per lane position (`seq` = last receipted + 1) and charges each commitmentId once, so only one voucher per position is ever receipted. It cannot inflate default evidence either: `reportDefault` proves `acked_cumulative`, which is 0 for every seq-1 voucher and the same known total for every voucher re-signed at a later position.

**Cycles and closes.** A call belongs to the cycle of its voucher's `issued_at`, the instant `reportDefault` judges evidence by. Per lane, keyd keeps the cycle of its last voucher and the last receipt of the lane's previous cycle segment (learned exactly from the first voucher of the new cycle, which carries its cumulative and hash). A close names the current or the previous cycle, no earlier than the last close; its lanes are strictly increasing; and each stated lane is the lane's last receipt of the named cycle:

- when every voucher of the lane is from that cycle or before: the head, i.e. the pending seq with a cumulative inside that voucher's bound, or the seq before it, or the known receipt exactly;
- when the lane went on into a later cycle: exactly the receipt that ended the named cycle;
- a lane whose vouchers are all from later cycles is not stated.

Every lane whose last receipt of the named cycle differs from what the last close stated must be stated, and `total` must equal the sum over all lanes of the stated (or last closed) cumulatives.

*Decision (cycle-close liveness).* A close of the current cycle refuses vouchers until the next cycle, so a buyer that calls continuously must not close the current cycle. It closes the previous cycle inside the next cycle's grace period, stating each lane's last receipt of that cycle. `settleTab` accepts that close: it names the previous cycle, and each lane is at least its recorded state. The seller acks it, because it matches the seller's receipts of that cycle by voucher time. The settlement is OnTime, because it lands within `grace_ms` of the cycle start. It also covers every voucher of the cycle, so no default can be proven for that cycle. Vouchers of the current cycle are never refused.

**The on-chain bound.** `tabLimit` caps the lifetime cumulative; the client passes `settled_total + limit`. keyd does not trust the caller for it: when the `TabDirectory` reads the chain it returns `onChainLimit = settled_total + limit` from `tabOf`, and keyd clamps the caller's `tabLimit` and `cycleBudget` to it (a caller can tighten the bound, never widen it). A refusal over a cached bound is decided again on a fresh `tabOf` read, because settlements raise `settled_total`. The daemon (`serve`) uses `BureauTabDirectory` and requires the bound: if the tab cannot be read, or its terms carry no bound, it refuses with `unavailable` (fail closed). In-process signers with a `StaticTabDirectory` and no bound keep the caller's values (tests).

The tab's `max_lanes`, `opened_at`, `cycle_ms`, seller keys and on-chain bound come from a `TabDirectory`. In production that is `BureauTabDirectory`, which reads tab_bureau `tabOf`/`sellerOf` over gRPC.

**Reading tab terms on a slow node.** The first voucher on a tab makes keyd read its terms: `tabOf`, then `sellerOf`, and once per process a genesis check, which runs beside the first `tabOf` (each call has the gRPC client's 15 s deadline). `BureauTabDirectory`:

- keeps one read per tab in flight: lookups of a tab while it runs (16 lanes opening the tab at once) share it, and a failed read fails all of them;
- retries each call on transient errors only (`ReadRetry`, `src/chain/retry.ts`): gRPC `UNAVAILABLE`, `DEADLINE_EXCEEDED` and `RESOURCE_EXHAUSTED`, and HTTP 429 (which grpc-js reports as `UNAVAILABLE` "Received HTTP status code 429"). At most 4 attempts per call, waits of 250 ms doubling to at most 4 s, each drawn between half and all of its step (jitter), and no wait that would end more than 30 s after the lookup began. After a 429 or `RESOURCE_EXHAUSTED`, every read of that directory waits out the same pause. A rejected view, malformed bytes, a wrong network or any other status is never retried;
- stays fail closed: a read that still fails is refused with `unavailable` (nothing signed), a missing tab with `tab_unknown`; nothing of a failed read is cached, and terms are returned only once the genesis check passed;
- answers a `fresh` lookup (a receipt that failed against cached seller keys, a refusal over a cached bound) never from the cache and never with a read started for a plain lookup. It starts a read of its own, or joins a fresh read of the same tab that is already in flight; that read may have begun before this lookup asked, though always after the earlier fresh lookup that started it skipped the cache. A read that began earlier never replaces the cached terms of a later one.

A lookup on a node that never answers can take about 45 s (the 30 s retry budget plus a last 15 s call) before keyd refuses.

**Status requests.** `signStatusRequest` (buyer keys) signs a `TabStatusRequestV1` (`"CCD-TAB/v1/status" ‖ genesis ‖ bureau ‖ tab_id ‖ issued_at`, 81 bytes, `src/statusRequest.ts`), after checking the network, the bureau and that `issued_at` is within the clock skew. It is the buyer's proof of the line key for a seller's `GET /tab/:id` (`CCD-TAB-AUTH` header); it carries no policy state. It is an addition to spec §2 (see tab-gate's README).

**DRP-1 requests.** `signDrpRequest` (seller keys only) signs a `DrpRequestV1` (`"CCD-TAB/v1/drp" ‖ genesis ‖ bureau ‖ seller_token ‖ body_hash ‖ nonce ‖ issued_at`, 126 bytes, `src/drpRequest.ts`), the claimant seller's request for a DRP-1 pack at the Bureau's `POST /v1/drp/packs` (`CCD-TAB-DRP` header, `services/drp`). services/drp defines the message; keyd's encoder is tested byte for byte against it, and its signatures against services/drp's `authorizeDrpRequest`. keyd checks the network and the bureau, that `issued_at` is within 60 s of its clock (the route's window; `KEYD_MAX_SKEW_MS` applies instead only when it is smaller), and that the nonce and `body_hash` are not zero; field sizes are the encoder's. keyd never sees the body: `newDrpRequest({ genesis, bureau, sellerToken, body, issuedAt })` builds the request with `body_hash = H(body)` and a random nonce, and the route checks the hash against the body it receives, the signature against `sellerOf(seller_token)`'s pinned key, and the nonce once. A signature naming another seller's token is useless, because it does not verify against that seller's key. Like the status request, it carries no policy state. Spec §2.11 defines it; its golden vector, `spec/vectors/offchain/DrpRequestV1.json` (TS-generated by services/drp), is checked here too: keyd's encoder rebuilds every case, and its seller signer reproduces the first case's signature (`test/drpVector.test.ts`).

**Limit raises.** `signLimit` (seller keys only) signs a `LimitV1` (`"CCD-TAB/v1/limit" ‖ genesis ‖ bureau ‖ tab_id ‖ new_limit ‖ nonce ‖ expiry`, 96 bytes, spec §2.9), the seller's grant that `raiseLimit` verifies against the seller's current pinned key. keyd checks the network and the bureau, that `new_limit` is positive and within `KEYD_MAX_TAB_LIMIT` (`over_limit_cap`), and that `expiry` is in the future (`expired`) but at most 15 minutes away (`MAX_LIMIT_TTL_MS`): the contract records each grant's hash once, but an unsent grant stays usable by whoever holds it until it expires, so keyd signs only grants about to be sent. It then reads the tab from its tab directory (`tab_unknown` when it does not exist) and signs only when this key is one of the tab's seller keys; a miss is read again fresh before keyd refuses with `not_tab_seller`. The cap ladder, the line's headroom, the seller policy's `max_tab_limit` and `per_seller_max` over the seller's open tabs are the contract's checks; `@opentab/seller`'s `planLimitRaise` computes the same ceiling before anything is signed. The golden vector `spec/vectors/LimitV1.json` is reproduced byte for byte and signature for signature (`test/limit.test.ts`). It carries no policy state.

**Agent card signatures.** `signCard` (buyer, seller and attestor keys) signs an agent's A2A card (spec §2.12, `spec/cis8-namespace-ccdtab.md` §9). keyd takes the card, never bytes: it canonicalizes the card itself (`@opentab/codec`'s `a2aCardPayload`: the A2A v1.0 AgentCard as its SDKs read it, without `signatures`, as RFC 8785 JSON) and signs the JWS signing input `BASE64URL(header) ‖ "." ‖ BASE64URL(payload)` under the protected header it fixes, `{"alg":"EdDSA","kid":"urn:ccd-tab:cis8:<chain>:<cis8 index>.<subindex>:<hex ExternalKeyId>","typ":"JOSE"}`, whose `kid` names this key's own CIS-8 key id (`KeydCoreOptions.cis8`, default testnet `<12801,0>`). The result is the `AgentCardSignature` `{ protected, signature }` (base64url) to append to the card's `signatures`. The input starts with the header's base64url (`eyJ`), so it can never equal a domain-tagged message or the CIS-8 canonical message. keyd signs only a complete A2A card (every REQUIRED member present and non-empty; `invalid_message` otherwise, also for a card over 60 KiB) that declares the ccd-tab/v1 extension once, for this network (`wrong_network`) and bureau (`wrong_bureau`), with the agent role this key serves: a buyer key a `buyer`'s card, a seller key a `seller`'s, the attestor key the `operator`'s (`role_forbidden`; the CI attestor signs no card). The golden vector `spec/vectors/offchain/AgentCardSignatureV1.json` is generated by `test/cardVector.ts` (`UPDATE_CARD_VECTOR=1`) and reproduced by `test/cardVector.test.ts`. It carries no policy state. Only the offline card scripts (`scripts/testnet/render-cards.ts`, `register-agents.ts`) sign cards, through an in-process core; the daemon refuses `signCard` with `method_disabled` (audited) unless `KEYD_SIGN_CARDS=1`, because every agent that reaches its socket could otherwise have it sign cards with changed A2A content, which verify wherever a card is read without its pin (`KeydCoreOptions.cardSigning`, default true in process).

## Durability and restore

- The new lane head is committed before a signature is released. The commit writes `generation.json` first (counter + 1), then `state.json`. Each write goes to a temp file, is fsynced, renamed into place, and the directory is fsynced.
- Commits are grouped. Rules are applied to the planned state one request at a time, in arrival order; requests planned while a commit is being written share the next commit (the counter still moves by one per commit). No signature is released before the commit that covers it is durable, and a failed commit refuses every request it carried and stops keyd. Audit appends share fsyncs the same way. On a development Mac, durable signing measured about 20 ms per voucher one at a time; 400 vouchers signed concurrently on 16 lanes took about 1.8 s in all (about 4.5 ms of throughput each).
- If a commit fails, keyd stops signing until it restarts. After a crash between persist and return, the seq is burnt. The client then calls `resyncLane` with the receipt it already holds, which rewinds the lane by one.
- keyd treats the state as restored, and makes every recorded lane unsynced, when any of these is true:
  - the marker is missing;
  - the state file is missing;
  - the generations differ;
  - the counters disagree, beyond the one-ahead crash window;
  - `serve --restored` or `KEYD_RESTORED=1` is set.
- On a restored state, lanes with no record on tabs opened before the restore are unsynced too. An unsynced lane signs nothing until `resyncLane` verifies a seller-signed `ReceiptV1` against the tab's seller key: the snapshot key, or the seller's current key while the owner is unchanged. The lane then takes its high-water mark from that receipt. A forged, foreign or older receipt is refused.
- Restore detection only works if the marker is not restored along with the state. Point `KEYD_MARKER_PATH` at a location your backups exclude.

## Daemon protocol

- **Transport.** A Unix socket, mode 0600, inside a 0700 directory. Messages are newline-delimited JSON-RPC 2.0, and every request needs an `id`. Batches and notifications are not accepted.
- **Methods.** `identity`, `status`, `signHello`, `signAccept`, `signAgreement`, `signVoucher`, `signClose`, `signReceipt`, `signCloseAck`, `signReport`, `signAttestation`, `signStatusRequest` (`{ key, request }`), `signDrpRequest` (`{ key, request }`, the nonce as 16 bytes of hex), `signLimit` (`{ key, limit }`), `signCard` (`{ key, card }`, the card as JSON; its result is `{ protected, signature }` in base64url) and `resyncLane`. Params are `{ key: "<name>", <message>: ... }`.
- **Encodings.** u64 values are decimal strings, bytes are lowercase hex of the exact length, and a ContractAddress is `{ index, subindex }`. Params are parsed strictly with zod into codec types.
- **Results.** `{ signature: hex }` for the sign methods.
- **Errors.** `{ code, message, data: { error: "<snake_case>" } }`.
- **Limits.**
  - A line may be at most 64 KiB; an oversized line closes the connection.
  - At most 8 requests in flight per connection.
  - At most 32 connections.
  - A connection idle for 5 minutes is closed.
- **Roles.**
  - `buyer` may call `signHello`, `signAgreement`, `signVoucher`, `signClose`, `signStatusRequest`, `signCard` and `resyncLane`.
  - `seller` may call `signAccept`, `signAgreement`, `signReceipt`, `signCloseAck`, `signReport`, `signDrpRequest`, `signLimit` and `signCard`.
  - `attestor` and `ci-attestor` may call `signAttestation`; `attestor` may also call `signCard` (the operator agent's card).
  - The CI attestor signs only for `KEYD_CI_OWNERS`, and the production attestor never signs for them.
- **Audit.** The log is append-only JSONL with a hash chain: `{ v, seq, time, method, keyName, keyId, messageHash, outcome, error?, prev, hash }`. An fsync covering each entry completes before its release (concurrent appends share one fsync); it never holds key material, and is verified on startup. `opentab-keyd audit-verify` checks it.

## CLI and configuration

```sh
pnpm --dir packages/keyd keyd keygen --role buyer --name scout          # prints public key + CIS-8 ExternalKeyId only
pnpm --dir packages/keyd keyd cis8-proof --key scout --account <owner>   # solana-ed25519 proof + registerExternalKey parameter
pnpm --dir packages/keyd keyd agent-wallet-proof --wallet ~/opentab-keys/W.export \
    --token-id <id> --owner <owner> --nonce <getAgentWalletNonce> --deadline <ms>
KEYD_BUREAU=<index>,0 pnpm --dir packages/keyd keyd serve
pnpm --dir packages/keyd keyd status
pnpm --dir packages/keyd keyd audit-verify
```

The `opentab-keyd` bin runs the same CLI through the workspace's `tsx`.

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
| `KEYD_RESTORED` | `1` after restoring a backup |
| `KEYD_SIGN_CARDS` | `1` to serve `signCard` over the socket (off by default) |

## Tests: what is mocked, what is live

Run the tests and the typecheck with:

```sh
rtk proxy pnpm --dir packages/keyd exec vitest run
pnpm --dir packages/keyd typecheck
```

The tests cover:

- every policy edge, including a re-signed seq 1, replaced vouchers whose receipts come late, closes of the previous cycle while the lane goes on, and the on-chain bound (`test/lanes.test.ts`);
- tab terms on a slow or flaky node: which errors are retried, backoff and jitter, the attempt and time bounds, the shared pause after a 429, one shared read per tab (16 lanes opening a tab sign after one read), fresh reads, and refusals while the node stays down (`test/tabDirectory.test.ts`);
- `signDrpRequest`: the encoding against services/drp's, its checker accepting keyd's signatures, roles, network and bureau, the 60 s window, the audit entries, and the daemon socket (`test/drpRequest.test.ts`);
- `signCard`: the AgentCardSignatureV1 golden vector, the fixed header and kid, determinism, roles, network and bureau, incomplete and oversized cards, the audit entries, the daemon socket and a client that fails closed on a wrong header, key or signature (`test/card.test.ts`, `test/cardVector.test.ts`);
- `signLimit`: the LimitV1 golden vector's bytes and signature, roles, network and bureau, the operator cap, the expiry window, unknown tabs, tabs sold under another key, the fresh re-read, the audit entries, and the daemon socket (`test/limit.test.ts`);
- a crash between persist and return;
- restore, refuse, resync, and a forged-receipt resync;
- role checks for every method and role;
- socket permissions, and malformed and oversized RPC;
- audit-chain tamper detection;
- signatures, all checked with the codec's verify functions.

What is mocked:

- **Chain reads.** A fake gRPC node feeds encoded `tabOf`/`sellerOf` results (lane terms, seller keys and `settled_total + limit`); it can delay its answers and throw the errors the web-sdk's transport throws (`code` set to a gRPC status name). Retry waits run on a fake clock.
- **ccd-signer.** Tested against an in-process fake and a stdio child-process fake (`test/fixtures/fake-ccd-signer.mjs`). That fake parses the unsigned transaction hex with web-sdk and signs the real digest.

Nothing in the tests touches a network or sends a transaction.

These steps need funded testnet accounts:

- registering a keyd session key in CIS-8 with the `cis8-proof` output;
- `setAgentWallet` with the `agent-wallet-proof` output;
- a sponsored `settleTab`, signed by W through `KeyFileAccountSigner` or ccd-signer and co-signed by the sponsor;
- running the real `ccd-signer-mcp`.

`@opentab/drp` (the workspace's services/drp) is a dev dependency only: the tests check keyd's DRP-1 signatures with its `authorizeDrpRequest`. keyd itself does not import it.

`@ccd-agent-kit/ccd-signer@0.0.1` is not a dependency. It needs a native `pcsclite` build that this workspace does not allow, and it is meant to be installed globally. The adapter follows its documented `sign_transaction` MCP interface.
