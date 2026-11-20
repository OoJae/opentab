# @opentab/drp

DRP-1: a complaint pack for a competent Authority when skipping tabs looks like malpractice across
accounts. It is not a debt-collection tool. A pack is built only from public Concordium testnet
data, salted value by value with a keyed hash, committed to one Merkle root, anchored with
RegisterData (`"OTDRP1" ‖ root`), and delivered only to the claimant seller.

Identity disclosure is not part of this package and cannot happen on testnet: it needs an
Authority, a court order in the Privacy Guardians' jurisdiction, two of three Privacy Guardians and
the identity provider. A labelled LOCAL SIMULATION of that step is planned separately.

## What a pack contains

| Section | From |
|---|---|
| `claimant` | `sellerOf(claimantSellerToken)`: owner, wallet, pinned session key |
| `defaults[]` | per tab: `tabOf` (limit, settled, reported, status, cycle, grace, agreement hash) and `lineOf` (buyer token, owner, standing key, tier, terms hash), plus each `DefaultReported` transaction the case names (finalized, logged by the bureau, naming that tab: tx hash, block, time, evidence hash) |
| `subjects[]` | per line owner: `getAccountInfo` credential evidence (credential id, identity provider, policy `createdAt`/`validTo`, revocation threshold, each AR's `encIdCredPubShare`), the lines, and each buyer agent's current `agentOf` owner and status |
| `pattern` | unpaid defaults, distinct owner accounts, standing keys (and subject keys shared across accounts), identity providers, unpaid microCCD, first and last report |
| `legalBasis[]` | the checklist below; `readyForAuthority` is true when no required item is `not_met` |
| `integrity` | leaf count, root, anchor payload and (once sent) the anchor transaction |

Legal-basis checklist (a checklist, not a legal opinion): `proven_default`, `claimant_is_seller`,
`still_unpaid`, `pattern_across_accounts` (at least 2 distinct owner accounts, configurable upwards
only), `terms_signed` (all required, computed); `identity_backed`, `credential_policies_current`
(informational, computed); `authority_route`, `good_faith` (required, `claimant_to_confirm`).

### Salting and the root

Every scalar of the pack body becomes one leaf:
`HMAC-SHA256(key, "OTDRP1/leaf" ‖ string(JSON Pointer) ‖ string(JCS(value)))` (codec u32-prefixed
UTF-8), ordered by path, in a SHA-256 tree with `0x00`/`0x01` node prefixes (an odd node is carried
up). The 32-byte key is fresh per pack and goes to the claimant with the pack. Without it the
anchored root says nothing, although account addresses are enumerable; with it anyone can recompute
the root, and any changed, added, removed or reordered value changes it.

## Claimant-only route

`createDrpHandler(opts)` returns a WHATWG `(Request) => Promise<Response>` (the Bureau agent mounts
it at `POST /v1/drp/packs` and behind its `drp-build` A2A skill).

```
POST <route>
content-type: application/json
CCD-TAB-DRP: <hex(DrpRequestV1)>.<hex(ed25519 signature)>

{ "format": "DRP-1/case", "claimantSellerToken": "12",
  "defaults": [{ "tabId": "7", "reportTx": "<64 hex>" }, ...] }       (1..32 reports, at most 16 KiB)

DrpRequestV1 ::= "CCD-TAB/v1/drp" ‖ genesis: Hash ‖ bureau: ContractAddress ‖ seller_token: u64
                 ‖ body_hash: Hash (H of the exact body bytes) ‖ nonce: [u8;16] ‖ issued_at: Timestamp
```

The signature must verify against the `ccdtab:session-v1` key `sellerOf(seller_token)` pins;
`|now - issued_at| <= 60 s`; each nonce is accepted once. A server keeps nonces in a
`SqliteNonceStore` (`node:sqlite`, one file, WAL with `synchronous = FULL`, created owner-only): each
accepted nonce is on disk before the pack is built and stays until 120 s after acceptance, so a
request accepted just before a restart is still `409 replayed` just after it. `createDrpHandler`
defaults to `MemoryNonceStore`, which a restart forgets; it is for tests and one-off use only. The case must name the signing seller and
only its own tabs. Answers: `200 { pack, key, anchored }` (`cache-control: no-store`); `401
unauthorized` (missing, malformed, expired, wrong key, unknown seller); `409 replayed`; `403
claimant_mismatch` / `not_claimant_tab`; `400 invalid_case`; `422 unknown_seller`, `unknown_tab`,
`unknown_line`, `report_not_found`, `no_malpractice_pattern` (the checklist statuses only, no pack);
`413`, `415`, `405`, `429`; `503 chain_unavailable`. `DrpRequestV1` is a proposed addition to spec §2,
like `TabStatusRequestV1`; no other ccd-tab/v1 tag is a prefix of its tag or has it as a prefix.

Logs carry only error codes, counts and the keyed root: never an account, credential id, AR share,
standing key, tab id or case content (tested).

## API

```ts
import { buildPack, createDrpHandler, GrpcAnchorSigner, GrpcDrpChain, parseCase, SqliteNonceStore, verifyPack } from '@opentab/drp';

const chain = new GrpcDrpChain(createTestnetGrpcClient(), { bureau });       // read-only
const { pack, bytes, root } = await buildPack(parseCase(caseJson), { chain, key, bureau });
const result = await verifyPack(bytes, key, { expectedRoot: root, anchors: chain });
const nonces = new SqliteNonceStore({ path: '/data/drp-nonces.sqlite' });          // survives restarts
const handler = createDrpHandler({ chain, bureau, nonces, anchor: new GrpcAnchorSigner(grpc, anchorAccount) });
```

Also exported: the zod schemas (`CaseSchema`, `DrpPackSchema`, ...), `packFields`, `leafHash`,
`merkleRoot`, `commitBody`, `legalChecklist`, `anchorPayload`, `anchorPack`, `withAnchor`,
`encodeDrpRequestV1` / `decodeDrpRequestV1`, `encodeDrpAuthHeader` / `parseDrpAuthHeader`,
`authorizeDrpRequest`, `MemoryNonceStore`, `SqliteNonceStore`, `runCli`. Ports: `DrpChain`, `AnchorReader`,
`AnchorSigner`.

## CLI

```sh
drp build <case.json> --out <pack.json> --key-out <key.hex> [--min-accounts <n>]
drp verify <root> --pack <pack.json> --key <key.hex> [--check-anchor] [--anchor-sender <address>]
# from the repo: pnpm --dir services/drp drp build ...
```

`build` reads testnet only and never overwrites a file; the key file is owner-only. Standard
output is a summary without personal data (root, counts, readiness, anchor payload). `verify` exits
0 when the pack matches the root and key (and, with `--check-anchor`, a finalized RegisterData of
exactly the payload), 1 otherwise, 2 for usage errors.

## Configuration

`BUREAU` (`<index,subindex>`, default `<13064,0>`), `GRPC_HOST`, `GRPC_PORT` (testnet defaults).

## Run

```sh
rtk proxy pnpm --dir services/drp exec vitest run
pnpm --dir services/drp typecheck
```

## Mocked vs live

Tests use a fake chain (TEST ONLY accounts and keys derived from public labels), fake web-sdk
responses for the gRPC adapters and a temp directory for the CLI and the SQLite nonce store (a
restart is simulated by closing and reopening the file). Live use needs only testnet reads.

## Needs testnet

- `GrpcDrpChain` against the deployed bureau: real `DefaultReported` transactions (Lapse-1's drill
  produces the first) and real `getAccountInfo` evidence.
- `GrpcAnchorSigner`: one RegisterData from a funded anchor account (not executed; no signer is
  wired in the Bureau yet).
- The claimant's seller key signing `DrpRequestV1` needs a typed `signDrpRequest` in keyd (seller
  keys sign typed messages only).
