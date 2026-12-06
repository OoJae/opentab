# @opentab/onboard

Wallet-first agent onboarding for OpenTab on Concordium **testnet**. It is used by our own
registration script (`scripts/testnet/register-agents.ts`), the registry spike
(`scripts/testnet/spike-registry.ts`), `opentab init` for external teams, and the Notary (card
building).

An agent ends up with:

- a CIS-8004 token owned by the human's account (the owner);
- an `agentWallet` that is a **different** account (refused when it equals the owner), set with the
  wallet's raw ed25519 proof over the 162-byte `setAgentWallet` message;
- a keyd session key (or the Bureau's attestor key) bound to the owner in CIS-8 under
  `ccdtab:session-v1` (`ccdtab:attestor-v1`), proof scheme `solana-ed25519`; or, for a buyer
  that asks for one (`sessionKey.keyType: 'secp256k1'`, `namespace: 'eip155:<chain id>'`), an EVM
  session key (spec §1.2): a keyd secp256k1 key, 33 bytes compressed, bound with the 65-byte
  `ethereum-personal-sign` proof keyd signs over the EIP-191 digest of the CIS-8 canonical bytes.
  An EVM key signs no card (`signCard` is refused for it), and a seller or attestor key is ed25519;
- an A2A v1.0 Agent Card with the Concordium badge and the ccd-tab/v1 extension, served
  content-addressed at `<publicBaseUrl>/cards/<sha256>.json` and pinned with `setAgentURI`;
- for sellers, a `tab_bureau.registerSeller` record with its policy; for buyers, the web consent URL
  where the owner opens the credit line (the one human step).

## API

```ts
import {
  buildAgentCard, cardUrl, localBadge, badgeFromMcpCard, badgeIssues,     // cards and badges
  encodeRegisterAgentParams, encodeSetAgentUriParams,                     // CIS-8004 parameters
  createPlan, FilePlanStore, MemoryPlanStore, parsePlan,                  // the plan
  Onboarder,                                                              // the state machine
  GrpcOnboardChain, HostedRegistryMcp, KeyFileOwnerSigner, KeyFileWalletProver,
  KeydSessionKeys, DirCardStore, SafeCardFetcher,                         // adapters
  checkFunding, planSummary, consentUrl, submitUpdate, priceScheduleHash,
} from '@opentab/onboard';
```

### Cards

`buildAgentCard({ name, description, skills, publicBaseUrl, agentWallet, badge?, ccdTab?, ... })`
returns `{ card, bytes, sha256, url }`:

- `card` follows a2a.proto v1.0.0 (JSON names): `supportedInterfaces` (default one JSON-RPC
  interface at `<publicBaseUrl>/a2a/v1`, where agent-kit serves A2A, protocol version `1.0`), `capabilities.extensions`, skills,
  input/output modes, optional provider, documentation and icon URLs, and ERC-8004 `services`;
- `bytes` are RFC 8785 (JCS) canonical JSON, at most 64 KiB; `sha256` is the CIS-8004
  `metadata_hash`; `url` is `<publicBaseUrl>/cards/<sha256>.json`;
- the ccd-tab/v1 extension is agent-kit's (`CCD_TAB_EXTENSION_URI = urn:ccd-tab:v1`, params
  `binding`, `network`, `bureau {index, subindex}`, `sessionKeyNamespace`, `assets` and, for
  sellers, `handshakeUrl` and `termsUrl`), plus the agent's `role`, its agent wallet (CAIP-10) and
  `staged`. A staged agent must say `STAGED` in its description;
- a badge must name the agent wallet: a badge that names the owner (the MCP default) is refused.

`localBadge({ tokenId, owner, agentWallet })` builds the badge block exactly as the hosted MCP
`build_agent_badge` does (a test checks it against a recorded MCP answer), `badgeFromMcpCard` parses
the MCP answer strictly, and `badgeIssues` lists what would fail the registry's badge checks.

