/**
 * CIS-8004 (Agent Registry) and CIS-8 (External Key Registry) wire types and signed
 * messages, as deployed on testnet (CIS-8004 <12802,0> module 0e5747…, CIS-8 <12801,0>
 * module 3236c1…).
 *
 * Checked against the live chain (see test/fixtures/testnet-registry.json):
 *  - the CIS-8 canonical message: real `registerExternalKey` proofs verify over our bytes;
 *  - the 162-byte setAgentWallet message: a real wallet signature verifies over our bytes;
 *  - `agentOf`, `getAgentWalletNonce`, `ownerOfKey` and `CIS-8.view` results decode strictly.
 *
 * The live CIS-8004 module differs from cis-8004.rst, and this module follows the live one:
 *   1. `agentOf` returns `Option<AgentView>` (the .rst says a bare AgentView);
 *   2. `AgentView` ends with `on_chain_metadata: u32 count × (key: String, value: Bytestring)`;
 *   3. `getAgentWalletNonce` returns `Option<u64>` (the .rst says a raw u64);
 *   4. the `setAgentWallet` signature parameter is a u32-length byte list holding the
 *      serialized AccountSignatures.
 */
import type { ContractAddress } from './address.js';
import { CodecError, Reader, Writer } from './bytes.js';
import {
  accountAddress,
  agentTokenId,
  bytestring,
  contractAddressCodec,
  decodeWith,
  defineMessage,
  type ExternalKeyId,
  encodeExternalKeyId,
  encodeWith,
  externalKeyId,
  hash,
  type MessageCodec,
  option,
  string,
  struct,
  timestamp,
  u8Enum,
  u64,
  vec,
} from './codec.js';
import {
  KEY_TYPE_ED25519,
  SESSION_KEY_NAMESPACE,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  testnetGenesis,
} from './constants.js';
import { ed25519Sign, ed25519Verify, type VerifyOptions } from './crypto.js';

// ---------------------------------------------------------------------------
// ExternalKeyId helpers

/** The CIS-8 ExternalKeyId of an OpenTab ed25519 key (session keys by default). */
export function ed25519KeyId(publicKey: Uint8Array, namespace: string = SESSION_KEY_NAMESPACE): ExternalKeyId {
  if (publicKey.length !== 32) throw new CodecError('ed25519 public key must be 32 bytes');
  return { namespace, keyType: KEY_TYPE_ED25519, publicKey };
}

export function externalKeyIdEqual(a: ExternalKeyId, b: ExternalKeyId): boolean {
  const ea = encodeExternalKeyId(a);
  const eb = encodeExternalKeyId(b);
  return ea.length === eb.length && ea.every((x, i) => x === eb[i]);
}

// ---------------------------------------------------------------------------
// CIS-8004 types

/** `ExternalReference ::= contract_address, kind` where kind 0 = Cis8(ExternalKeyId). */
export interface ExternalReference {
  contract: ContractAddress;
  kind: 'Cis8';
  key: ExternalKeyId;
}

/** Byte-identical to `contract ‖ 0 ‖ ExternalKeyId`: Cis8 is the only kind (tag 0). */
export const externalReference = struct<ExternalReference>('ExternalReference', [
  ['contract', contractAddressCodec],
  ['kind', u8Enum('ExternalRefKind', ['Cis8'] as const)],
  ['key', externalKeyId],
]);

export interface AgentMetadataEntry {
  key: string;
  value: Uint8Array;
}

export const agentMetadataEntry = struct<AgentMetadataEntry>('MetadataEntry', [
  ['key', string],
  ['value', bytestring],
]);

export type AgentStatus = 'Active' | 'Revoked';

export interface AgentView {
  tokenId: bigint;
  ownerAccount: Uint8Array;
  agentUri: string | null;
  metadataHash: Uint8Array | null;
  externalReference: ExternalReference | null;
  agentWallet: Uint8Array | null;
  status: AgentStatus;
  registeredAt: bigint;
  revokedAt: bigint | null;
  revocationReason: string | null;
  /** Live module only (not in cis-8004.rst). */
  onChainMetadata: AgentMetadataEntry[];
}

export const agentView = struct<AgentView>('AgentView', [
  ['tokenId', agentTokenId],
  ['ownerAccount', accountAddress],
  ['agentUri', option(string)],
  ['metadataHash', option(hash)],
  ['externalReference', option(externalReference)],
  ['agentWallet', option(accountAddress)],
  ['status', u8Enum('AgentStatus', ['Active', 'Revoked'] as const)],
  ['registeredAt', timestamp],
  ['revokedAt', option(timestamp)],
  ['revocationReason', option(string)],
  ['onChainMetadata', vec(agentMetadataEntry, 4)],
]);

