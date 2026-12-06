/**
 * Buyer session keys and their signatures (spec §1.2, §2.0).
 *
 * A verifier chooses the algorithm from the pinned `ExternalKeyId` alone, never from the message or
 * the signature:
 *  - `ccdtab:session-v1` / `ed25519` / 32 bytes: ed25519 over the exact message bytes `m`;
 *  - `eip155:<chain id>` / `secp256k1-compressed` / 33 bytes starting 02 or 03: ECDSA secp256k1
 *    over the EIP-191 `personal_sign` digest of `m`, as the 64-byte `r‖s` with a low S.
 *
 * These are exactly the forms `ExternalKeyId::buyer_session_key` accepts in
 * contracts/tab_bureau/src/types.rs, and the dispatch is that of `verify_session_sig` in
 * contracts/tab_bureau/src/sig.rs. Both signatures fill the same 64-byte slot, and every message hash
 * stays SHA-256 of `m`. Seller keys, attestor keys and the seller-signed messages stay ed25519
 * (`MessageCodec.verify`).
 */
import { defineMessage, type ExternalKeyId, type MessageCodec, type StructFields } from './codec.js';
import { KEY_TYPE_ED25519, SESSION_KEY_NAMESPACE } from './constants.js';
import { ED25519_PUBLIC_KEY_LENGTH, ed25519Verify, type VerifyOptions } from './crypto.js';
import { isEip155Namespace, KEY_TYPE_SECP256K1_COMPRESSED, SECP256K1_COMPRESSED_LENGTH, secp256k1VerifyEip191 } from './evm.js';

/** The signature scheme of a buyer session key. */
export type SessionKeyScheme = 'ed25519' | 'secp256k1';

/**
 * The scheme of a buyer session key id, or `null` when the id is not a buyer session key of
 * spec §1.2 (the contract then refuses it with `KeyNotBound`). Only the form is checked: whether a
 * 33-byte key is a point of the curve is left to verification, as in the contract.
 */
export function sessionKeyScheme(id: ExternalKeyId): SessionKeyScheme | null {
  if (id === null || typeof id !== 'object' || !(id.publicKey instanceof Uint8Array)) return null;
  const { namespace, keyType, publicKey } = id;
  if (namespace === SESSION_KEY_NAMESPACE && keyType === KEY_TYPE_ED25519 && publicKey.length === ED25519_PUBLIC_KEY_LENGTH) {
    return 'ed25519';
  }
  if (
    isEip155Namespace(namespace) &&
    keyType === KEY_TYPE_SECP256K1_COMPRESSED &&
    publicKey.length === SECP256K1_COMPRESSED_LENGTH &&
    (publicKey[0] === 0x02 || publicKey[0] === 0x03)
  ) {
    return 'secp256k1';
  }
  return null;
}

/**
 * Whether `signature` is the session key `id`'s signature over the exact message bytes, in the
 * key's scheme ({@link sessionKeyScheme}). A signature of one scheme never verifies under a key of
 * the other, and a key id that is not a buyer session key verifies nothing. `options` applies to
 * ed25519 keys (strict RFC 8032 unless `strict` is false). Returns `false` (never throws) for
 * malformed inputs.
 */
export function verifySessionSignature(
  id: ExternalKeyId,
  signature: Uint8Array,
  message: Uint8Array,
  options: VerifyOptions = {},
): boolean {
  switch (sessionKeyScheme(id)) {
    case 'ed25519':
      return ed25519Verify(signature, message, id.publicKey, options);
    case 'secp256k1':
      return secp256k1VerifyEip191(signature, message, id.publicKey);
    default:
      return false;
  }
}

/** A message a buyer session key signs (`TabAgreementV1`, `VoucherV1`, `CloseVoucherV1`). */
export interface SessionMessageCodec<T> extends MessageCodec<T> {
  /**
   * Verifies a buyer signature over `tag ‖ body` under the line's pinned session key id, in that
   * key's scheme ({@link verifySessionSignature}). `verify` keeps taking a raw ed25519 key.
   */
  verifySession(value: T, signature: Uint8Array, key: ExternalKeyId, options?: VerifyOptions): boolean;
}

/** {@link defineMessage} for a message a buyer session key signs. */
export function defineSessionMessage<T extends object>(
  name: string,
  tag: string,
  fields: StructFields<T>,
): SessionMessageCodec<T> {
  const codec = defineMessage<T>(name, tag, fields);
  return {
    ...codec,
    verifySession: (value, signature, key, options) => verifySessionSignature(key, signature, codec.encode(value), options),
  };
}
