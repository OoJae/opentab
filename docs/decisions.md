# Decisions and spike log

Each spike must end in a testnet transaction hash, or its feature moves to the documented fallback.

| Spike | What it proves | Result | Tx / evidence | Fallback if it fails |
|---|---|---|---|---|
| S1 | Raw ed25519 signature over the 162-byte `setAgentWallet` message | pending | | none needed (proven by others on testnet) |
| S2 | CIS-8 `registerExternalKey` under `ccdtab:session-v1` with a `solana-ed25519` proof | pending | | a different namespace convention |
| S3 | Toy contract: cross-contract `agentOf`/`ownerOfKey`, `contract_module_reference`, `ctx.policies()` in a sponsored tx, payable pass-through with `invoke_transfer` | pending | | witnessed exact-transfer settlement |
| S4 | V1 proof from Browser Wallet through self-hosted verifier 0.3.1 with a `contextString` (VRA + VAA) | pending | | pre-recorded labelled fallback for the video only |
| S4b | `RevealAttribute` (idDocNo + idDocIssuer; businessNumber + registrationAuth with IdP 4) | pending | | T0 standing only |
| S5 | x402 exact CCD payment through the self-hosted facilitator 2.31.0 with ccd-signer adapters | pending | | encrypted-file signer process |
| S6 | Browser Wallet `sendSponsoredTransaction` for an `UpdateContract` with a non-zero amount | pending | | agent wallets settle through ccd-signer only |
| S7 | (optional) `id-app-sdk` `create_account` on testnet | pending | | second Browser Wallet account |

## Log

- 18 Nov 2026: fetched the live testnet registry modules (`pnpm registry:fetch`). CIS-8004 is contract
  `CIS-8004`, module `0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb`; CIS-8 is
  contract `CIS-8`, module `3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd`;
  genesis `4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796`.
- 18 Nov 2026: built `tab_bureau` P0/P1/P2, `@opentab/codec` and `@opentab/registry`. Rust and
  TypeScript agree byte for byte on all 9 signed messages and all 100 contract-type vectors.
- 18 Nov 2026: the live registries differ from their `.rst` specs. CIS-8004 `agentOf` returns
  `Option<AgentView>` with an extra `on_chain_metadata` field; `getAgentWalletNonce` returns
  `Option<u64>`; its events carry an extra timestamp. CIS-8 `ownerOfKey` also returns Revoked
  registrations. Our parsers follow the live modules (spec §3.5).
- 18 Nov 2026: an adversarial review of the contract reproduced 3 major and 9 minor flaws (cure a
  small default then close; ladder farming with zero-limit lines; a leaked key forging an unbounded
  default; and others). All 12 are fixed with regression tests that replay each exploit; the
  reviewer's proof-of-concept tests now fail at the exploit step. Spec draft 0.2 §7.
- 18 Nov 2026: linked T1/T2 standing to the owner's account key, so a default under one tier blocks
  the owner under every tier (spec §3.4).
- 18 Nov 2026: removed the time-only PastDue from `check_spend`. It froze every tab that sat idle for
  a cycle. tab-gate decides PastDue from receipts (spec §3.9, §4).
- 18 Nov 2026: built the off-chain layer (keyd, handshake, seller, client, tab-gate, facilitator,
  verifier, x402 binding, e2e/local). Signing keys live only in keyd, which signs typed messages
  only (no raw-bytes method) and persists each lane's high-water mark before releasing a signature.
  The local loop runs handshake, openTab, 400 calls on 16 lanes with zero chain transactions,
  settle, default and refusal at a second gate.
- 18 Nov 2026: a second adversarial review of the off-chain layer found and fixed four defects: an
  exact payment replayed for unlimited calls at tab-gate, a stale `check_spend` Go after a default
  event, unbounded proxy request bodies, and a client rewind that stuck lanes. Follow-up fixes:
  refused first vouchers no longer block a lane; calls belong to the cycle of their voucher's
  `issued_at`, so buyers settle cycle `c` in the grace of `c + 1` while calling continuously; keyd
  clamps voucher policy to the on-chain `settled_total + limit`; `GET /tab/:id` needs a signed
  `TabStatusRequestV1`. Spec draft 0.3 §7.
- 18 Nov 2026: testnet identities and accounts are created by `scripts/testnet/accounts.ts` from a
  project wallet whose recovery phrase stays in `~/opentab-keys/` (runbook
  `docs/runbooks/testnet-accounts.md`); the 16 team accounts are in `docs/provenance.md`.
- 18 Nov 2026: deployed `tab_bureau` to testnet: module
  `cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d`, instance `<13064,0>`, admin
  `DEPLOYER` (`docs/deployments/testnet.json`). The `config` view returns exactly the init bytes and
  the instance holds 0 CCD. This is a regular `cargo concordium build` (schema embedded); the
  verifiable build needs Docker and will replace it through the admin `upgrade` entrypoint, keeping
  the address.
- Open: hosting is a Railway project `opentab` with Postgres; services are not deployed yet. The
  custom domain is pending.
