/**
 * RFC 8785 (JCS) canonical JSON bytes. Every file this package publishes (feedback, registration,
 * consent) is JCS, so the same content always has the same bytes and the same hash.
 */
import { fromUtf8, utf8 } from '@opentab/codec';
import canonicalize from 'canonicalize';

export class JcsError extends Error {
  override readonly name = 'JcsError';
}

/** Canonical UTF-8 bytes of a JSON value. Throws on values JSON cannot represent. */
export function jcsBytes(value: unknown): Uint8Array {
  const text = canonicalize(value);
  if (typeof text !== 'string') throw new JcsError('value has no canonical JSON form');
  return utf8(text);
}

/**
 * Parses bytes that must be their own JCS form (strict UTF-8, and re-canonicalizing gives the same
 * bytes). Throws otherwise.
 */
export function parseJcs(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = fromUtf8(bytes);
  } catch {
    throw new JcsError('not UTF-8');
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new JcsError('not JSON');
  }
  const again = canonicalize(value);
  if (again !== text) throw new JcsError('not in canonical (JCS) form');
  return value;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 (RFC 4648, padded) of bytes. Browser-safe (no Buffer). */
export function base64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!;
    out += b === undefined ? '=' : B64[(n >> 6) & 63]!;
    out += c === undefined ? '=' : B64[n & 63]!;
  }
  return out;
}

const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Strict base64: padded, no whitespace, and canonical (decoding then encoding gives the same text). */
export function fromBase64(text: string): Uint8Array {
  if (!B64_RE.test(text)) throw new JcsError('not canonical base64');
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const n = (B64.indexOf(text[i]!) << 18) | (B64.indexOf(text[i + 1]!) << 12) | ((text[i + 2] === '=' ? 0 : B64.indexOf(text[i + 2]!)) << 6) | (text[i + 3] === '=' ? 0 : B64.indexOf(text[i + 3]!));
    for (const shift of [16, 8, 0]) if (o < out.length) out[o++] = (n >> shift) & 255;
  }
  if (base64(out) !== text) throw new JcsError('not canonical base64');
  return out;
}

export const JSON_DATA_URI_PREFIX = 'data:application/json;base64,';

/** `data:application/json;base64,<bytes>`. */
export function jsonDataUri(bytes: Uint8Array): string {
  return `${JSON_DATA_URI_PREFIX}${base64(bytes)}`;
}

/** The bytes of a `data:application/json;base64,` URI; throws for any other form. */
export function parseJsonDataUri(uri: string): Uint8Array {
  if (typeof uri !== 'string' || !uri.startsWith(JSON_DATA_URI_PREFIX)) throw new JcsError('not a data:application/json;base64, URI');
  return fromBase64(uri.slice(JSON_DATA_URI_PREFIX.length));
}
