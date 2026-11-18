/**
 * Field codecs for the spec §1 types and a small struct/message toolkit.
 *
 * Each wire structure is declared once as an ordered field list. The same list
 * drives encoding, decoding, fixed-size computation and introspection (tests and
 * golden-vector loaders walk `desc`), so field order can never drift between the
 * encoder and the decoder.
 */
import { type ContractAddress, contractAddress } from './address.js';
import { ascii, CodecError, fromUtf8, Reader, utf8, Writer } from './bytes.js';
import { ed25519Sign, ed25519Verify, sha256, type VerifyOptions } from './crypto.js';

export type BytesRole = 'hash' | 'account' | 'publicKey' | 'signature' | 'moduleRef';

export type CodecDesc =
  | { readonly kind: 'u8' | 'u16' | 'u32' | 'u64' | 'bool' }
  | { readonly kind: 'string' | 'bytestring' | 'agentTokenId' | 'contractAddress' }
  | { readonly kind: 'bytes'; readonly length: number; readonly role: BytesRole }
  | { readonly kind: 'option'; readonly inner: AnyFieldCodec }
  | { readonly kind: 'vec'; readonly inner: AnyFieldCodec; readonly countBytes: 2 | 4 }
  | { readonly kind: 'array'; readonly inner: AnyFieldCodec; readonly length: number }
  | { readonly kind: 'struct'; readonly name: string; readonly fields: ReadonlyArray<readonly [string, AnyFieldCodec]> }
  | { readonly kind: 'enum'; readonly name: string; readonly variants: ReadonlyArray<EnumVariantDesc> };

export interface EnumVariantDesc {
  readonly tag: number;
  readonly name: string;
  readonly payload: AnyFieldCodec | null;
}

export interface FieldCodec<V> {
  readonly desc: CodecDesc;
  /** Encoded size in bytes when it is fixed, otherwise null. */
  readonly size: number | null;
  write(w: Writer, value: V, what: string): void;
  read(r: Reader, what: string): V;
}

export type AnyFieldCodec = FieldCodec<any>;

/** Ordered `[field, codec]` pairs whose codec types are checked against `T`. */
export type StructFields<T> = ReadonlyArray<
  { [K in keyof T & string]: readonly [K, FieldCodec<T[K]>] }[keyof T & string]
>;

// ---------------------------------------------------------------------------
// Primitive codecs (spec §1)

export const u8: FieldCodec<number> = {
  desc: { kind: 'u8' },
  size: 1,
  write: (w, v, what) => void w.u8(v, what),
  read: (r, what) => r.u8(what),
};

export const u16: FieldCodec<number> = {
  desc: { kind: 'u16' },
  size: 2,
  write: (w, v, what) => void w.u16(v, what),
  read: (r, what) => r.u16(what),
};

export const u32: FieldCodec<number> = {
  desc: { kind: 'u32' },
  size: 4,
  write: (w, v, what) => void w.u32(v, what),
  read: (r, what) => r.u32(what),
};

export const u64: FieldCodec<bigint> = {
  desc: { kind: 'u64' },
  size: 8,
  write: (w, v, what) => void w.u64(v, what),
  read: (r, what) => r.u64(what),
};

/** microCCD as u64. */
export const amount = u64;
/** Milliseconds since the Unix epoch as u64. */
export const timestamp = u64;

/** A `u8` that must be 0 or 1. */
export const bool: FieldCodec<boolean> = {
  desc: { kind: 'bool' },
  size: 1,
  write: (w, v, what) => {
    if (typeof v !== 'boolean') throw new CodecError(`${what} must be a boolean`);
    w.u8(v ? 1 : 0, what);
  },
  read: (r, what) => {
    const b = r.u8(what);
    if (b > 1) throw new CodecError(`${what}: invalid boolean byte ${b}`);
    return b === 1;
  },
};

function fixedBytes(length: number, role: BytesRole): FieldCodec<Uint8Array> {
  return {
    desc: { kind: 'bytes', length, role },
    size: length,
    write: (w, v, what) => void w.fixed(v, length, what),
    read: (r, what) => r.raw(length, what),
  };
}

