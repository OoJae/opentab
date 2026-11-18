/**
 * Request fingerprints for idempotency keys: SHA-256 over bytes or over a canonical JSON form.
 */
import { sha256, toHex, utf8 } from '@opentab/codec';

/** Hex SHA-256 of the concatenated parts (strings are UTF-8, each part is length-prefixed). */
export function fingerprint(...parts: (string | Uint8Array)[]): string {
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    const bytes = typeof part === 'string' ? utf8(part) : part;
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, bytes.length, true);
    chunks.push(len, bytes);
  }
  return toHex(sha256(...chunks));
}

/** JSON with object keys sorted at every level, so equal values always serialize the same way. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'bigint') return JSON.stringify(value.toString());
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}
