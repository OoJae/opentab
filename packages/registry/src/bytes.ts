/**
 * Minimal, strict byte helpers for the Concordium wire format (little-endian integers,
 * u32-length-prefixed strings and byte strings, 0/1 option tags).
 *
 * This package deliberately does not depend on @opentab/codec: it carries its own small parser so
 * that registry reads can be checked independently of the codec.
 */
import { InvalidInputError, RegistryParseError } from './errors.js';

const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

export const U64_MAX = (1n << 64n) - 1n;

/** Lowercase hex of `bytes`. */
export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** Decode a hex string (an optional `0x` prefix is accepted). Throws {@link InvalidInputError}. */
export function fromHex(hex: string, what = 'hex'): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (!HEX_RE.test(clean)) throw new InvalidInputError(`${what} is not valid hex`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Accept bytes or hex and return bytes. */
export function bytesFrom(input: Uint8Array | string, what = 'bytes'): Uint8Array {
  return typeof input === 'string' ? fromHex(input, what) : Uint8Array.from(input);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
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

export function utf8(s: string): Uint8Array {
  return UTF8_ENCODER.encode(s);
}

/**
 * Normalise a u64 given as bigint, safe integer or decimal string. Throws
 * {@link InvalidInputError} for anything else (negative, fractional, too large, "0x..", " 1").
 */
export function toU64(value: bigint | number | string, what = 'value'): bigint {
  let v: bigint;
  if (typeof value === 'bigint') v = value;
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new InvalidInputError(`${what} must be a safe integer`);
    v = BigInt(value);
  } else {
    if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new InvalidInputError(`${what} must be a decimal u64`);
    v = BigInt(value);
  }
  if (v < 0n || v > U64_MAX) throw new InvalidInputError(`${what} is out of u64 range`);
  return v;
}

/** Append-only little-endian writer. */
export class ByteWriter {
  #parts: Uint8Array[] = [];

  u8(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new InvalidInputError('u8 out of range');
    this.#parts.push(Uint8Array.of(v));
    return this;
  }

  u32(v: number): this {
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) throw new InvalidInputError('u32 out of range');
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    this.#parts.push(b);
    return this;
  }

  u64(v: bigint): this {
    if (v < 0n || v > U64_MAX) throw new InvalidInputError('u64 out of range');
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    this.#parts.push(b);
    return this;
  }

  raw(bytes: Uint8Array): this {
    this.#parts.push(Uint8Array.from(bytes));
    return this;
  }

  /** `u32` byte length, then UTF-8 bytes. */
  string(s: string): this {
    const b = utf8(s);
    return this.u32(b.length).raw(b);
  }

  /** `u32` length, then raw bytes. */
  bytestring(bytes: Uint8Array): this {
    return this.u32(bytes.length).raw(bytes);
  }

  finish(): Uint8Array {
    return concatBytes(...this.#parts);
  }
}

/**
 * Strict little-endian reader. Every read checks bounds; {@link ByteReader.end} rejects trailing
 * bytes; {@link ByteReader.option} rejects any tag other than 0 or 1.
 */
export class ByteReader {
  readonly #buf: Uint8Array;
  readonly #view: DataView;
  readonly #what: string;
  #pos = 0;

  constructor(buf: Uint8Array, what: string) {
    this.#buf = buf;
    this.#view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.#what = what;
  }

  get offset(): number {
    return this.#pos;
  }

  get remaining(): number {
    return this.#buf.length - this.#pos;
  }

  fail(message: string, at: number = this.#pos): never {
    throw new RegistryParseError(`${this.#what}: ${message}`, at);
  }

  #need(n: number, field: string): void {
    if (n > this.remaining) this.fail(`${field}: needs ${n} bytes, ${this.remaining} left`);
  }

  u8(field: string): number {
    this.#need(1, field);
    return this.#buf[this.#pos++] as number;
  }

  u16(field: string): number {
    this.#need(2, field);
    const v = this.#view.getUint16(this.#pos, true);
    this.#pos += 2;
    return v;
  }

  u32(field: string): number {
    this.#need(4, field);
    const v = this.#view.getUint32(this.#pos, true);
    this.#pos += 4;
    return v;
  }

  u64(field: string): bigint {
    this.#need(8, field);
    const v = this.#view.getBigUint64(this.#pos, true);
    this.#pos += 8;
    return v;
  }

  bytes(n: number, field: string): Uint8Array {
    this.#need(n, field);
    const out = this.#buf.slice(this.#pos, this.#pos + n);
    this.#pos += n;
    return out;
  }

  /** `u32` length then that many bytes; the length is checked against what is left first. */
  bytestring(field: string): Uint8Array {
    const at = this.#pos;
    const n = this.u32(`${field} length`);
    if (n > this.remaining) this.fail(`${field}: length ${n} exceeds the ${this.remaining} bytes left`, at);
    return this.bytes(n, field);
  }

  /** `u32` length then UTF-8; invalid UTF-8 is rejected. */
  string(field: string): string {
    const at = this.#pos;
    const raw = this.bytestring(field);
    try {
      return UTF8_STRICT.decode(raw);
    } catch {
      return this.fail(`${field}: invalid UTF-8`, at);
    }
  }

  /** A 0/1 option tag followed by the value when present. Any other tag is rejected. */
  option<T>(field: string, read: () => T): T | null {
    const at = this.#pos;
    const tag = this.u8(`${field} tag`);
    if (tag === 0) return null;
    if (tag === 1) return read();
    return this.fail(`${field}: unknown option tag ${tag}`, at);
  }

  /** Reject trailing bytes. */
  end(): void {
    if (this.remaining !== 0) this.fail(`${this.remaining} trailing byte(s)`);
  }
}
