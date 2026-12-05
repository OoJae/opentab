# CIS-8 namespaces `ccdtab:session-v1` and `ccdtab:attestor-v1`

Status: draft 0.3 (29 Nov 2026; 0.2 added agent card signatures, §9; 0.3 states what a revoked
seller key can still sign, §8). Companion to
`spec/ccd-tab-v1.md` (§1.2, §2.12, §3.5). Where the two disagree, `ccd-tab-v1.md` and the
`tab_bureau` code win.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119 and RFC 8174.

## 1. Scope

This document defines how OpenTab binds its ed25519 keys to Concordium accounts in the CIS-8
External Key Registry (testnet `<12801,0>`, contract `CIS-8`), and how verifiers resolve them.
It covers two namespaces:

| Namespace | Key holder | Signs | Verified by |
|---|---|---|---|
| `ccdtab:session-v1` | buyer and seller session keys | `hello` / `accept`, `TabAgreementV1`, `VoucherV1`, `ReceiptV1`, `CloseVoucherV1`, `CloseAckV1`, `ReportV1`, `LimitV1`; its agent's A2A card (§9) | `tab_bureau`, buyers, sellers; card readers |
| `ccdtab:attestor-v1` | the consent attestor | `ConsentAttestationV1`; the operator agent's A2A card (§9) | `tab_bureau` (by its allow-list), auditors; card readers |

The suffix `-v1` names this profile. A change to the key type, the proof scheme or the key id
rules MUST use a new namespace; bindings under an old namespace keep their meaning.

## 2. Key id

A key is identified by its CIS-8 `ExternalKeyId` (`ccd-tab-v1.md` §1):

```
ExternalKeyId ::= namespace: String      u32 length, then UTF-8
                  key_type: String       u32 length, then UTF-8
                  public_key: Bytestring u32 length, then raw bytes
```

For both namespaces:

- `namespace` MUST be exactly `ccdtab:session-v1` or `ccdtab:attestor-v1` (ASCII, case-sensitive);
- `key_type` MUST be exactly `ed25519`;
- `public_key` MUST be exactly 32 bytes, the RFC 8032 encoding of the public key.

A session key id serializes to 68 bytes, an attestor key id to 69. Any other value is not an
OpenTab key id, and verifiers MUST treat it as unbound.

JSON messages carry a session key as 64 lowercase hex digits of `public_key` (the handshake's
`iss.sessionKey`). The namespace and key type are implied. A receiver MUST rebuild the full
`ExternalKeyId` before verifying a signature or looking the key up.

`LineTermsV1.session_key_hash` is `SHA-256(serialize(ExternalKeyId))` of the buyer session key.

## 3. Proof scheme

Registrations under these namespaces MUST use the CIS-8 proof scheme `solana-ed25519`. Despite
its name, the scheme is a plain RFC 8032 ed25519 signature by the bound key over the CIS-8
canonical message, with no Solana-specific prefix, hashing or encoding. It therefore works for
any ed25519 key:

```
canonical ::= "CIS-8/v1/canonical"            18 ASCII bytes, no length prefix
              concordium_account: 32 bytes    the account sending registerExternalKey
              contract: u64 index ‖ u64 subindex
              genesis_hash: 32 bytes
              external_namespace: String      the key id's own namespace
              external_key: ExternalKeyId
              proof_scheme: String            "solana-ed25519"
```

The message names the account, the registry instance and the chain, so a proof binds one key to
one account in one registry and cannot be replayed to another account, instance or network.
The registry checks the proof when the key is registered; later verifiers rely on that and do
not re-check it.

## 4. Binding

The owner account binds a key with
`registerExternalKey { external_key, proof: { scheme: "solana-ed25519", signature }, metadata }`.

| Key | Owner account | Pinned by |
|---|---|---|
| buyer session key | the owner of the buyer agent (the human who opens the line) | `openLine`, through `session_key_hash` |
| seller session key | the owner of the seller agent | `registerSeller` |
| attestor key | the attestor's operator | the bureau admin's `attestors` allow-list |

Requirements:

- A key MUST be generated for one namespace and one role, and MUST NOT be bound under both
  namespaces. The contract refuses attestor-namespace ids wherever it expects a session key.
- A key MUST NOT sign anything except the domain-tagged messages of `ccd-tab-v1.md` §2 and §5,
  the canonical message of §3 for its own owner account, and the JWS signing input of its own
  agent's A2A card (§9), which keyd builds itself under a fixed protected header. That input starts
  with `eyJ`, so it is never one of the other messages, whose first bytes are `CCD-TAB/v1/` or
  `CIS-8/v1/canonical`.
- Registrants MUST NOT bind a small-order point. Off-chain verifiers SHOULD verify signatures
  under strict RFC 8032 rules, which reject such keys; the contract uses ZIP-215 rules through
  the Concordium host function, which accept a superset.
- `metadata` is informational. Registrants MAY set `agent` to the CIS-8004 badge of the agent the
  key serves. Verifiers MUST NOT use metadata in any decision.

## 5. Lookups by exact key id

