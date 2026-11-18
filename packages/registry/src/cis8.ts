/**
 * CIS-8 External Key Registry (testnet `<12801,0>`, contract `CIS-8`): parameter serialization and a
 * strict parser for `ownerOfKey`.
 *
 * Live layout (checked against the module's embedded schema, see test/schema.test.ts):
 *
 *   ownerOfKey(ExternalKeyId) -> Option<Registration>
 *   Registration ::= owner: AccountAddress
 *                    external_key: ExternalKeyId
 *                    proof_scheme: String
 *                    metadata: u32 count, then (key: String, value: String)*
 *                    status: u8 (0 Active, 1 Revoked)
 *                    last_updated: Timestamp (u64 ms)
 *
 * Two behaviours of the live contract matter to callers (both covered by recorded fixtures):
 * - it returns the registration even when its status is Revoked, so callers must check `status`;
 * - it looks keys up by a canonical form: querying a `secp256k1-uncompressed` key returns the
 *   registration stored under the matching `secp256k1-compressed` key. The returned `external_key`
 *   can therefore differ from the query, and must be compared byte for byte before it is trusted.
 *
 * {@link isKeyBoundTo} is the spec §3.4 displacement check and does both.
 */
import { accountFromBase58, accountToBase58 } from './address.js';
import { ByteReader, ByteWriter, bytesEqual, bytesFrom, fromHex, toHex } from './bytes.js';
import { InvalidInputError } from './errors.js';

/** CIS-8 namespace for OpenTab buyer and seller session keys (spec §1.2). */
export const SESSION_KEY_NAMESPACE = 'ccdtab:session-v1';
/** CIS-8 namespace for OpenTab consent attestor keys (spec §1.2). */
export const ATTESTOR_KEY_NAMESPACE = 'ccdtab:attestor-v1';
export const ED25519_KEY_TYPE = 'ed25519';

/** CIS-8 `ExternalKeyId`. `publicKey` is lowercase hex of the raw key bytes. */
export interface ExternalKeyId {
  readonly namespace: string;
  readonly keyType: string;
  readonly publicKey: string;
}

export type RegistrationStatus = 'Active' | 'Revoked';

export interface Cis8MetadataEntry {
  readonly key: string;
  readonly value: string;
}

export interface Cis8Registration {
  readonly owner: string;
  readonly externalKey: ExternalKeyId;
  readonly proofScheme: string;
  readonly metadata: readonly Cis8MetadataEntry[];
  readonly status: RegistrationStatus;
  /** Milliseconds since the Unix epoch. */
  readonly lastUpdated: bigint;
}

/** Build an `ExternalKeyId`, normalising the public key to lowercase hex. */
export function externalKeyId(namespace: string, keyType: string, publicKey: Uint8Array | string): ExternalKeyId {
  return { namespace, keyType, publicKey: toHex(bytesFrom(publicKey, 'public key')) };
}

/** An OpenTab session key (`ccdtab:session-v1`, `ed25519`). */
export function sessionKeyId(publicKey: Uint8Array | string): ExternalKeyId {
  const id = externalKeyId(SESSION_KEY_NAMESPACE, ED25519_KEY_TYPE, publicKey);
  if (id.publicKey.length !== 64) throw new InvalidInputError('ed25519 public key must be 32 bytes');
  return id;
}

export function writeExternalKeyId(w: ByteWriter, key: ExternalKeyId): ByteWriter {
  return w.string(key.namespace).string(key.keyType).bytestring(fromHex(key.publicKey, 'public key'));
}

/** `namespace: String ‖ key_type: String ‖ public_key: Bytestring` (also the `ownerOfKey` parameter). */
export function serializeExternalKeyId(key: ExternalKeyId): Uint8Array {
  return writeExternalKeyId(new ByteWriter(), key).finish();
}

export function readExternalKeyId(r: ByteReader, field: string): ExternalKeyId {
  const namespace = r.string(`${field}.namespace`);
  const keyType = r.string(`${field}.key_type`);
  const publicKey = toHex(r.bytestring(`${field}.public_key`));
  return { namespace, keyType, publicKey };
}

/** Byte-identical comparison of two `ExternalKeyId`s (spec §1.2: never by prefix or bare key). */
export function externalKeyIdEquals(a: ExternalKeyId, b: ExternalKeyId): boolean {
  return bytesEqual(serializeExternalKeyId(a), serializeExternalKeyId(b));
}

function readStatus(r: ByteReader, field: string): RegistrationStatus {
  const at = r.offset;
  const tag = r.u8(field);
  if (tag === 0) return 'Active';
  if (tag === 1) return 'Revoked';
  return r.fail(`${field}: unknown status tag ${tag}`, at);
}

export function readRegistration(r: ByteReader): Cis8Registration {
  const owner = accountToBase58(r.bytes(32, 'owner'));
  const externalKey = readExternalKeyId(r, 'external_key');
  const proofScheme = r.string('proof_scheme');
  const count = r.u32('metadata count');
  const metadata: Cis8MetadataEntry[] = [];
  for (let i = 0; i < count; i++) {
    // Each entry needs at least 8 bytes; this bounds the loop by the input size.
    if (r.remaining < 8) r.fail(`metadata[${i}]: truncated`);
    metadata.push({ key: r.string(`metadata[${i}].key`), value: r.string(`metadata[${i}].value`) });
  }
  const status = readStatus(r, 'status');
  const lastUpdated = r.u64('last_updated');
  return { owner, externalKey, proofScheme, metadata, status, lastUpdated };
}

/**
 * Parse an `ownerOfKey` return value. Trailing bytes and unknown tags are rejected. The registration
 * is returned as stored; its key may be a canonical form of the queried key (see the module comment).
 */
export function parseOwnerOfKeyResponse(bytes: Uint8Array): Cis8Registration | null {
  const r = new ByteReader(bytes, 'CIS-8.ownerOfKey');
  const reg = r.option('registration', () => readRegistration(r));
  r.end();
  return reg;
}

/** True when the registration's key is byte-identical to `key` (not merely a canonical match). */
export function registrationIsForKey(reg: Cis8Registration, key: ExternalKeyId): boolean {
  return externalKeyIdEquals(reg.externalKey, key);
}

/**
 * Spec §3.4 displacement check: the key is valid for `owner` only if the registration is Active,
 * owned by `owner`, and its key is byte-identical to the pinned `ExternalKeyId`.
 */
export function isKeyBoundTo(reg: Cis8Registration | null, owner: string, pinned: ExternalKeyId): boolean {
  if (!reg || reg.status !== 'Active') return false;
  if (!bytesEqual(accountFromBase58(reg.owner), accountFromBase58(owner))) return false;
  return externalKeyIdEquals(reg.externalKey, pinned);
}
