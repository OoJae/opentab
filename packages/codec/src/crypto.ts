/**
 * Hashes and ed25519 signatures.
 *
 * `H(x)` in the spec is SHA-256. Signatures are plain RFC 8032 ed25519 over the
 * exact message bytes (no prefix, no pre-hash). Verification is strict RFC 8032 by
 * default (spec/cis8-namespace-ccdtab.md: registrants MUST NOT bind a small-order point,
 * and off-chain verifiers SHOULD verify strictly); ZIP-215 is opt-in.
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
   * `true` (default): noble's strict RFC 8032 branch: canonical encodings of the key and of `R`,
   * and no small-order public key, so a small-order key cannot sign every message at once.
   * `false`: ZIP-215 rules, the rules of the ed25519-zebra verifier behind Concordium's
   * `verify_ed25519_signature` host function. Every signature that passes strictly also passes
   * ZIP-215 (both check the cofactored equation), so a strict check never accepts what the contract
   * would refuse; pass `false` only to reproduce exactly what the contract accepts.
   */
  strict?: boolean;
}

/**
 * Whether `publicKey` is a key strict verification can accept: 32 bytes that canonically encode a
 * curve point that is not of small order. A small-order key (the identity, or one of the seven
 * other torsion points) verifies a crafted signature over any message under ZIP-215, so no one
 * should bind it. An honest key (a seed's public key) always passes.
 */
export function isStrictEd25519PublicKey(publicKey: Uint8Array): boolean {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== ED25519_PUBLIC_KEY_LENGTH) return false;
  try {
    return !ed.Point.fromBytes(publicKey, false).isSmallOrder();
  } catch {
    return false;
  }
}

/** Verifies an ed25519 signature (strict unless `options.strict` is false). Returns `false` (never throws) for malformed inputs. */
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
    return ed.verify(signature, message, publicKey, { zip215: options.strict === false });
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

/** Async variant of {@link ed25519Verify} using WebCrypto SHA-512 (strict unless `options.strict` is false). */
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
    return await ed.verifyAsync(signature, message, publicKey, { zip215: options.strict === false });
  } catch {
    return false;
  }
}
