/**
 * CIS-8004 Agent Registry (testnet `<12802,0>`, contract `CIS-8004`): parameter serialization and
 * strict parsers for the read entrypoints.
 *
 * The LIVE module differs from the CIS-8004 document in two ways (both confirmed against its
 * embedded schema in test/schema.test.ts and against recorded testnet responses):
 *
 * 1. `agentOf`, `getAgentWallet`, `getAgentWalletNonce` and `getMetadata` return an Option: tag 0
 *    when the agent (or key) does not exist, instead of rejecting with `AgentNotFound`.
 *    `getAgentWalletNonce` is `Option<u64>`, not a bare u64.
 * 2. `AgentView` ends with an extra field, `on_chain_metadata: u32 count, then
 *    (key: String, value: Bytestring)*`, after `revocation_reason`.
 *
 *   AgentView ::= token_id: AgentTokenId (u8 length 8, u64)
 *                 owner_account: AccountAddress
 *                 agent_uri: Option<String>
 *                 metadata_hash: Option<Hash>
 *                 external_reference: Option<ContractAddress ‖ (0: Cis8) ExternalKeyId>
 *                 agent_wallet: Option<AccountAddress>
 *                 status: u8 (0 Active, 1 Revoked)
 *                 registered_at: Timestamp
 *                 revoked_at: Option<Timestamp>
 *                 revocation_reason: Option<String>
 *                 on_chain_metadata: u32 count, (String, Bytestring)*
 */
import { accountToBase58, contractEquals } from './address.js';
import { ByteReader, ByteWriter, toHex, toU64 } from './bytes.js';
import { externalKeyIdEquals, readExternalKeyId, writeExternalKeyId, type ExternalKeyId } from './cis8.js';
import type { ContractAddr } from './constants.js';
import { RegistryParseError } from './errors.js';

export type AgentStatus = 'Active' | 'Revoked';

export interface ExternalReference {
  readonly contract: ContractAddr;
  readonly kind: 'Cis8';
  readonly key: ExternalKeyId;
}

export interface AgentMetadataEntry {
  readonly key: string;
  /** Raw value bytes, lowercase hex. */
  readonly value: string;
}

export interface AgentView {
  readonly tokenId: bigint;
  readonly ownerAccount: string;
  readonly agentUri: string | null;
  /** SHA-256 of the agent card bytes, lowercase hex. */
  readonly metadataHash: string | null;
  readonly externalReference: ExternalReference | null;
  readonly agentWallet: string | null;
  readonly status: AgentStatus;
  /** Milliseconds since the Unix epoch. */
  readonly registeredAt: bigint;
  readonly revokedAt: bigint | null;
  readonly revocationReason: string | null;
  readonly onChainMetadata: readonly AgentMetadataEntry[];
}

/** `AgentTokenId`: the byte 8, then the id as u64 little-endian (CIS-2 `TokenIdU64`). */
export function serializeAgentTokenId(tokenId: bigint | number | string): Uint8Array {
  return new ByteWriter().u8(8).u64(toU64(tokenId, 'token id')).finish();
}

/** Parameter of `getMetadata`: `AgentTokenId ‖ key: String`. */
export function serializeGetMetadataParam(tokenId: bigint | number | string, key: string): Uint8Array {
  return new ByteWriter().raw(serializeAgentTokenId(tokenId)).string(key).finish();
}

/** Parameter of `agentByExternalReference`: `ContractAddress ‖ 0 (Cis8) ‖ ExternalKeyId`. */
export function serializeExternalReference(ref: ExternalReference): Uint8Array {
  const w = new ByteWriter().u64(ref.contract.index).u64(ref.contract.subindex).u8(0);
  return writeExternalKeyId(w, ref.key).finish();
}

export function readAgentTokenId(r: ByteReader, field: string): bigint {
  const at = r.offset;
  const len = r.u8(`${field} length`);
  if (len !== 8) r.fail(`${field}: token id must be 8 bytes, got ${len}`, at);
  return r.u64(field);
}

function readStatus(r: ByteReader): AgentStatus {
  const at = r.offset;
  const tag = r.u8('status');
  if (tag === 0) return 'Active';
  if (tag === 1) return 'Revoked';
  return r.fail(`status: unknown tag ${tag}`, at);
}