/** `agentOf` / `getAgentWallet` / `getAgentWalletNonce` parameter: the AgentTokenId (9 bytes). */
export const encodeAgentOfParams = (tokenId: bigint): Uint8Array => encodeWith(agentTokenId, tokenId, 'token_id');

/**
 * Live `agentOf` result: `Option<AgentView>`, parsed strictly (trailing bytes throw). Pass the
 * token that was asked for as `expectedTokenId` to also reject a view of another token, as
 * tab_bureau's own parser does (it treats that as RegistryParse).
 */
export function decodeAgentOfResult(bytes: Uint8Array, expectedTokenId?: bigint): AgentView | null {
  const view = decodeWith(option(agentView), bytes, 'agentOf result');
  if (view !== null && expectedTokenId !== undefined && view.tokenId !== expectedTokenId) {
    throw new CodecError(`agentOf result is for token ${view.tokenId}, not ${expectedTokenId}`);
  }
  return view;
}
export const encodeAgentOfResult = (view: AgentView | null): Uint8Array =>
  encodeWith(option(agentView), view, 'agentOf result');

/** `getAgentWallet` result: `Option<AccountAddress>`. */
export const decodeAgentWalletResult = (bytes: Uint8Array): Uint8Array | null =>
  decodeWith(option(accountAddress), bytes, 'getAgentWallet result');

/** Live `getAgentWalletNonce` result: `Option<u64>`. */
export const decodeAgentWalletNonceResult = (bytes: Uint8Array): bigint | null =>
  decodeWith(option(u64), bytes, 'getAgentWalletNonce result');

// ---------------------------------------------------------------------------
// CIS-8 types

export interface Cis8MetadataEntry {
  key: string;
  value: string;
}

export const cis8MetadataEntry = struct<Cis8MetadataEntry>('MetadataEntry', [
  ['key', string],
  ['value', string],
]);

export type RegistrationStatus = 'Active' | 'Revoked';

export interface Registration {
  owner: Uint8Array;
  externalKey: ExternalKeyId;
  proofScheme: string;
  metadata: Cis8MetadataEntry[];
  status: RegistrationStatus;
  lastUpdated: bigint;
}

export const registration = struct<Registration>('Registration', [
  ['owner', accountAddress],
  ['externalKey', externalKeyId],
  ['proofScheme', string],
  ['metadata', vec(cis8MetadataEntry, 4)],
  ['status', u8Enum('RegistrationStatus', ['Active', 'Revoked'] as const)],
  ['lastUpdated', timestamp],
]);

/** `ownerOfKey` parameter: the ExternalKeyId. */
export const encodeOwnerOfKeyParams = (key: ExternalKeyId): Uint8Array => encodeExternalKeyId(key);

/** `ownerOfKey` result: `Option<Registration>`, parsed strictly. */
export const decodeOwnerOfKeyResult = (bytes: Uint8Array): Registration | null =>
  decodeWith(option(registration), bytes, 'ownerOfKey result');
export const encodeOwnerOfKeyResult = (reg: Registration | null): Uint8Array =>
  encodeWith(option(registration), reg, 'ownerOfKey result');

/**
 * The displacement check (spec §3.5): a key is valid for `owner` only if `ownerOfKey(key)`
 * returned an Active registration owned by `owner` whose external key is byte-identical
 * to the pinned ExternalKeyId.
 */
export function isKeyBoundTo(reg: Registration | null, owner: Uint8Array, pinned: ExternalKeyId): boolean {
  if (reg === null || reg.status !== 'Active') return false;
  if (reg.owner.length !== owner.length || !reg.owner.every((b, i) => b === owner[i])) return false;
  return externalKeyIdEqual(reg.externalKey, pinned);
}

export interface RegisterExternalKeyParams {
  externalKey: ExternalKeyId;
  proof: { scheme: string; signature: Uint8Array };
  metadata: Cis8MetadataEntry[];
}

export const registerExternalKeyParams = struct<RegisterExternalKeyParams>('RegisterExternalKeyParam', [
  ['externalKey', externalKeyId],
  [
    'proof',
    struct<{ scheme: string; signature: Uint8Array }>('Proof', [
      ['scheme', string],
      ['signature', bytestring],
    ]),
  ],
  ['metadata', vec(cis8MetadataEntry, 4)],
]);

export const encodeRegisterExternalKeyParams = (p: RegisterExternalKeyParams): Uint8Array =>
  encodeWith(registerExternalKeyParams, p, 'RegisterExternalKeyParam');
export const decodeRegisterExternalKeyParams = (b: Uint8Array): RegisterExternalKeyParams =>
  decodeWith(registerExternalKeyParams, b, 'RegisterExternalKeyParam');