export const hash = fixedBytes(32, 'hash');
export const accountAddress = fixedBytes(32, 'account');
export const publicKeyEd25519 = fixedBytes(32, 'publicKey');
export const signatureEd25519 = fixedBytes(64, 'signature');
export const moduleRef = fixedBytes(32, 'moduleRef');

export const contractAddressCodec: FieldCodec<ContractAddress> = {
  desc: { kind: 'contractAddress' },
  size: 16,
  write: (w, v, what) => {
    if (v === null || typeof v !== 'object') throw new CodecError(`${what} must be a ContractAddress`);
    w.u64(v.index, `${what}.index`).u64(v.subindex, `${what}.subindex`);
  },
  read: (r, what) => contractAddress(r.u64(`${what}.index`), r.u64(`${what}.subindex`)),
};

/** First byte of the CIS-2 `TokenIdU64` wire form (it is the token id's length). */
export const TOKEN_ID_U64_PREFIX = 8;

/** CIS-2 `TokenIdU64` wire form: the byte 8, then the id as u64. */
export const agentTokenId: FieldCodec<bigint> = {
  desc: { kind: 'agentTokenId' },
  size: 9,
  write: (w, v, what) => void w.u8(TOKEN_ID_U64_PREFIX).u64(v, what),
  read: (r, what) => {
    const len = r.u8(`${what} length`);
    if (len !== TOKEN_ID_U64_PREFIX) {
      throw new CodecError(`${what}: expected TokenIdU64 length byte 8, got ${len}`);
    }
    return r.u64(what);
  },
};

/** `u32` byte length, then UTF-8. */
export const string: FieldCodec<string> = {
  desc: { kind: 'string' },
  size: null,
  write: (w, v, what) => void w.string(v, what),
  read: (r, what) => r.string(what),
};

/** `u32` length, then raw bytes. */
export const bytestring: FieldCodec<Uint8Array> = {
  desc: { kind: 'bytestring' },
  size: null,
  write: (w, v, what) => void w.bytestring(v, what),
  read: (r, what) => r.bytestring(what),
};

/** A string with a `u16` byte length (concordium-std entrypoint names, CIS-2 metadata URLs). */
export const string16: FieldCodec<string> = {
  desc: { kind: 'string' },
  size: null,
  write: (w, v, what) => {
    if (typeof v !== 'string') throw new CodecError(`${what} must be a string`);
    const bytes = utf8(v);
    w.u16(bytes.length, `${what} length`).raw(bytes);
  },
  read: (r, what) => fromUtf8(r.raw(r.u16(`${what} length`), what)),
};

/** Bytes with a `u16` length (concordium-std `OwnedParameter`). */
export const bytes16: FieldCodec<Uint8Array> = {
  desc: { kind: 'bytestring' },
  size: null,
  write: (w, v, what) => {
    if (!(v instanceof Uint8Array)) throw new CodecError(`${what} must be a Uint8Array`);
    w.u16(v.length, `${what} length`).raw(v);
  },
  read: (r, what) => r.raw(r.u16(`${what} length`), what),
};

/** `0` for absent, or `1` followed by the value. `null` is absent. */
export function option<V>(inner: FieldCodec<V>): FieldCodec<V | null> {
  return {
    desc: { kind: 'option', inner },
    size: null,
    write: (w, v, what) => {
      if (v === undefined) throw new CodecError(`${what} must be null (absent) or a value`);
      if (v === null) {
        w.u8(0);
      } else {
        w.u8(1);
        inner.write(w, v, what);
      }
    },
    read: (r, what) => {
      const t = r.u8(`${what} option tag`);
      if (t === 0) return null;
      if (t !== 1) throw new CodecError(`${what}: invalid option tag ${t}`);
      return inner.read(r, what);
    },
  };
}

/**
 * A count, then the elements. Contract parameters use a `u16` count (spec §1); the
 * registries use `u32` counts. `maxCount` bounds what a decoder accepts.
 */
