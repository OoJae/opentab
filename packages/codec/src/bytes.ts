/**
 * Byte-level primitives for ccd-tab/v1 (spec/ccd-tab-v1.md §1).
 *
 * Every integer is little-endian. `u64` values are `bigint` so that no
 * amount, id or timestamp ever passes through a lossy JS `number`.
 */

/** Thrown for every malformed input: bad lengths, ranges, tags, trailing bytes. */
export class CodecError extends Error {
  override readonly name = 'CodecError';
}

export const U8_MAX = 0xff;
export const U16_MAX = 0xffff;
export const U32_MAX = 0xffff_ffff;
export const U64_MAX = (1n << 64n) - 1n;

const HEX_RE = /^[0-9a-fA-F]*$/;

/** Lowercase hex without a `0x` prefix. */
export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/**
 * Parses hex (an optional `0x` prefix is accepted). When `expectedLength` is
 * given the decoded byte length must match it exactly.
 */
export function fromHex(hex: string, expectedLength?: number): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !HEX_RE.test(clean)) {
    throw new CodecError(`invalid hex string (length ${clean.length})`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(2 * i, 2 * i + 2), 16);
  }
  if (expectedLength !== undefined && out.length !== expectedLength) {
    throw new CodecError(`expected ${expectedLength} bytes of hex, got ${out.length}`);
  }
  return out;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Strict UTF-8 encoding: lone surrogates are rejected instead of becoming U+FFFD. */
export function utf8(text: string): Uint8Array {
  if (LONE_SURROGATE.test(text)) throw new CodecError('string contains a lone surrogate');
  return encoder.encode(text);
}

/** Strict UTF-8 decoding: invalid sequences throw, a leading BOM is kept. */
export function fromUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new CodecError('invalid UTF-8');
  }
}

/** ASCII bytes of a domain tag (no length prefix). */
export function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0x7f) throw new CodecError(`non-ASCII character in tag ${JSON.stringify(text)}`);
    out[i] = c;
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Byte equality. Not constant-time; never use it to compare secrets. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function checkInt(value: number, max: number, what: string): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new CodecError(`${what} out of range: ${value}`);
  }
  return value;
}

/** Accepts a bigint or a safe non-negative integer number and range-checks it as u64. */
export function toU64(value: bigint | number, what = 'u64'): bigint {
  let v: bigint;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new CodecError(`${what} is not a safe integer: ${value}`);
    v = BigInt(value);
  } else if (typeof value === 'bigint') {
    v = value;
  } else {
    throw new CodecError(`${what} must be a bigint or number`);
  }
  if (v < 0n || v > U64_MAX) throw new CodecError(`${what} out of range: ${v}`);
  return v;
}

/** Growable little-endian writer. */
export class Writer {
  #buf = new Uint8Array(256);
  #view = new DataView(this.#buf.buffer);
  #len = 0;

  get length(): number {
    return this.#len;
  }

  #reserve(n: number): number {
    const need = this.#len + n;
    if (need > this.#buf.length) {
      let cap = this.#buf.length * 2;
      while (cap < need) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(this.#buf.subarray(0, this.#len));
      this.#buf = next;
      this.#view = new DataView(next.buffer);
    }
    const at = this.#len;
    this.#len = need;
    return at;
  }

  /** Raw bytes, no length prefix. */
  raw(bytes: Uint8Array): this {
    const at = this.#reserve(bytes.length);
    this.#buf.set(bytes, at);
    return this;
  }

  /** Raw bytes that must have exactly `length` bytes. */
  fixed(bytes: Uint8Array, length: number, what: string): this {
    if (!(bytes instanceof Uint8Array)) throw new CodecError(`${what} must be a Uint8Array`);
    if (bytes.length !== length) {
      throw new CodecError(`${what} must be ${length} bytes, got ${bytes.length}`);
    }
    return this.raw(bytes);
  }

  // Each writer reserves space BEFORE touching #view: #reserve may replace the buffer and
  // the view, so `this.#view.setX(this.#reserve(n), ...)` would write into the stale view.

  u8(value: number, what = 'u8'): this {
    const v = checkInt(value, U8_MAX, what);
    const at = this.#reserve(1);
    this.#view.setUint8(at, v);
    return this;
  }

  u16(value: number, what = 'u16'): this {
    const v = checkInt(value, U16_MAX, what);
    const at = this.#reserve(2);
    this.#view.setUint16(at, v, true);
    return this;
  }

  u32(value: number, what = 'u32'): this {
    const v = checkInt(value, U32_MAX, what);
    const at = this.#reserve(4);
    this.#view.setUint32(at, v, true);
    return this;
  }

  u64(value: bigint | number, what = 'u64'): this {
    const v = toU64(value, what);
    const at = this.#reserve(8);
    this.#view.setBigUint64(at, v, true);
    return this;
  }

  /** `u32` byte length, then the bytes. */
  bytestring(bytes: Uint8Array, what = 'bytestring'): this {
    if (!(bytes instanceof Uint8Array)) throw new CodecError(`${what} must be a Uint8Array`);
    this.u32(bytes.length, `${what} length`);
    return this.raw(bytes);
  }

  /** `u32` byte length, then UTF-8. */
  string(text: string, what = 'string'): this {
    if (typeof text !== 'string') throw new CodecError(`${what} must be a string`);
    return this.bytestring(utf8(text), what);
  }

  /** A copy of the bytes written so far. */
  toBytes(): Uint8Array {
    return this.#buf.slice(0, this.#len);
  }
}

/** Strict little-endian reader. Every read is bounds-checked. */
export class Reader {
  readonly #bytes: Uint8Array;
  readonly #view: DataView;
  #pos = 0;

  constructor(bytes: Uint8Array) {
    if (!(bytes instanceof Uint8Array)) throw new CodecError('Reader expects a Uint8Array');
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get offset(): number {
    return this.#pos;
  }

  get remaining(): number {
    return this.#bytes.length - this.#pos;
  }

  #advance(n: number, what: string): number {
    if (n > this.remaining) {
      throw new CodecError(
        `unexpected end of input reading ${what}: need ${n} bytes at offset ${this.#pos}, have ${this.remaining}`,
      );
    }
    const at = this.#pos;
    this.#pos += n;
    return at;
  }

  /** A copy of the next `n` bytes. */
  raw(n: number, what = 'bytes'): Uint8Array {
    const at = this.#advance(n, what);
    return this.#bytes.slice(at, at + n);
  }

  u8(what = 'u8'): number {
    return this.#view.getUint8(this.#advance(1, what));
  }

  u16(what = 'u16'): number {
    return this.#view.getUint16(this.#advance(2, what), true);
  }

  u32(what = 'u32'): number {
    return this.#view.getUint32(this.#advance(4, what), true);
  }

  u64(what = 'u64'): bigint {
    return this.#view.getBigUint64(this.#advance(8, what), true);
  }

  bytestring(what = 'bytestring'): Uint8Array {
    const n = this.u32(`${what} length`);
    return this.raw(n, what);
  }

  string(what = 'string'): string {
    return fromUtf8(this.bytestring(what));
  }

  /** Consumes `expected` exactly or throws. */
  expect(expected: Uint8Array, what: string): void {
    const got = this.raw(expected.length, what);
    if (!bytesEqual(got, expected)) throw new CodecError(`${what} mismatch`);
  }

  /** Throws if any bytes are left. */
  end(what = 'input'): void {
    if (this.remaining !== 0) {
      throw new CodecError(`${this.remaining} trailing byte(s) after ${what}`);
    }
  }
}
