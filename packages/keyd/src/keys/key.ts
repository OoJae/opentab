/**
 * A loaded signing key: its name, role, secret and CIS-8 identity.
 */
import { ed25519KeyId, type ExternalKeyId, sessionKeyHash, toHex } from '@opentab/codec';
import { KeydError } from '../errors.js';
import { type KeyRole, namespaceForRole } from '../roles.js';
import { Ed25519Secret } from './secret.js';

/** Key names: lowercase, digits, `_` and `-`, 1 to 64 characters, starting with a letter or digit. */
export const KEY_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface LoadedKey {
  readonly name: string;
  readonly role: KeyRole;
  readonly secret: Ed25519Secret;
  /** The CIS-8 ExternalKeyId (namespace from the role, key type ed25519). */
  readonly keyId: ExternalKeyId;
  /** H(serialize(ExternalKeyId)): the audit log's key id, and `session_key_hash` for buyer keys. */
  readonly keyIdHash: Uint8Array;
}

export function assertKeyName(name: string): void {
  if (!KEY_NAME_RE.test(name)) {
    throw new KeydError('invalid_params', `key name ${JSON.stringify(name)} must match ${KEY_NAME_RE.source}`);
  }
}

/** Builds a {@link LoadedKey} from a 32-byte seed (copied). */
export function keyFromSeed(name: string, role: KeyRole, seed: Uint8Array): LoadedKey {
  assertKeyName(name);
  const secret = new Ed25519Secret(seed);
  const keyId = ed25519KeyId(secret.publicKey, namespaceForRole(role));
  return { name, role, secret, keyId, keyIdHash: sessionKeyHash(keyId) };
}

/** Public, JSON-safe description of a key. */
export interface KeyInfo {
  name: string;
  role: KeyRole;
  /** Hex, 32 bytes. */
  publicKey: string;
  keyId: { namespace: string; keyType: string; publicKey: string };
  /** Hex of H(serialize(ExternalKeyId)). */
  keyIdHash: string;
}

export function keyInfo(key: LoadedKey): KeyInfo {
  return {
    name: key.name,
    role: key.role,
    publicKey: toHex(key.secret.publicKey),
    keyId: { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: toHex(key.keyId.publicKey) },
    keyIdHash: toHex(key.keyIdHash),
  };
}
