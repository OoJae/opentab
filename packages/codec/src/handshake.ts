/**
 * JSON canonicalization (RFC 8785, JCS) and the agent-to-agent handshake (spec §5).
 *
 * `hello` and `accept` bodies are signed over `"CCD-TAB/v1/hello" ‖ JCS(body)` and
 * `"CCD-TAB/v1/accept" ‖ JCS(body)`, and
 * `TabAgreementV1.handshake_hash = H(JCS(hello) ‖ JCS(accept without agreement and sellerSig))`.
 * The `accept` signature is the seller's ed25519 one. The `hello` signature is the buyer session
 * key's, in its scheme (spec §2.0): an ed25519 key is named by `iss.sessionKey`, any other key (an
 * EVM key) by `iss.sessionKeyId`, the hex of its whole `ExternalKeyId`.
 */
import canonicalize from 'canonicalize';
import { ascii, CodecError, concatBytes, fromHex, toHex, utf8 } from './bytes.js';
import { decodeExternalKeyId, encodeExternalKeyId, type ExternalKeyId } from './codec.js';
import { DOMAIN_TAGS, KEY_TYPE_ED25519, SESSION_KEY_NAMESPACE } from './constants.js';
import { ed25519Sign, ed25519Verify, sha256, type VerifyOptions } from './crypto.js';
import { sessionKeyScheme, verifySessionSignature } from './session.js';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

function assertJson(value: unknown, path: string): void {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return;
    case 'number':
      if (!Number.isFinite(value)) throw new CodecError(`${path}: JSON numbers must be finite`);
      return;
    case 'bigint':
      throw new CodecError(`${path}: bigint is not JSON; encode u64 values as decimal strings`);
    case 'object':
      if (value === null) return;
      if (Array.isArray(value)) {
        value.forEach((v, i) => assertJson(v, `${path}[${i}]`));
        return;
      }
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
        throw new CodecError(`${path}: only plain objects are allowed`);
      }
      for (const [k, v] of Object.entries(value)) {
        if (v !== undefined) assertJson(v, `${path}.${k}`);
      }
      return;
    default:
      throw new CodecError(`${path}: ${typeof value} is not JSON`);
  }
}

/** RFC 8785 canonical JSON text. Rejects bigint, non-finite numbers and non-plain objects. */
export function jcsString(value: unknown): string {
  assertJson(value, '$');
  const out = canonicalize(value);
  if (out === undefined) throw new CodecError('value has no JSON representation');
  return out;
}

/** UTF-8 bytes of the RFC 8785 canonical JSON. */
export function jcs(value: unknown): Uint8Array {
  return utf8(jcsString(value));
}

/** `statements_hash = H(JCS of the requested statements)` (ConsentAttestationV1). */
export function statementsHash(statements: unknown): Uint8Array {
  return sha256(jcs(statements));
}

// ---------------------------------------------------------------------------
// Message shapes. The spec lists the fields; value encodings follow JSON conventions:
// u64 values (amounts, ids) are decimal strings so they survive JSON, hashes, keys and
// signatures are lowercase hex, times are numbers.

/** A hello whose buyer session key is an ed25519 key (`ccdtab:session-v1` / `ed25519` implied). */
export interface HandshakeHello {
  iss: {
    /** Buyer badge (CIS-2 token address). */
    badge: string;
    /** Line id as a decimal string. */
    lineId: string;
    /** Buyer session public key, hex. */
    sessionKey: string;
  };
  aud: {
    /** Seller badge (CIS-2 token address). */
    badge: string;
    /** The exact URL dialled. */
    url: string;
  };
  terms: {
    /** microCCD as a decimal string. */
    limit: string;
    cycleMs: number;
    maxLanes: number;
  };
  nonce: string;
  /** Issued at, in Unix seconds. */
  iat: number;
  /** Expiry in Unix seconds; `exp - iat <= 60`. */
  exp: number;
}

/** A hello whose buyer session key is not an ed25519 key (an EVM key, spec §1.2). */
export interface HandshakeHelloWithKeyId extends Omit<HandshakeHello, 'iss'> {
  iss: {
    /** Buyer badge (CIS-2 token address). */
    badge: string;
    /** Line id as a decimal string. */
    lineId: string;
    /** Lowercase hex of `serialize(ExternalKeyId)` of the buyer session key, as in a card `kid`. */
    sessionKeyId: string;
  };
}

/** Either form of the hello: `iss` carries exactly one of `sessionKey` and `sessionKeyId` (spec §5). */
export type AnyHandshakeHello = HandshakeHello | HandshakeHelloWithKeyId;

export interface HandshakeAccept {
  /** hex(H(JCS(hello))), see {@link helloHash}. */
  helloHash: string;
  /** hex(TabAgreementV1). */
  agreement: string;
  /** hex(seller session key signature over the TabAgreementV1 bytes). */
  sellerSig: string;
  /** Issued at, in Unix seconds. */
  iat: number;
}

/** Bytes the buyer session key signs: `"CCD-TAB/v1/hello" ‖ JCS(hello)`. */
export function helloSigningBytes(hello: AnyHandshakeHello | JsonObject): Uint8Array {
  return concatBytes(ascii(DOMAIN_TAGS.hello), jcs(hello));
}