// ---------------------------------------------------------------------------
// CIS-8 canonical signed message

export const CIS8_CANONICAL_TAG = 'CIS-8/v1/canonical';

/** All fields of the CIS-8 canonical signed message. */
export interface Cis8CanonicalMessage {
  /** The Concordium account that claims the key (the transaction sender). */
  account: Uint8Array;
  contract: ContractAddress;
  genesis: Uint8Array;
  externalNamespace: string;
  externalKey: ExternalKeyId;
  proofScheme: string;
}

/**
 * `"CIS-8/v1/canonical" ‖ concordium_account ‖ contract_address ‖ concordium_genesis_hash ‖
 *  external_namespace: String ‖ external_key: ExternalKeyId ‖ proof_scheme: String`.
 */
export const Cis8CanonicalMessageCodec: MessageCodec<Cis8CanonicalMessage> = defineMessage<Cis8CanonicalMessage>(
  'Cis8CanonicalMessage',
  CIS8_CANONICAL_TAG,
  [
    ['account', accountAddress],
    ['contract', contractAddressCodec],
    ['genesis', hash],
    ['externalNamespace', string],
    ['externalKey', externalKeyId],
    ['proofScheme', string],
  ],
);

export interface Cis8CanonicalInput {
  account: Uint8Array;
  externalKey: ExternalKeyId;
  proofScheme: string;
  /** Defaults to the testnet CIS-8 instance <12801,0>. */
  contract?: ContractAddress;
  /** Defaults to the testnet genesis hash. */
  genesis?: Uint8Array;
  /**
   * `external_namespace`. The live contract rebuilds the message from the
   * `registerExternalKey` parameter, so this is the key's own namespace (the default).
   */
  externalNamespace?: string;
}

function cis8Message(input: Cis8CanonicalInput): Cis8CanonicalMessage {
  return {
    account: input.account,
    contract: input.contract ?? TESTNET_CIS8,
    genesis: input.genesis ?? testnetGenesis(),
    externalNamespace: input.externalNamespace ?? input.externalKey.namespace,
    externalKey: input.externalKey,
    proofScheme: input.proofScheme,
  };
}

/**
 * The CIS-8 canonical bytes. Checked against real testnet `registerExternalKey` proofs.
 * For `solana-ed25519` / `fetch-ai-ed25519` the key signs these bytes directly.
 */
export function cis8CanonicalMessage(input: Cis8CanonicalInput): Uint8Array {
  return Cis8CanonicalMessageCodec.encode(cis8Message(input));
}

/** Raw ed25519 proof over the canonical bytes (`solana-ed25519`). */
export function signCis8Canonical(input: Cis8CanonicalInput, seed: Uint8Array): Uint8Array {
  return ed25519Sign(cis8CanonicalMessage(input), seed);
}

export function verifyCis8Canonical(
  input: Cis8CanonicalInput,
  signature: Uint8Array,
  options?: VerifyOptions,
): boolean {
  return ed25519Verify(signature, cis8CanonicalMessage(input), input.externalKey.publicKey, options);
}

// ---------------------------------------------------------------------------
// CIS-8004 setAgentWallet signed message (162 bytes)

export const SET_AGENT_WALLET_TAG = 'CIS-8004/v1/setAgentWallet';
export const SET_AGENT_WALLET_MESSAGE_LENGTH = 162;

/** All fields of the setAgentWallet signed message. */
export interface SetAgentWalletMessage {
  /** Raw u64 here, NOT the length-prefixed AgentTokenId form. */
  tokenId: bigint;
  /** Current CIS-2 owner of the token. */
  owner: Uint8Array;
  newWallet: Uint8Array;
  /** Read it from getAgentWalletNonce first. */
  walletSetNonce: bigint;
  deadline: bigint;
  contract: ContractAddress;
  genesis: Uint8Array;
}

/**
 * `"CIS-8004/v1/setAgentWallet" (26) ‖ token_id u64 (8) ‖ owner (32) ‖ new_wallet (32) ‖
 *  wallet_set_nonce u64 (8) ‖ deadline (8) ‖ contract_address (16) ‖ genesis_hash (32)` = 162 bytes.
 */
export const SetAgentWalletMessageCodec: MessageCodec<SetAgentWalletMessage> = defineMessage<SetAgentWalletMessage>(
  'SetAgentWalletMessage',
  SET_AGENT_WALLET_TAG,
  [
    ['tokenId', u64],
    ['owner', accountAddress],
    ['newWallet', accountAddress],
    ['walletSetNonce', u64],
    ['deadline', timestamp],
    ['contract', contractAddressCodec],
    ['genesis', hash],
  ],
);

