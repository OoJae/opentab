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
  type BuyerSigner, type SellerSigner, type AttestorSigner, type AccountTxSigner, type VoucherPolicy,
} from '@opentab/keyd';
```

- **`src/signer.ts`** holds the interfaces shared by every package: `KeyIdentity`, `VoucherPolicy`, `BuyerSigner`, `SellerSigner`, `AttestorSigner`, and `AccountTxSigner`. `AccountTxSigner` signs web-sdk 12 `Transaction.Signable` objects and returns `AccountTransactionSignature`. Each signature is detached and is attached with `Transaction.addSignature` or `addSponsorSignature`.
- **`createLocalSigners({ bureau, now?, stateDir?, ciOwners?, ... })`** returns `{ buyer, seller, attestor, ciAttestor, tabs, keyring }` with the full keyd core in-process. Register each tab before signing vouchers on it: `tabs.set({ tabId, maxLanes, openedAt, cycleMs, sellerKeys })`. `buyer.resyncLane(receipt, sig)` resyncs a lane from a corrective 402.
- **`new KeydClient({ socketPath, maxInflight? })`** gives `.buyer(name)`, `.seller(name)` and `.attestor(name)` signers over the socket, plus `.status()`. The client checks every returned signature against the key's public key and fails closed if it does not verify. It keeps at most `maxInflight` (default 8, the daemon's per-connection limit) requests on its connection and queues the rest, so 16 lanes signing at once never trip `too_many_requests`.
- **`KeyFileAccountSigner.fromFile(path)`** loads an exported Browser Wallet key file (owner-only; the path is given at runtime and must be outside the repo). It signs as sender, or as sponsor for a Protocol 10 sponsored `AccountTransactionV1`.
- **`new CcdSignerAccountSigner({ address })`** runs `ccd-signer-mcp` as a long-lived stdio child process and calls its `sign_transaction` tool with `role: sender | sponsor`.
- **`agentWalletProof(wallet, { tokenId, owner, walletSetNonce, deadline })`** makes the offline raw ed25519 proof over the 162-byte CIS-8004 `setAgentWallet` message. It also returns the full parameter.

## Voucher policy (buyer key)

The policy state is kept per (buyer key, bureau, tab, lane). Signing voucher n tells keyd receipt n-1 exactly: the voucher carries `acked_cumulative` and `prev_receipt_hash`. It also bounds receipt n, which can charge at most `max_price`.

| Rule | Refusal |
|---|---|
| `lane < tab.max_lanes` and `lane < 16` | `lane_out_of_range` |
| `seq` is exactly the last seq + 1 (1 on a fresh lane) | `seq_not_next` |
| `acked_cumulative` equals the known receipt total, or lies within `[acked, acked + max_price]` of the pending voucher | `acked_mismatch` |
| `prev_receipt_hash` chains (zero for seq 1) | `prev_receipt_mismatch` |
| Σ over lanes of the worst-case exposure (`acked + max_price` for a pending voucher) ≤ `policy.tabLimit` | `over_tab_limit` |
| Σ `max_price` in this cycle ≤ `policy.cycleBudget` (optional) | `over_cycle_budget` |
| `issued_at` within ±120 s of keyd's clock and ≥ the tab's `opened_at` | `clock_skew` |
| the voucher's cycle is after any cycle a signed close named | `cycle_closed` |
| the lane is synced (see restore) | `lane_unsynced` |
| `max_price` ≤ `KEYD_MAX_PRICE` (operator cap) | `over_price_cap` |

**Closes.** A close names the current or previous cycle, no earlier than the last close. Its lanes are strictly increasing. Each lane states either the pending seq, with a cumulative inside that voucher's bound, or the seq before it, exactly as known. Every lane that changed since the last close must be stated. `total` must equal the sum of the lane high-water marks.

`tabLimit` caps the lifetime cumulative. After a settlement the client raises it to `settled_total + limit`.

The tab's `max_lanes`, `opened_at`, `cycle_ms` and seller keys come from a `TabDirectory`. In production that is `BureauTabDirectory`, which reads tab_bureau `tabOf`/`sellerOf` over gRPC.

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
- **Methods.** `identity`, `status`, `signHello`, `signAccept`, `signAgreement`, `signVoucher`, `signClose`, `signReceipt`, `signCloseAck`, `signReport`, `signAttestation` and `resyncLane`. Params are `{ key: "<name>", <message>: ... }`.
- **Encodings.** u64 values are decimal strings, bytes are lowercase hex of the exact length, and a ContractAddress is `{ index, subindex }`. Params are parsed strictly with zod into codec types.
- **Results.** `{ signature: hex }` for the sign methods.
- **Errors.** `{ code, message, data: { error: "<snake_case>" } }`.
- **Limits.**
  - A line may be at most 64 KiB; an oversized line closes the connection.
  - At most 8 requests in flight per connection.
  - At most 32 connections.
  - A connection idle for 5 minutes is closed.
- **Roles.**
  - `buyer` may call `signHello`, `signAgreement`, `signVoucher`, `signClose` and `resyncLane`.
  - `seller` may call `signAccept`, `signAgreement`, `signReceipt`, `signCloseAck` and `signReport`.
  - `attestor` and `ci-attestor` may call `signAttestation`.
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
| `KEYD_MAX_TAB_LIMIT`, `KEYD_MAX_PRICE` | optional operator caps, in microCCD |
| `KEYD_MAX_SKEW_MS` | `120000` |
| `KEYD_RESTORED` | `1` after restoring a backup |

## Tests: what is mocked, what is live

Run the tests and the typecheck with:

```sh
rtk proxy pnpm --dir packages/keyd exec vitest run
pnpm --dir packages/keyd typecheck
```

The tests cover:

- every policy edge;
- a crash between persist and return;
- restore, refuse, resync, and a forged-receipt resync;
- role checks for every method and role;
- socket permissions, and malformed and oversized RPC;
- audit-chain tamper detection;
- signatures, all checked with the codec's verify functions.

What is mocked:

- **Chain reads.** A fake gRPC node feeds encoded `tabOf`/`sellerOf` results.
- **ccd-signer.** Tested against an in-process fake and a stdio child-process fake (`test/fixtures/fake-ccd-signer.mjs`). That fake parses the unsigned transaction hex with web-sdk and signs the real digest.

Nothing in the tests touches a network or sends a transaction.

These steps need funded testnet accounts:

- registering a keyd session key in CIS-8 with the `cis8-proof` output;
- `setAgentWallet` with the `agent-wallet-proof` output;
- a sponsored `settleTab`, signed by W through `KeyFileAccountSigner` or ccd-signer and co-signed by the sponsor;
- running the real `ccd-signer-mcp`.

`@ccd-agent-kit/ccd-signer@0.0.1` is not a dependency. It needs a native `pcsclite` build that this workspace does not allow, and it is meant to be installed globally. The adapter follows its documented `sign_transaction` MCP interface.