Verifiers resolve a key only with `ownerOfKey(ExternalKeyId)`, passing the exact key id of §2.
They MUST NOT look a key up by a bare public key, by a prefix, or under another namespace.

The registry may answer with a registration whose `external_key` is a canonical form of the
queried key, and it answers with Revoked registrations too. A verifier MUST therefore check the
answer as in §6, and MUST NOT treat "a registration exists" as "the key is valid".

## 6. The displacement check

A key `K` is valid for an owner account `O` if and only if all of these hold:

1. `ownerOfKey(K)` returns a registration `R`;
2. `R.status` is Active;
3. `R.owner` equals `O`, byte for byte;
4. `R.external_key` equals `K`, byte for byte;
5. `K` is a session key id as defined in §2 (namespace `ccdtab:session-v1`, key type `ed25519`,
   32 bytes).

Otherwise `K` is revoked, unbound or displaced, and the operation fails (`KeyNotBound` in the
contract, `KeyRevokedOrDisplaced` from `check_spend`, `key_revoked_or_displaced` or
`seller_key_not_bound` in the handshake).

Condition 3 is what makes this a displacement check. After a key is revoked, whoever holds its
private key may be able to bind it to another account. A check that only asked whether `K` is
registered would then accept `K` for the original owner's line.

The check runs:

- in `openLine`, on the buyer key against the line owner;
- in `openTab`, on the buyer key against the line owner and on the seller key against the
  seller owner;
- in `check_spend`, on the buyer key against the line owner;
- in the handshake, on the buyer key by the seller and on the seller key by the buyer.

## 7. Rotation

- **Seller key.** Bind the new key, then call `registerSeller` again with it. The new record
  replaces the old one. For existing tabs, the contract verifies close acks and default reports
  with the seller's current key while the seller record keeps the tab's owner, and with the key
  snapshotted at `openTab` otherwise. Agreements signed with the old key but not yet opened fail
  at `openTab`. Revoke the old key once no handshake that used it is in flight.
- **Buyer key.** A line pins its session key for its whole life. To rotate, open a new line with
  the new key (new `LineTermsV1`, new consent), move new tabs to it, settle and close the old
  line's tabs, then revoke the old key.
- **Attestor key.** Bind the new key under `ccdtab:attestor-v1`, have the admin add it with
  `setAllowLists`, remove the old key from the allow-list, then revoke it in CIS-8.

## 8. Revocation

The owner revokes a key with `revoke(identifier: ExternalKeyId)`. Revocation is the owner's
brake for a leaked key, with these effects:

- **Buyer session key.** No new tabs open (`openTab` fails the displacement check), sellers refuse
  new credit (`check_spend` answers `NoGo(KeyRevokedOrDisplaced)`) and new handshakes. Vouchers
  signed before the revocation remain valid evidence: `reportDefault` verifies them against the
  key pinned in the line, not against CIS-8. The debt a report can prove stays capped at the
  tab's settled total plus its limit.
- **Seller session key.** No new tabs open with that seller. The seller refuses handshakes itself,
  and buyers that check the binding refuse its accepts. A revocation alone does not stop the key
  on tabs that are already open: the deployed contract (module `1d75944d…`) checks the seller side
  of `raiseLimit`, `ReportV1` and `CloseAckV1` against the key pinned in the seller record, and
  reads no registry for them. Until the seller registers again, whoever holds the revoked key can
  raise every open tab of that seller as far as the seller policy, `per_seller_max` and the line's
  headroom allow (which also raises the provable cap), authorize relayed default reports (the
  evidence must still be the buyer's vouchers) and acknowledge closes. A seller whose key leaked
  MUST therefore bind a new key and call `registerSeller` with it (§7) right away, not only revoke
  the old one; from that call on, every open tab of the seller checks the new key. A later module
  should also read the seller key's registration wherever the seller side signs (`ccd-tab-v1.md`
  §3.12).
- **Attestor key.** The contract authorizes attestors by its allow-list only, so the admin MUST
  also remove the key there. The CIS-8 revocation publishes when the operator stopped vouching
  for the key, which lets auditors flag lines attested after that time.

## 9. Agent card signatures

An agent signs its A2A v1.0 Agent Card with the key its owner bound here: a buyer or seller agent
with its `ccdtab:session-v1` session key, the operator (Bureau) agent with its `ccdtab:attestor-v1`
attestor key. The signature is an A2A `AgentCardSignature`, a JWS with `alg` `EdDSA`; its format,
payload and the order of the checks are in `ccd-tab-v1.md` §2.12. This section says how its key is
named and found.

**kid.** The protected header's `kid` names the key in this registry exactly:

```
kid ::= "urn:ccd-tab:cis8:" chain ":" index "." subindex ":" hex(serialize(ExternalKeyId))
```

- `chain` is the CAIP-2 chain id, `ccd:` followed by the first 16 bytes of the genesis hash in
  lowercase hex (testnet `ccd:4221332d34e1694168c2a0c0b3fd0f27`);