export function vec<V>(inner: FieldCodec<V>, countBytes: 2 | 4 = 2, maxCount?: number): FieldCodec<V[]> {
  return {
    desc: { kind: 'vec', inner, countBytes },
    size: null,
    write: (w, v, what) => {
      if (!Array.isArray(v)) throw new CodecError(`${what} must be an array`);
      if (maxCount !== undefined && v.length > maxCount) {
        throw new CodecError(`${what}: at most ${maxCount} elements, got ${v.length}`);
      }
      if (countBytes === 2) w.u16(v.length, `${what} count`);
      else w.u32(v.length, `${what} count`);
      v.forEach((item, i) => inner.write(w, item, `${what}[${i}]`));
    },
    read: (r, what) => {
      const n = countBytes === 2 ? r.u16(`${what} count`) : r.u32(`${what} count`);
      if (maxCount !== undefined && n > maxCount) {
        throw new CodecError(`${what}: at most ${maxCount} elements, got ${n}`);
      }
      // Every element takes at least one byte; reject impossible counts before allocating.
      if (n > r.remaining || (inner.size !== null && n * inner.size > r.remaining)) {
        throw new CodecError(`${what}: count ${n} exceeds the remaining input`);
      }
      const out: V[] = [];
      for (let i = 0; i < n; i++) out.push(inner.read(r, `${what}[${i}]`));
      return out;
    },
  };
}

/** A fixed-length array `[T; 3]`: three elements, no count. */
export function array3<V>(inner: FieldCodec<V>): FieldCodec<[V, V, V]> {
  return {
    desc: { kind: 'array', inner, length: 3 },
    size: inner.size === null ? null : inner.size * 3,
    write: (w, v, what) => {
      if (!Array.isArray(v) || v.length !== 3) throw new CodecError(`${what} must have exactly 3 elements`);
      v.forEach((item, i) => inner.write(w, item, `${what}[${i}]`));
    },
    read: (r, what) => [inner.read(r, `${what}[0]`), inner.read(r, `${what}[1]`), inner.read(r, `${what}[2]`)],
  };
}

export function struct<T extends object>(name: string, fields: StructFields<T>): FieldCodec<T> {
  let size: number | null = 0;
  for (const [, c] of fields) size = size === null || c.size === null ? null : size + c.size;
  const list = fields as ReadonlyArray<readonly [string, AnyFieldCodec]>;
  return {
    desc: { kind: 'struct', name, fields: list },
    size,
    write: (w, value, what) => {
      if (value === null || typeof value !== 'object') throw new CodecError(`${what} must be an object`);
      const rec = value as Record<string, unknown>;
      for (const [key, c] of list) c.write(w, rec[key], `${what}.${key}`);
    },
    read: (r, what) => {
      const out: Record<string, unknown> = {};
      for (const [key, c] of list) out[key] = c.read(r, `${what}.${key}`);
      return out as T;
    },
  };
}

/** A `u8` that indexes into a list of names (unit-only enum). */
export function u8Enum<const N extends readonly string[]>(name: string, names: N): FieldCodec<N[number]> {
  return {
    desc: { kind: 'enum', name, variants: names.map((n, tag) => ({ tag, name: n, payload: null })) },
    size: 1,
    write: (w, v, what) => {
      const tag = names.indexOf(v);
      if (tag < 0) throw new CodecError(`${what}: unknown ${name} ${JSON.stringify(v)}`);
      w.u8(tag, what);
    },
    read: (r, what) => {
      const tag = r.u8(what);
      const v = names[tag];
      if (v === undefined) throw new CodecError(`${what}: unknown ${name} tag ${tag}`);
      return v;
    },
  };
}

/** Encodes one value with a field codec. */
export function encodeWith<V>(codec: FieldCodec<V>, value: V, what = 'value'): Uint8Array {
  const w = new Writer();
  codec.write(w, value, what);
  return w.toBytes();
}