export interface SetAgentWalletMessageInput {
  tokenId: bigint;
  owner: Uint8Array;
  newWallet: Uint8Array;
  walletSetNonce: bigint;
  deadline: bigint;
  /** Defaults to the testnet CIS-8004 instance <12802,0>. */
  contract?: ContractAddress;
  /** Defaults to the testnet genesis hash. */
  genesis?: Uint8Array;
}

/** The 162 bytes the new wallet's account key signs with raw ed25519 (no signMessage prefix). */
export function setAgentWalletMessage(input: SetAgentWalletMessageInput): Uint8Array {
  return SetAgentWalletMessageCodec.encode({
    tokenId: input.tokenId,
    owner: input.owner,
    newWallet: input.newWallet,
    walletSetNonce: input.walletSetNonce,
    deadline: input.deadline,
    contract: input.contract ?? TESTNET_CIS8004,
    genesis: input.genesis ?? testnetGenesis(),
  });
}

/** Parses the 162-byte message (for byte-for-byte cross-checks with MCP output). */
export function decodeSetAgentWalletMessage(bytes: Uint8Array): SetAgentWalletMessage {
  return SetAgentWalletMessageCodec.decode(bytes);
}

// ---------------------------------------------------------------------------
// AccountSignatures and the setAgentWallet parameter

export interface AccountKeySignature {
  credential: number;
  key: number;
  /** 64-byte ed25519 signature. */
  signature: Uint8Array;
}

/**
 * Concordium `AccountSignatures`: u8 credential count, then per credential (ascending)
 * its u8 index, a u8 key count and per key (ascending) its u8 index, the tag 0 (Ed25519)
 * and the 64-byte signature.
 */
export function encodeAccountSignatures(signatures: readonly AccountKeySignature[]): Uint8Array {
  const byCred = new Map<number, Map<number, Uint8Array>>();
  for (const s of signatures) {
    if (s.signature.length !== 64) throw new CodecError('account signature must be 64 bytes');
    const keys = byCred.get(s.credential) ?? new Map<number, Uint8Array>();
    if (keys.has(s.key)) throw new CodecError(`duplicate signature for credential ${s.credential} key ${s.key}`);
    keys.set(s.key, s.signature);
    byCred.set(s.credential, keys);
  }
  const w = new Writer();
  w.u8(byCred.size, 'credential count');
  for (const cred of [...byCred.keys()].sort((a, b) => a - b)) {
    const keys = byCred.get(cred)!;
    w.u8(cred, 'credential index').u8(keys.size, 'key count');
    for (const key of [...keys.keys()].sort((a, b) => a - b)) {
      w.u8(key, 'key index').u8(0).raw(keys.get(key)!);
    }
  }
  return w.toBytes();
}

/** `01 00 01 00 00 ‖ sig`: credential 0, key 0, Ed25519 (69 bytes). */
export function singleKeyAccountSignatures(signature: Uint8Array): Uint8Array {
  return encodeAccountSignatures([{ credential: 0, key: 0, signature }]);
}

export interface SetAgentWalletParams {
  tokenId: bigint;
  newWallet: Uint8Array;
  deadline: bigint;
  /** Serialized AccountSignatures (see {@link singleKeyAccountSignatures}). */
  signature: Uint8Array;
}

/**
 * Live schema: `token_id: AgentTokenId, new_wallet, deadline: Timestamp,
 * signature: List<u32, u8>` (the serialized AccountSignatures as a u32-length byte list).
 */
export const setAgentWalletParams = struct<SetAgentWalletParams>('SetAgentWalletParam', [
  ['tokenId', agentTokenId],
  ['newWallet', accountAddress],
  ['deadline', timestamp],
  ['signature', bytestring],
]);

export const encodeSetAgentWalletParams = (p: SetAgentWalletParams): Uint8Array =>
  encodeWith(setAgentWalletParams, p, 'SetAgentWalletParam');
export const decodeSetAgentWalletParams = (b: Uint8Array): SetAgentWalletParams =>
  decodeWith(setAgentWalletParams, b, 'SetAgentWalletParam');

/** Parses serialized AccountSignatures (Ed25519 entries only). */
export function decodeAccountSignatures(bytes: Uint8Array): AccountKeySignature[] {
  const r = new Reader(bytes);
  const out: AccountKeySignature[] = [];
  const creds = r.u8('credential count');
  for (let i = 0; i < creds; i++) {
    const credential = r.u8('credential index');
    const keys = r.u8('key count');
    for (let k = 0; k < keys; k++) {
      const key = r.u8('key index');
      const tag = r.u8('signature tag');
      if (tag !== 0) throw new CodecError(`unsupported account signature scheme tag ${tag}`);
      out.push({ credential, key, signature: r.raw(64, 'signature') });
    }
  }
  r.end('AccountSignatures');
  return out;
}