- `index.subindex` is the CIS-8 instance, written as the badge's `contracts.cis8` writes it
  (testnet `12801.0`);
- the last part is the lowercase hex of the key id of §2 as `ownerOfKey` takes it: 68 bytes for a
  session key, 69 for an attestor key.

The kid is the key id itself, not a pointer to one: a verifier needs no other lookup to know which
key to resolve, and a kid cannot name a key that differs from the one it carries.

A signature whose kid is not of this form names no key here. An OpenTab verifier reports it as
foreign and neither checks it nor holds it against the card (`ccd-tab-v1.md` §2.12).

**Resolution.** A verifier that holds a card with such a signature:

1. parses the kid, and refuses it unless `chain` and the instance are the ones it trusts (it never
   reads a registry the card names);
2. refuses a key that is not an OpenTab key id of §2 (either namespace, `ed25519`, 32 bytes);
3. verifies the signature with the public key from the kid, under strict RFC 8032 rules;
4. reads `ownerOfKey(ExternalKeyId)` and applies the displacement check of §6 with `O` = the agent's
   owner as CIS-8004 `agentOf` gives it now: the registration is Active, owned by `O` byte for byte,
   and holds exactly the kid's key id. Condition 5 of §6 (a session key) becomes: a key of either
   namespace of §2.

It reads step 4 for the signatures that pass step 3, in order and once per key, until one binding
stands, and for at most 4 keys. A key that fails step 4 is unbound, revoked, another account's or
displaced, and the signature does not stand. As in §6, condition 3 is what matters after a revocation: whoever holds a revoked key's
secret can bind it to another account, and such a signature names the wrong owner. A failed read is
not a failed check: the card is unchecked until CIS-8 can be read.

**Who signs.** keyd signs (`signCard`) only an OpenTab agent card for its own network and bureau
whose ccd-tab/v1 extension names the agent role the key serves: a buyer key a buyer's card, a seller
key a seller's, the production attestor key the operator's. The CI attestor key signs no card.
`scripts/testnet/render-cards.ts` renders OpenTab's agents' signed cards with the same keyd key
directory `register-agents.ts` bound, and checks each through steps 1 to 4 before the card is pinned.

**Rotation and revocation.** A new key signs a new card, pinned with `setAgentURI`; a card MAY carry
the old and the new signature while both keys are bound (one valid signature suffices). Revoking the
key (§8) makes every card it signed fail step 4, so the owner re-signs and re-pins with the new key.

## 10. Example (informative, TEST-ONLY key)

The seed is `SHA-256("opentab TEST-ONLY seed: buyer session key")` and is public, so anyone can
sign with it. The owner account is `SHA-256("opentab test bytes: buyer owner account")`. Testnet
CIS-8 `<12801,0>`.

```
public_key        f2b3c74cd9c384cad85813c03eb454e99503d6c93132f71df28ceb1d33e35ef2
ExternalKeyId     11000000 6363647461623a73657373696f6e2d7631
                  07000000 65643235353139
                  20000000 f2b3c74cd9c384cad85813c03eb454e99503d6c93132f71df28ceb1d33e35ef2
session_key_hash  15dfda14a2a65ce1f72fca1f87d63f79a40622c3cb8e3f6d4311e7648bb7592b
owner account     ccefb98b2c625dae28328786f1e13d72db045b3a84e5a58989a2d47bb2fe56c8
canonical (205 B) 4349532d382f76312f63616e6f6e6963616c
                  ccefb98b2c625dae28328786f1e13d72db045b3a84e5a58989a2d47bb2fe56c8
                  0132000000000000 0000000000000000
                  4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796
                  11000000 6363647461623a73657373696f6e2d7631
                  11000000 6363647461623a73657373696f6e2d7631
                  07000000 65643235353139
                  20000000 f2b3c74cd9c384cad85813c03eb454e99503d6c93132f71df28ceb1d33e35ef2
                  0e000000 736f6c616e612d65643235353139
proof signature   f6df837983907f4cd4e40b7c62da8229e997fdd3cf93ef37817268da3921211a
                  9ed0531e991b2ecd32783d9c070cd78d8bf6c84da9dbc2210ab1286cf0d09904
```

## 11. Implementations

- `@opentab/codec`: `SESSION_KEY_NAMESPACE`, `ATTESTOR_KEY_NAMESPACE`, `KEY_TYPE_ED25519`,
  `PROOF_SCHEME_SOLANA_ED25519`, `ed25519KeyId`, `sessionKeyHash`, `cis8CanonicalMessage`,
  `isKeyBoundTo`.
- `tab_bureau`: `ExternalKeyId::session_ed25519` and `key_valid_for`.
- `@opentab/handshake`: `sessionPublicKey` and `keyBoundTo`; the card source checks a card's
  signature (§9).
- Card signatures (§9): `@opentab/codec` (`cardKid`, `parseCardKid`, `a2aCardPayload`,
  `cardSigningInput`), keyd (`signCard`), `@opentab/registry` (`verifyCardSignature`,
  `checkCardSignatures`, `signerBindingProblem`).