**Signed cards** (spec §2.12). With `signCard: true` in the spec, the badge step signs the badged
card with the agent's session key (the attestor key for the operator) before it is stored and
pinned: `KeydSessionKeys.signCard` runs keyd's typed `signCard` on an in-process keyd core holding
that one key (`new KeydSessionKeys(dir, { bureau })`), and `signBuiltCard` appends the returned
`AgentCardSignature` to `signatures`. The onboarder uses the card only when its one signature
verifies with the key id the sessionKey step bound. Plans saved before this have no `signCard`
and keep unsigned cards.

### The onboarding plan and state machine

`createPlan(spec, { bureau })` makes a plan; `FilePlanStore` keeps it as one JSON file, replaced
atomically. The plan holds **no secrets**: the spec, the token id, the session public key, card
hashes and URLs, and per step its status, transaction hash, CCDExplorer link, block hash, notes,
and the signed transaction while it is in flight.

`new Onboarder(deps).run(plan, { external? })` runs the steps in order:

| Step | What | Done when |
|---|---|---|
| `register` | CIS-8004 `register` from the owner, with the pre-badge card URL and hash (or the spec's override) | the `Registered` event names the owner; the token id is recorded |
| `setAgentWallet` | nonce from the chain, the 162-byte message from the codec, the wallet's raw proof, sent by the owner | `AgentWalletSet` names W and `agentOf` shows W ≠ owner |
| `sessionKey` | keyd key for the role (generated unless it must exist; a small-order or non-canonical public key is refused with `key_mismatch` before anything is signed; a key file of another type or eip155 namespace than the plan asks for is refused by name), the CIS-8 canonical bytes, its signature (`solana-ed25519`, or `ethereum-personal-sign` for an EVM key, verified and recovered to the key before sending), `registerExternalKey` from the owner | `ExternalKeyRegistered` and `ownerOfKey` Active for the owner |
| `badge` | `localBadge`, cross-checked with `build_agent_badge` with `agent_wallet` = W (the card carries the local block, so a plan always builds the same bytes), the badged card (signed when the plan says `signCard`) stored, `setAgentURI` | the served bytes hash to the pinned hash, the local badge recomputation passes with wallet = registry wallet, and hosted check-badge says `badge_valid` (`pending_hosting` until then) |
| `role` | sellers: `registerSeller` with the policy; buyers: the consent URL | `SellerRegistered` with the policy hash; buyers stop at `awaiting_owner` |

Every transaction is dry-run first (`invokeContract` with the owner as invoker), sent with
execution energy = used + 20 %, recorded in the plan **before** it is sent (hash and signed bytes),
followed to finalization and checked against the events it must log. The plan is saved after every
change, so a run that fails or dies mid-way resumes: a transaction whose outcome is unknown is
followed (and re-sent as the same bytes if it never reached the node and has not expired) instead of
being built again; an expired one is rebuilt. A step builds at most `maxAttempts` (3) transactions,
then refuses (`too_many_attempts`) until `Onboarder.resetStep` after a human checked the chain.
Each step is idempotent against the chain: a wallet already set, a key already bound to the owner,
or a seller already registered with the same key, wallet and policy is recorded as done without a
transaction.

Every parameter and signed message comes from `@opentab/codec`, bound to the plan's own `genesis`,
`cis8004` and `cis8` (never to a builder's testnet default), and is compared byte for byte with
the hosted MCP builders when the MCP answers (`build_register`, `set_agent_wallet_canonical_bytes`,
`build_set_agent_wallet`, `build_cis8_canonical_bytes`, `build_cis8_register`,
`build_set_agent_uri`, `build_agent_badge`). A different answer fails the step (`mcp_mismatch`) and
nothing is sent; an unreachable MCP is noted and skipped.

**Signers.** Key-file mode: `KeyFileOwnerSigner` (owner transactions) and `KeyFileWalletProver`
(the one-time wallet proof), both over keyd's key-file code, loaded by path and wiped with
`destroy()`. Unsigned mode (`signer: null`): a step stops at `awaiting_signature` with the payload a
Browser Wallet companion page sends (`{ kind: 'UpdateContract', sender, contract, receiveName,
amountMicroCcd, parameterHex, maxContractExecutionEnergy }`), and the next run takes the sent
transaction's hash (`external: { step, txHash }`) and checks it (sender, events). Without a wallet
prover, `setAgentWallet` stops with the 162-byte message for the wallet to sign and takes the
signature back (`external: { step: 'setAgentWallet', walletSignatureHex }`).

Note on transaction hashes: `@concordium/web-sdk` 12.0.2's `AccountTransactionV0.getAccountTransactionHash`
leaves out the block-item kind byte and never matches the node's hash. `v0TransactionHash` is
SHA-256 of `serializeBlockItem` (checked against a live testnet transaction in the tests).

### Other helpers

- `checkFunding(chain, plan)`: the owner's available balance against what onboarding needs (the
  CLI's faucet prompt runs it before any transaction).
- `planSummary(plan)`: one line per step with status, transaction and link.
- `consentUrl(webBaseUrl, { tokenId, owner, sessionKeyHex, sessionKeyNamespace?, bureau, terms? }, now?)`:
  the web app's consent page, `<web>/line/<token>#p=<base64url LineProposalV1>` with the session key
  (32-byte ed25519, or a 33-byte EVM key with its `eip155:<chain id>` `sessionKeyNamespace`) and the
  proposed terms (`DEFAULT_LINE_TERMS`: 100 CCD line, 25 CCD per seller, 1-day cycle, valid 30 days).
- `submitUpdate(update, { chain, signer })`: one owner transaction outside a plan (dry run, +20 %,
  key file or unsigned payload).
- `priceScheduleHash(prices)`: the seller policy's `price_schedule_hash`, SHA-256 of the JCS price map.

## Configuration

The library reads no environment itself. Its callers use:

| Variable | Used by | Default |
|---|---|---|
| `KEYD_KEY_DIR` | `KeydSessionKeys` | `~/.opentab/keyd` (0700) |
| `OPENTAB_KEYS_DIR` | the scripts (key exports) | `~/opentab-keys` |

## Run

```sh
pnpm --dir packages/onboard exec vitest run
pnpm --dir packages/onboard typecheck
```

## Mocked vs live

The tests run every step against a fake node that executes the CIS-8004, CIS-8 and tab_bureau
onboarding entrypoints from **real signed V0 transactions** (it checks the wallet proof and the CIS-8
proof like the contracts do), a fake MCP whose builders serialize with the live modules' embedded
schemas (`contracts/tab_bureau/tests/fixtures/*.schema.bin`, independent of the codec), real
Browser Wallet key exports and real keyd key files in temp directories, and in-memory card hosting.
They cover a full seller and buyer run, the operator (attestor key) run, resuming after a lost
finalization read, a send that never reached the node, an expired transaction, a crash right after
recording a transaction, on-chain rejections and the attempt limit, unsigned and wallet-proof
modes, MCP mismatches and outages, already-on-chain idempotency, wrong key files, hosting and badge
failures, and wallet = owner refusals.

## Proven on testnet

- **Spikes S1 and S2** (`docs/deployments/testnet-spikes.json`): register, setAgentWallet with the
  raw proof and registerExternalKey under `ccdtab:session-v1`, with every MCP builder matching the
  codec byte for byte.
- **OpenTab's own agents**, onboarded wallet-first with `scripts/testnet/register-agents.ts`, the
  owners paying their own fees in key-file mode: all seven on 25 Nov 2026, six on domain day and
  then Lapse-3 (tokens 1492 and 1494 to 1498, and 1513; `docs/deployments/testnet.json`). Every badge step
  finished once the cards were served on `useopentab.com`, with the hosted check-badge answering
  `badge_valid: true`; Meter's and Notary's `registerSeller` passed the bureau's IdP and validity
  policy (`968463b5…a1cf10` and `f9c49920…27dbe3`, `docs/decisions.md`, 25 Nov 2026). Since
  26 Nov 2026 each card is signed by the agent's CIS-8 key and re-pinned with setAgentURI.
  `npx @useopentab/cli verify agents` checks all seven against the chain.

`register-agents.ts --execute` refuses `.example`/`.invalid` hosts, because the badge step cannot
finish (`pending_hosting`) until the cards are served at the agent's public URL. Not shown on
testnet yet: an external team's `opentab init` sending its unsponsored owner calls from a real
Browser Wallet through the web app's `/init` page.
