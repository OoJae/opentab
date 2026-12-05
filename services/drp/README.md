# @opentab/drp

DRP-1: a complaint pack for a competent Authority when skipping tabs looks like malpractice across
accounts. It is not a debt-collection tool. A pack is built only from public Concordium testnet
data, salted value by value with a keyed hash, committed to one Merkle root, anchored with
RegisterData (`"OTDRP1" ‖ root`), and delivered only to the claimant seller.

Identity disclosure is not part of this package and cannot happen on testnet: it needs an
Authority, a court order in the Privacy Guardians' jurisdiction, two of three Privacy Guardians and
the identity provider. [`sim/pg-offline`](../../sim/pg-offline) is a labelled LOCAL SIMULATION of
that step on keys it generates: it reads a pack as the Authority's request
(`test/pgSimFixture.test.ts` keeps its fixture pack in step with this package).

## What a pack contains

| Section | From |
|---|---|
| `claimant` | `sellerOf(claimantSellerToken)`: owner, wallet, pinned session key |
| `defaults[]` | per tab: `tabOf` (limit, settled, reported, status, cycle, grace, agreement hash) and `lineOf` (buyer token, owner, standing key, tier, terms hash, and `ci`: the line was opened with the flagged CI attestor), plus each `DefaultReported` transaction the case names (finalized, logged by the bureau, naming that tab: tx hash, block, time, evidence hash) |
| `subjects[]` | per line owner: `getAccountInfo` credential evidence (credential id, identity provider, policy `createdAt`/`validTo`, revocation threshold, each AR's `encIdCredPubShare`), the lines, and each buyer agent's current `agentOf` owner and status |
| `pattern` | unpaid defaults, distinct owner accounts, standing keys (and subject keys shared across accounts), identity providers, unpaid microCCD, first and last report |
| `legalBasis[]` | the checklist below; `readyForAuthority` is true when no required item is `not_met` |
| `integrity` | leaf count, root, anchor payload and (once sent) the anchor transaction |

Legal-basis checklist (a checklist, not a legal opinion): `proven_default`, `claimant_is_seller`,
`still_unpaid`, `pattern_across_accounts` (at least 2 distinct owner accounts, configurable upwards
only), `terms_signed` (all required, computed); `identity_backed`, `credential_policies_current`,
`no_ci_lines` (informational, computed); `authority_route`, `good_faith` (required,
`claimant_to_confirm`).

Only a tab that is still `Defaulted` on chain counts as unpaid. A default the admin resolved after
review (`resolveDefault`: the tab is Active again with its reported total unsettled), a tab settled
up to its reported total, and a tab closed after either have `unpaid` 0. They stay out of `pattern`,
and `still_unpaid` is `not_met` with each one named (settled, resolved without payment, or closed),
so the pack is not ready for an Authority until the case drops them.

`no_ci_lines` is `not_met` when any default is on a CI line, with the count in its detail: such a
pack is a CI exercise between test identities, not a case for an Authority. It is informational so
that the CI exercise still produces a pack; the `ci` flag of each default is part of the root.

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
accepted nonce is on disk before the pack is built and stays until its request can no longer be
fresh (`issued_at + 60 s`), and at least 120 s after acceptance, so a request accepted just before a
restart is still `409 replayed` just after it. `createDrpHandler`
defaults to `MemoryNonceStore`, which a restart forgets; it is for tests and one-off use only. The case must name the signing seller and
only its own tabs. Answers: `200 { pack, key, anchored }` (`cache-control: no-store`); `401
unauthorized` (missing, malformed, expired, wrong key, unknown seller); `409 replayed`; `403
claimant_mismatch` / `not_claimant_tab`; `400 invalid_case`; `422 unknown_seller`, `unknown_tab`,
`unknown_line`, `report_not_found`, `no_malpractice_pattern` (the checklist statuses only, no pack);
`413`, `415`, `405`, `429`; `503 chain_unavailable`. `DrpRequestV1` is specified in spec §2.11
([`spec/ccd-tab-v1.md`](../../spec/ccd-tab-v1.md), draft 0.4), with the golden vector
`spec/vectors/offchain/DrpRequestV1.json`; no other ccd-tab/v1 tag is a prefix of its tag or has it
as a prefix.

Logs carry only error codes, counts and the keyed root: never an account, credential id, AR share,
standing key, tab id or case content (tested).

## Claimant side

`requestDrpPack({ url, case, signer, bureau })` is the claimant seller's request to that route
(`src/claimant.ts`). It sends the RFC 8785 bytes of the case as the body, has `signer` sign a
`DrpRequestV1` over them with a fresh random nonce, and checks the answer before returning it: the
pack must verify against the key it came with, answer this case (`caseHash`) and claimant, and its
`anchored` flag must match its anchor transaction. The signer is a port with keyd's shape:
`new KeydClient({ socketPath }).seller(<key name>)` signs with `signDrpRequest`, for seller keys
only, so the seller key stays in keyd. A refusal comes back as `DrpClaimantError` with the route's
code and status (`unauthorized`, `replayed`, `no_malpractice_pattern`, ...), or `invalid_case`
(nothing signed or sent), `route_unreachable`, `invalid_response` or `invalid_pack`.

```ts
import { KeydClient } from '@opentab/keyd';
const keyd = new KeydClient({ socketPath });
const { pack, key, root, anchored } = await requestDrpPack({
  url: 'https://bureau.<domain>/v1/drp/packs',
  case: caseJson,
  signer: keyd.seller('<seller key name>'),
  bureau,
});
```

The golden path's `drp` leg (`e2e/testnet`) runs it live against a local Bureau. This package has no
`drp request` command: services/drp does not depend on keyd (keyd's tests depend on it).

## API

```ts
import { buildPack, createDrpHandler, GrpcAnchorSigner, GrpcDrpChain, parseCase, SqliteNonceStore, verifyPack } from '@opentab/drp';

const chain = new GrpcDrpChain(createTestnetGrpcClient(), { bureau });       // read-only
const { pack, bytes, root } = await buildPack(parseCase(caseJson), { chain, key, bureau });
const result = await verifyPack(bytes, key, { expectedRoot: root, anchors: chain });
const nonces = new SqliteNonceStore({ path: '/data/drp-nonces.sqlite' });          // survives restarts
const handler = createDrpHandler({ chain, bureau, nonces, anchor: new GrpcAnchorSigner(grpc, anchorAccount) });
```

Also exported: `requestDrpPack`, `DrpClaimantError`, the zod schemas (`CaseSchema`, `DrpPackSchema`, ...), `packFields`, `leafHash`,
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
pnpm --dir services/drp test
pnpm --dir services/drp typecheck
```

## Mocked vs live

Tests use a fake chain (TEST ONLY: accounts and keys derived from public labels, and a bureau index
and agent token ids above 9 × 10^18 that no real contract or agent can have), fake web-sdk
responses for the gRPC adapters and a temp directory for the CLI and the SQLite nonce store (a
restart is simulated by closing and reopening the file). Live use needs only testnet reads.

## Proven on testnet (CI)

The golden path's `drp` leg (`e2e/testnet`, run
[`2026-11-20-golden-path-extended-082242Z`](../../e2e/runs/2026-11-20-golden-path-extended-082242Z.md))
ran the whole route once, CI-labelled, between team test identities: seller 1 (token 1311) signed
its `DrpRequestV1` in keyd and called `requestDrpPack`; a local Bureau built the pack with
`GrpcDrpChain` from two real `DefaultReported` transactions by two owner accounts (CI_OWNER and
CI_OWNER2) and their `getAccountInfo` evidence, and anchored root `18331bee…259a` with
`GrpcAnchorSigner` from ANCHOR
([`487719b4…36fc`](https://ccdexplorer.io/testnet/transaction/487719b482271ade03f92cddd6b1ba3baf5b33014278ccd7d32a9a3dc66436fc));
`drp verify --check-anchor --anchor-sender <ANCHOR>` passed. Both defaults were cured in the same run.

## Hosted

The Railway topology runs the route in the Bureau agent (`agents/bureau`) with a durable
`SqliteNonceStore` (`DRP_NONCE_DB=/data/drp-nonces.sqlite`) and anchors each pack root from its own
account, ANCHOR_DRP (`DRP_ANCHOR_ACCOUNT`, key file `SECRET_FILE__DRP_ANCHOR_KEY_FILE`; see
`infra/railway/README.md`). The only anchored pack recorded in `e2e/runs/` is the CI run above,
which used a local Bureau.
