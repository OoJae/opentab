/**
 * JSON canonicalization (RFC 8785, JCS) and the agent-to-agent handshake (spec §5).
 *
 * `hello` and `accept` bodies are signed with ed25519 over
 * `"CCD-TAB/v1/hello" ‖ JCS(body)` and `"CCD-TAB/v1/accept" ‖ JCS(body)`, and
 * `TabAgreementV1.handshake_hash = H(JCS(hello) ‖ JCS(accept without agreement and sellerSig))`.
 */
import canonicalize from 'canonicalize';
import { ascii, CodecError, concatBytes, utf8 } from './bytes.js';
import { DOMAIN_TAGS } from './constants.js';
import { ed25519Sign, ed25519Verify, sha256, type VerifyOptions } from './crypto.js';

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
export function helloSigningBytes(hello: HandshakeHello | JsonObject): Uint8Array {
  return concatBytes(ascii(DOMAIN_TAGS.hello), jcs(hello));
}

/** Bytes the seller session key signs: `"CCD-TAB/v1/accept" ‖ JCS(accept)`. */
export function acceptSigningBytes(accept: HandshakeAccept | JsonObject): Uint8Array {
  return concatBytes(ascii(DOMAIN_TAGS.accept), jcs(accept));
}

export function signHello(hello: HandshakeHello | JsonObject, seed: Uint8Array): Uint8Array {
  return ed25519Sign(helloSigningBytes(hello), seed);
}

export function verifyHello(
  hello: HandshakeHello | JsonObject,
  signature: Uint8Array,
  publicKey: Uint8Array,
  options?: VerifyOptions,
): boolean {
  return ed25519Verify(signature, helloSigningBytes(hello), publicKey, options);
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
export function helloHash(hello: HandshakeHello | JsonObject): Uint8Array {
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
  hello: HandshakeHello | JsonObject,
  accept: Partial<HandshakeAccept> | JsonObject,
): Uint8Array {
  return sha256(jcs(hello), jcs(acceptTranscriptPart(accept)));
}