/** Bytes the seller session key signs: `"CCD-TAB/v1/accept" ‖ JCS(accept)`. */
export function acceptSigningBytes(accept: HandshakeAccept | JsonObject): Uint8Array {
  return concatBytes(ascii(DOMAIN_TAGS.accept), jcs(accept));
}

export function signHello(hello: HandshakeHello | JsonObject, seed: Uint8Array): Uint8Array {
  return ed25519Sign(helloSigningBytes(hello), seed);
}

const LOWER_HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * The `ExternalKeyId` of the buyer session key a hello presents (spec §5): from `iss.sessionKey`
 * (64 lowercase hex digits; namespace `ccdtab:session-v1` and key type `ed25519` implied), or from
 * `iss.sessionKeyId` (lowercase hex of the serialized key id, which must be a buyer session key
 * that is not an ed25519 one: those use `sessionKey`). Throws a CodecError when both or neither are
 * present, or when the one present is malformed.
 */
export function helloSessionKeyId(hello: AnyHandshakeHello | JsonObject): ExternalKeyId {
  const iss = (hello as { iss?: unknown }).iss;
  if (iss === null || typeof iss !== 'object' || Array.isArray(iss)) throw new CodecError('hello.iss must be an object');
  const { sessionKey, sessionKeyId } = iss as { sessionKey?: unknown; sessionKeyId?: unknown };
  if ((sessionKey === undefined) === (sessionKeyId === undefined)) {
    throw new CodecError('hello.iss must carry exactly one of sessionKey and sessionKeyId');
  }
  if (sessionKey !== undefined) {
    if (typeof sessionKey !== 'string' || !LOWER_HEX.test(sessionKey) || sessionKey.length !== 64) {
      throw new CodecError('hello.iss.sessionKey must be 64 lowercase hex digits');
    }
    return { namespace: SESSION_KEY_NAMESPACE, keyType: KEY_TYPE_ED25519, publicKey: fromHex(sessionKey, 32) };
  }
  if (typeof sessionKeyId !== 'string' || !LOWER_HEX.test(sessionKeyId)) {
    throw new CodecError('hello.iss.sessionKeyId must be lowercase hex');
  }
  const id = decodeExternalKeyId(fromHex(sessionKeyId));
  const scheme = sessionKeyScheme(id);
  if (scheme === null) throw new CodecError(`hello.iss.sessionKeyId is not a buyer session key: ${id.namespace} / ${id.keyType}`);
  if (scheme === 'ed25519') throw new CodecError('an ed25519 session key goes in hello.iss.sessionKey, not sessionKeyId');
  return id;
}

/** The `iss.sessionKeyId` value of a key: lowercase hex of `serialize(ExternalKeyId)`. */
export function sessionKeyIdHex(key: ExternalKeyId): string {
  return toHex(encodeExternalKeyId(key));
}

/**
 * Verifies the buyer's signature over `"CCD-TAB/v1/hello" ‖ JCS(hello)`.
 *
 * - `key` a raw 32-byte key: ed25519, whatever `iss` says (the original form).
 * - `key` an `ExternalKeyId`: the hello must present exactly that key ({@link helloSessionKeyId},
 *   byte-identical), and the signature is checked in the key's scheme with
 *   {@link verifySessionSignature}, so an EVM session key verifies here. Pass the line's pinned key
 *   to check both at once.
 *
 * `options` applies to ed25519 keys.
 */
export function verifyHello(
  hello: AnyHandshakeHello | JsonObject,
  signature: Uint8Array,
  key: Uint8Array | ExternalKeyId,
  options?: VerifyOptions,
): boolean {
  if (key instanceof Uint8Array) return ed25519Verify(signature, helloSigningBytes(hello), key, options);
  let presented: ExternalKeyId;
  try {
    presented = helloSessionKeyId(hello);
  } catch {
    return false;
  }
  if (sessionKeyScheme(key) === null || sessionKeyIdHex(presented) !== sessionKeyIdHex(key)) return false;
  return verifySessionSignature(key, signature, helloSigningBytes(hello), options);
}

export function signAccept(accept: HandshakeAccept | JsonObject, seed: Uint8Array): Uint8Array {
  return ed25519Sign(acceptSigningBytes(accept), seed);
}

export function verifyAccept(
  accept: HandshakeAccept | JsonObject,
  signature: Uint8Array,
  publicKey: Uint8Array,
  options?: VerifyOptions,
): boolean {
  return ed25519Verify(signature, acceptSigningBytes(accept), publicKey, options);
}

/** H(JCS(hello)); its hex goes in `accept.helloHash`. */
export function helloHash(hello: AnyHandshakeHello | JsonObject): Uint8Array {
  return sha256(jcs(hello));
}

/** The accept body without `agreement` and `sellerSig`: the part hashed into the transcript. */
export function acceptTranscriptPart(accept: Partial<HandshakeAccept> | JsonObject): JsonObject {
  const { agreement: _agreement, sellerSig: _sellerSig, ...rest } = accept as Record<string, unknown>;
  return rest as JsonObject;
}

/**
 * `handshake_hash = H(JCS(hello) ‖ JCS(accept without agreement and sellerSig))`.
 * The accept may be passed with or without those two fields.
 */
export function handshakeHash(
  hello: AnyHandshakeHello | JsonObject,
  accept: Partial<HandshakeAccept> | JsonObject,
): Uint8Array {
  return sha256(jcs(hello), jcs(acceptTranscriptPart(accept)));
}
