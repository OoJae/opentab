/**
 * RFC 8785 (JCS) canonical JSON bytes, and the SHA-256 that content-addresses them.
 */
import { sha256, toHex, utf8 } from '@opentab/codec';
import canonicalize from 'canonicalize';
import { OnboardError } from './errors.js';

/** Canonical UTF-8 bytes of a JSON value. Throws on values JSON cannot represent. */
export function jcsBytes(value: unknown): Uint8Array {
  const text = canonicalize(value);
  if (typeof text !== 'string') throw new OnboardError('invalid_input', 'value has no canonical JSON form');
  return utf8(text);
}

/** Lowercase hex SHA-256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array): string {
  return toHex(sha256(bytes));
}
