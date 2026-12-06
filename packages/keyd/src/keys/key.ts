/**
 * A loaded signing key: its name, role, secret and CIS-8 identity.
 *
 * The key id follows the secret's type: an ed25519 key is bound under its role's namespace
 * (`ccdtab:session-v1` or `ccdtab:attestor-v1`) as `ed25519`, a secp256k1 key (buyer session keys
 * only, spec §1.2) under an `eip155:<chain id>` namespace as `secp256k1-compressed`, 33 bytes.
 */
import {
  BASE_SEPOLIA_CAIP2,
  CodecError,
  ed25519KeyId,
  ed25519Verify,
  evmAddress,
  type ExternalKeyId,
  isEip155Namespace,
  KEY_TYPE_ED25519,
  KEY_TYPE_SECP256K1_COMPRESSED,
  secp256k1KeyId,
  secp256k1VerifyEip191,
  sessionKeyHash,
  toHex,
} from '@opentab/codec';
import { KeydError } from '../errors.js';
import { assertKeyTypeForRole, type KeyRole, namespaceForRole } from '../roles.js';
import { Ed25519Secret, type KeyType, Secp256k1Secret, type SessionSecret } from './secret.js';

/** Key names: lowercase, digits, `_` and `-`, 1 to 64 characters, starting with a letter or digit. */
export const KEY_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface LoadedKey {
  readonly name: string;
  readonly role: KeyRole;
  /** An ed25519 secret (every role) or a secp256k1 secret (buyer keys only). */
  readonly secret: SessionSecret;
  /** The CIS-8 ExternalKeyId (from the role and the secret's type). */
  readonly keyId: ExternalKeyId;
  /** H(serialize(ExternalKeyId)): the audit log's key id, and `session_key_hash` for buyer keys. */
  readonly keyIdHash: Uint8Array;
}

export function assertKeyName(name: string): void {
  if (!KEY_NAME_RE.test(name)) {
    throw new KeydError('invalid_params', `key name ${JSON.stringify(name)} must match ${KEY_NAME_RE.source}`);
  }
}

/** Builds an ed25519 {@link LoadedKey} from a 32-byte seed (copied). */
export function keyFromSeed(name: string, role: KeyRole, seed: Uint8Array): LoadedKey {
  assertKeyName(name);
  const secret = new Ed25519Secret(seed);
  const keyId = ed25519KeyId(secret.publicKey, namespaceForRole(role));
  return { name, role, secret, keyId, keyIdHash: sessionKeyHash(keyId) };
}

/** Throws `invalid_params` unless `namespace` is `eip155:` and a chain id (1 to 32 digits, no leading zero). */
export function assertEip155Namespace(namespace: string): void {
  if (!isEip155Namespace(namespace)) {
    const shown = typeof namespace === 'string' ? JSON.stringify(namespace.slice(0, 64)) : typeof namespace;
    throw new KeydError('invalid_params', `an EVM key namespace is eip155:<chain id> (1 to 32 digits, no leading zero), not ${shown}`);
  }
}

/**
 * Builds a secp256k1 {@link LoadedKey} (an EVM buyer session key) from a 32-byte secret (copied),
 * bound under `namespace` (`eip155:<chain id>`, default `eip155:84532`). Only a buyer key may be
 * one (`role_forbidden`).
 */
export function keyFromSecp256k1Secret(name: string, role: KeyRole, secret: Uint8Array, namespace: string = BASE_SEPOLIA_CAIP2): LoadedKey {
  assertKeyName(name);
  assertKeyTypeForRole(role, 'secp256k1', name);
  assertEip155Namespace(namespace);
  const s = new Secp256k1Secret(secret);
  const keyId = secp256k1KeyId(s.publicKey, namespace);
  return { name, role, secret: s, keyId, keyIdHash: sessionKeyHash(keyId) };
}

/**
 * The key type a CIS-8 key id names: `ed25519` for an `ed25519` key of 32 bytes (any namespace),
 * `secp256k1` for an `eip155:*` / `secp256k1-compressed` key of 33 bytes; null otherwise.
 */
export function keyTypeOfId(id: ExternalKeyId): KeyType | null {
  if (id.keyType === KEY_TYPE_ED25519 && id.publicKey.length === 32) return 'ed25519';
  if (id.keyType === KEY_TYPE_SECP256K1_COMPRESSED && isEip155Namespace(id.namespace) && id.publicKey.length === 33) return 'secp256k1';
  return null;
}

/**
 * Whether `signature` over `message` is the signature of the key `id` names, in that key's scheme:
 * raw ed25519 for an ed25519 key, EIP-191 `personal_sign` (64-byte `r‖s`, low S) for a secp256k1
 * key. False for any other key id. Never throws.
 */
export function verifiesUnderKey(id: ExternalKeyId, signature: Uint8Array, message: Uint8Array): boolean {
  try {
    switch (keyTypeOfId(id)) {
      case 'ed25519':
        return ed25519Verify(signature, message, id.publicKey);
      case 'secp256k1':
        return secp256k1VerifyEip191(signature, message, id.publicKey);
      default:
        return false;
    }
  } catch (err) {
    if (err instanceof CodecError) return false;
    throw err;
  }
}

/** Public, JSON-safe description of a key. */
export interface KeyInfo {
  name: string;
  role: KeyRole;
  /** Hex: 32 bytes for an ed25519 key, 33 (compressed) for a secp256k1 key. */
  publicKey: string;
  keyId: { namespace: string; keyType: string; publicKey: string };
  /** Hex of H(serialize(ExternalKeyId)). */
  keyIdHash: string;
  /** `secp256k1` on an EVM key; absent on an ed25519 key (as before EVM keys existed). */
  keyType?: 'secp256k1' | undefined;
  /** The EIP-55 address of an EVM key; absent on an ed25519 key. */
  address?: string | undefined;
}

export function keyInfo(key: LoadedKey): KeyInfo {
  return {
    name: key.name,
    role: key.role,
    publicKey: toHex(key.secret.publicKey),
    keyId: { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: toHex(key.keyId.publicKey) },
    keyIdHash: toHex(key.keyIdHash),
    ...(key.secret.keyType === 'secp256k1' ? { keyType: 'secp256k1' as const, address: evmAddress(key.secret.publicKey) } : {}),
  };
}
