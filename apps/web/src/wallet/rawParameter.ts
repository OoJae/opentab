/**
 * Browser Wallet's `sendTransaction` serializes a contract parameter from JSON with a schema; it
 * takes no raw bytes. A parameter type schema of `ByteArray(n)` (tag 30, then n as u32 LE) has a
 * JSON form that is the hex string of exactly n bytes, so it carries a codec-encoded parameter to
 * the chain byte for byte.
 */

/** Schema type tag of `ByteArray(n)` in the Concordium contract schema format. */
export const BYTE_ARRAY_SCHEMA_TAG = 30;

/** The `ByteArray(length)` type schema bytes. */
export function byteArrayTypeSchema(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > 0xffff_ffff) throw new RangeError('invalid parameter length');
  const out = new Uint8Array(5);
  out[0] = BYTE_ARRAY_SCHEMA_TAG;
  new DataView(out.buffer).setUint32(1, length, true);
  return out;
}

/** Standard base64 (the wallet API's schema encoding). */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}
