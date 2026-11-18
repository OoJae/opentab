/**
 * Hashes and ed25519 signatures.
 *
 * `H(x)` in the spec is SHA-256. Signatures are plain RFC 8032 ed25519 over the
 * exact message bytes (no prefix, no pre-hash).
 *
 * @noble/ed25519 v3 only ships a WebCrypto SHA-512 for its async API. The sync
 * API needs `hashes.sha512` wired, which we do once here with @noble/hashes.
 */
import * as ed from '@noble/ed25519';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 as nobleSha256, sha512 } from '@noble/hashes/sha2.js';
import { CodecError } from './bytes.js';

if (ed.hashes.sha512 === undefined) {
  ed.hashes.sha512 = (message) => sha512(message);
}

export const ED25519_PUBLIC_KEY_LENGTH = 32;
export const ED25519_SEED_LENGTH = 32;
export const ED25519_SIGNATURE_LENGTH = 64;
export const HASH_LENGTH = 32;

/** SHA-256 over the concatenation of `parts`. */
export function sha256(...parts: Uint8Array[]): Uint8Array {
  const h = nobleSha256.create();
  for (const p of parts) h.update(p);
  return h.digest();
}

/** HMAC-SHA256, as used for T1/T2 subject keys. */
export function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  return hmac(nobleSha256, key, message);
}

function checkSeed(seed: Uint8Array): void {
  if (!(seed instanceof Uint8Array) || seed.length !== ED25519_SEED_LENGTH) {
    throw new CodecError(`ed25519 secret seed must be ${ED25519_SEED_LENGTH} bytes`);
  }
}

/** The 32-byte public key for a 32-byte RFC 8032 secret seed. */
export function ed25519PublicKey(seed: Uint8Array): Uint8Array {
  checkSeed(seed);
  return ed.getPublicKey(seed);
}

/** Deterministic RFC 8032 signature (64 bytes, R‖S) over `message`. */
export function ed25519Sign(message: Uint8Array, seed: Uint8Array): Uint8Array {
  checkSeed(seed);
  return ed.sign(message, seed);
}

export interface VerifyOptions {
  /**
   * `false` (default): ZIP-215 rules, the same rules as the ed25519-zebra verifier behind
   * Concordium's `verify_ed25519_signature` host function, so off-chain checks agree with the
   * contract. `true`: noble's stricter RFC 8032 branch (canonical encodings, no small-order keys).
   */
  strict?: boolean;
}

/** Verifies an ed25519 signature. Returns `false` (never throws) for malformed inputs. */
export function ed25519Verify(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
  options: VerifyOptions = {},
): boolean {
  if (
    !(signature instanceof Uint8Array) ||
    !(message instanceof Uint8Array) ||
    !(publicKey instanceof Uint8Array) ||
    signature.length !== ED25519_SIGNATURE_LENGTH ||
    publicKey.length !== ED25519_PUBLIC_KEY_LENGTH
  ) {
    return false;
  }
  try {
    return ed.verify(signature, message, publicKey, { zip215: options.strict !== true });
  } catch {
    return false;
  }
}

/** Async variant using WebCrypto SHA-512. */
export async function ed25519PublicKeyAsync(seed: Uint8Array): Promise<Uint8Array> {
  checkSeed(seed);
  return ed.getPublicKeyAsync(seed);
}

/** Async variant using WebCrypto SHA-512. */
export async function ed25519SignAsync(message: Uint8Array, seed: Uint8Array): Promise<Uint8Array> {
  checkSeed(seed);
  return ed.signAsync(message, seed);
}

/** Async variant using WebCrypto SHA-512. */
export async function ed25519VerifyAsync(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
  options: VerifyOptions = {},
): Promise<boolean> {
  if (
    !(signature instanceof Uint8Array) ||
    !(message instanceof Uint8Array) ||
    !(publicKey instanceof Uint8Array) ||
    signature.length !== ED25519_SIGNATURE_LENGTH ||
    publicKey.length !== ED25519_PUBLIC_KEY_LENGTH
  ) {
    return false;
  }
  try {
    return await ed.verifyAsync(signature, message, publicKey, { zip215: options.strict !== true });
  } catch {
    return false;
  }
}