function readExternalReference(r: ByteReader): ExternalReference {
  const contract = { index: r.u64('external_reference.contract.index'), subindex: r.u64('external_reference.contract.subindex') };
  const at = r.offset;
  const kind = r.u8('external_reference.kind');
  if (kind !== 0) r.fail(`external_reference.kind: unknown tag ${kind}`, at);
  return { contract, kind: 'Cis8', key: readExternalKeyId(r, 'external_reference.key') };
}

export function readAgentView(r: ByteReader): AgentView {
  const tokenId = readAgentTokenId(r, 'token_id');
  const ownerAccount = accountToBase58(r.bytes(32, 'owner_account'));
  const agentUri = r.option('agent_uri', () => r.string('agent_uri'));
  const metadataHash = r.option('metadata_hash', () => toHex(r.bytes(32, 'metadata_hash')));
  const externalReference = r.option('external_reference', () => readExternalReference(r));
  const agentWallet = r.option('agent_wallet', () => accountToBase58(r.bytes(32, 'agent_wallet')));
  const status = readStatus(r);
  const registeredAt = r.u64('registered_at');
  const revokedAt = r.option('revoked_at', () => r.u64('revoked_at'));
  const revocationReason = r.option('revocation_reason', () => r.string('revocation_reason'));
  const count = r.u32('on_chain_metadata count');
  const onChainMetadata: AgentMetadataEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (r.remaining < 8) r.fail(`on_chain_metadata[${i}]: truncated`);
    const key = r.string(`on_chain_metadata[${i}].key`);
    const value = toHex(r.bytestring(`on_chain_metadata[${i}].value`));
    onChainMetadata.push({ key, value });
  }
  return {
    tokenId,
    ownerAccount,
    agentUri,
    metadataHash,
    externalReference,
    agentWallet,
    status,
    registeredAt,
    revokedAt,
    revocationReason,
    onChainMetadata,
  };
}

/**
 * Parse an `agentOf` (or `agentByExternalReference`) return value: `Option<AgentView>`. Trailing
 * bytes, unknown tags, a token id that is not 8 bytes, and (when `expectedTokenId` is given) a
 * token id other than the one asked for are all rejected.
 */
export function parseAgentOfResponse(bytes: Uint8Array, expectedTokenId?: bigint | number | string): AgentView | null {
  const r = new ByteReader(bytes, 'CIS-8004.agentOf');
  const view = r.option('agent', () => readAgentView(r));
  r.end();
  if (view && expectedTokenId !== undefined && view.tokenId !== toU64(expectedTokenId, 'token id')) {
    throw new RegistryParseError(`CIS-8004.agentOf: returned token ${view.tokenId}, asked for ${expectedTokenId}`);
  }
  return view;
}

/** `getAgentWallet` -> `Option<AccountAddress>`. */
export function parseGetAgentWalletResponse(bytes: Uint8Array): string | null {
  const r = new ByteReader(bytes, 'CIS-8004.getAgentWallet');
  const wallet = r.option('wallet', () => accountToBase58(r.bytes(32, 'wallet')));
  r.end();
  return wallet;
}

/** `getAgentWalletNonce` -> `Option<u64>` on the live module. */
export function parseGetAgentWalletNonceResponse(bytes: Uint8Array): bigint | null {
  const r = new ByteReader(bytes, 'CIS-8004.getAgentWalletNonce');
  const nonce = r.option('nonce', () => r.u64('nonce'));
  r.end();
  return nonce;
}

/** `getMetadata` -> `Option<Bytestring>`; the value is returned as lowercase hex. */
export function parseGetMetadataResponse(bytes: Uint8Array): string | null {
  const r = new ByteReader(bytes, 'CIS-8004.getMetadata');
  const value = r.option('value', () => toHex(r.bytestring('value')));
  r.end();
  return value;
}

/** True when the agent's external reference points at `registry` with exactly `key`. */
export function hasExternalReference(view: AgentView, registry: ContractAddr, key: ExternalKeyId): boolean {
  const ref = view.externalReference;
  if (!ref || !contractEquals(ref.contract, registry)) return false;
  return externalKeyIdEquals(ref.key, key);
}