/** Decodes one value with a field codec; trailing bytes are an error. */
export function decodeWith<V>(codec: FieldCodec<V>, bytes: Uint8Array, what = 'value'): V {
  const r = new Reader(bytes);
  const v = codec.read(r, what);
  r.end(what);
  return v;
}

// ---------------------------------------------------------------------------
// ExternalKeyId (CIS-8 form)

export interface ExternalKeyId {
  /** CAIP-style chain namespace, e.g. `ccdtab:session-v1`. */
  namespace: string;
  /** e.g. `ed25519`. */
  keyType: string;
  /** Raw key bytes. */
  publicKey: Uint8Array;
}

export const externalKeyId = struct<ExternalKeyId>('ExternalKeyId', [
  ['namespace', string],
  ['keyType', string],
  ['publicKey', bytestring],
]);

export function encodeExternalKeyId(key: ExternalKeyId): Uint8Array {
  return encodeWith(externalKeyId, key, 'ExternalKeyId');
}

export function decodeExternalKeyId(bytes: Uint8Array): ExternalKeyId {
  return decodeWith(externalKeyId, bytes, 'ExternalKeyId');
}

/**
 * The spec §1 field codecs in one namespace, for building or inspecting wire structures:
 * `encodeWith(wire.u64, 5n)`, `struct('X', [['a', wire.hash], ['b', wire.option(wire.u16)]])`.
 */
export const wire = Object.freeze({
  u8,
  u16,
  u32,
  u64,
  amount,
  timestamp,
  bool,
  hash,
  accountAddress,
  publicKeyEd25519,
  signatureEd25519,
  moduleRef,
  contractAddress: contractAddressCodec,
  agentTokenId,
  string,
  bytestring,
  string16,
  bytes16,
  externalKeyId,
  option,
  vec,
  array3,
  struct,
  u8Enum,
});

// ---------------------------------------------------------------------------
// Domain-tagged signed messages (spec §2)

export interface MessageCodec<T> {
  /** e.g. `VoucherV1`. */
  readonly name: string;
  /** ASCII domain tag, e.g. `CCD-TAB/v1/voucher`. */
  readonly tag: string;
  /** Codec for the fields after the tag (the "body" that contract parameters embed). */
  readonly body: FieldCodec<T>;
  /** Full message size (tag + body) when fixed, otherwise null. */
  readonly size: number | null;
  /** Domain tag ‖ body: the exact bytes that are signed and hashed. */
  encode(value: T): Uint8Array;
  /** Parses tag ‖ body strictly (wrong tag or trailing bytes throw). */
  decode(bytes: Uint8Array): T;
  encodeBody(value: T): Uint8Array;
  decodeBody(bytes: Uint8Array): T;
  /** H(tag ‖ body). */
  hash(value: T): Uint8Array;
  sign(value: T, seed: Uint8Array): Uint8Array;
  verify(value: T, signature: Uint8Array, publicKey: Uint8Array, options?: VerifyOptions): boolean;
}

export function defineMessage<T extends object>(name: string, tag: string, fields: StructFields<T>): MessageCodec<T> {
  const tagBytes = ascii(tag);
  const body = struct<T>(name, fields);
  const encode = (value: T): Uint8Array => {
    const w = new Writer();
    w.raw(tagBytes);
    body.write(w, value, name);
    return w.toBytes();
  };
  return {
    name,
    tag,
    body,
    size: body.size === null ? null : tagBytes.length + body.size,
    encode,
    decode: (bytes) => {
      const r = new Reader(bytes);
      r.expect(tagBytes, `${name} domain tag`);
      const v = body.read(r, name);
      r.end(name);
      return v;
    },
    encodeBody: (value) => encodeWith(body, value, name),
    decodeBody: (bytes) => decodeWith(body, bytes, name),
    hash: (value) => sha256(encode(value)),
    sign: (value, seed) => ed25519Sign(encode(value), seed),
    verify: (value, signature, publicKey, options) => ed25519Verify(signature, encode(value), publicKey, options),
  };
}
