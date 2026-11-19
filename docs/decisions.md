# Decisions and spike log

Each spike must end in a testnet transaction hash, or its feature moves to the documented fallback.

| Spike | What it proves | Result | Tx / evidence | Fallback if it fails |
|---|---|---|---|---|
| S1 | Raw ed25519 signature over the 162-byte `setAgentWallet` message | proven 19 Nov 2026 | register `827be21c…dd2b9` (token 1307), setAgentWallet `682dee3f…d75729` (`docs/deployments/testnet-spikes.json`) | none needed (proven by others on testnet) |
| S2 | CIS-8 `registerExternalKey` under `ccdtab:session-v1` with a `solana-ed25519` proof | proven 19 Nov 2026 | `9916e07d…48fe33`, `ownerOfKey` Active for CI_OWNER (`docs/deployments/testnet-spikes.json`) | a different namespace convention |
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
- 19 Nov 2026: web-sdk 12.0.2's `getAccountTransactionHash` hashes a transaction without its
  block-item kind byte, so its hash never matches the node's (proven on testnet for V0 during S1:
  node `827be2…`, web-sdk `8e367f…`). Everything that names a transaction now uses
  SHA-256(`serializeBlockItem`): onboarding (`v0TransactionHash`), the facilitator
  (`transactionHash`, the client hash it keys requests by) and the indexer's anchor signer. The V1
  (sponsored) case has the same code shape; the first sponsored transaction confirms it live.
- 19 Nov 2026: built the agents and the services around them (agent-kit, Scout, Meter, Notary,
  Bureau, Lapse, DRP-1, onboarding, the CLI and verify kit, the indexer and standing API, the web app).
  Every model call goes through agent-kit: `claude-opus-5-5`, adaptive thinking, an explicit effort
  per route, structured outputs, server-side fallbacks (`fallbacks: "default"`), refusal checked
  first, untrusted text only as quoted data. Models choose and explain; deterministic code moves money.
- 19 Nov 2026: integration decisions.
  - One ccd-tab/v1 A2A card extension: agent-kit's `urn:ccd-tab:v1` with params `binding`,
    `network`, `bureau {index, subindex}`, `sessionKeyNamespace`, `assets`, `handshakeUrl`/`termsUrl`
    for sellers; onboarding adds `role`, the agent wallet (CAIP-10) and `staged`. Cards declare A2A
    at `<origin>/a2a/v1`, where agent-kit serves it.
  - Every agent serves onboarding's pinned card bytes from `CARDS_DIR` (`CARD_SHA256` = the pinned
    one, earlier ones still served at their hashes), and its development card otherwise.
  - The consent link is the web app's `/line/<token>#p=<base64url LineProposalV1>` (session key and
    proposed terms in the fragment, never sent to a server); `opentab line open` and onboarding
    build it.
  - The evidence bundle is the CLI's `opentab-evidence/v1` everywhere: `opentab verify demo` and the
    web app's `/verify` (which imports `opentab/bundle`) read the same file.
  - The indexer contract is `@opentab/indexer-client`; the web app, the CLI, Scout, Meter and the
    Bureau use its schemas. Meter wraps them in answer envelopes, which Scout reads.
  - Each seller's price table (`METER_PRICES`, `NOTARY_PRICES`) is the only source of its prices:
    the seller policy's `price_schedule_hash` and its tab-gate's `PRICES` on Railway both come from it.
  - Railway: one service per deployable, all rendered from `infra/railway/topology.ts`; agents on
    `<role>.<domain>` from one shared `PUBLIC_DOMAIN` variable; tab-gates private behind the agents'
    edges; secrets as base64 variables that `infra/entrypoint.mjs` writes to a tmpfs, keyd beside
    every service that signs; the facilitator and the indexer in separate databases (both keep a
    `schema_migrations` table).
- Open: hosting is a Railway project `opentab` with Postgres; services are not deployed yet. The
  custom domain is pending.
