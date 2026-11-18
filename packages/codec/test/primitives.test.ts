import { describe, expect, it } from 'vitest';
import {
  CodecError,
  contractAddress,
  decodeExternalKeyId,
  decodeWith,
  encodeExternalKeyId,
  encodeWith,
  fromHex,
  Reader,
  toHex,
  U64_MAX,
  utf8,
  Writer,
  wire,
} from '../src/index.js';

const {
  accountAddress,
  agentTokenId,
  amount,
  bool,
  bytestring,
  contractAddress: contractAddressCodec,
  hash,
  option,
  string,
  timestamp,
  u8,
  u16,
  u32,
  u64,
  vec,
} = wire;

describe('integers are little-endian', () => {
  it('u8/u16/u32/u64', () => {
    expect(toHex(encodeWith(u8, 0xab))).toBe('ab');
    expect(toHex(encodeWith(u16, 0x1234))).toBe('3412');
    expect(toHex(encodeWith(u32, 0x12345678))).toBe('78563412');
    expect(toHex(encodeWith(u64, 0x0102030405060708n))).toBe('0807060504030201');
    expect(toHex(encodeWith(u64, U64_MAX))).toBe('ffffffffffffffff');
  });

  it('Amount and Timestamp are u64', () => {
    // 1 CCD = 1,000,000 microCCD
    expect(toHex(encodeWith(amount, 1_000_000n))).toBe('40420f0000000000');
    expect(toHex(encodeWith(timestamp, 1_795_000_000_000n))).toBe(toHex(encodeWith(u64, 1_795_000_000_000n)));
  });

  it('round-trips the extremes', () => {
    for (const v of [0n, 1n, 2n ** 53n + 1n, U64_MAX]) expect(decodeWith(u64, encodeWith(u64, v))).toBe(v);
    for (const v of [0, 1, 0xffff]) expect(decodeWith(u16, encodeWith(u16, v))).toBe(v);
    for (const v of [0, 0xffff_ffff]) expect(decodeWith(u32, encodeWith(u32, v))).toBe(v);
  });

  it('rejects out-of-range and non-integer values', () => {
    expect(() => encodeWith(u8, 256)).toThrow(CodecError);
    expect(() => encodeWith(u16, -1)).toThrow(CodecError);
    expect(() => encodeWith(u32, 2 ** 32)).toThrow(CodecError);
    expect(() => encodeWith(u32, 1.5)).toThrow(CodecError);
    expect(() => encodeWith(u64, -1n)).toThrow(CodecError);
    expect(() => encodeWith(u64, U64_MAX + 1n)).toThrow(CodecError);
    expect(() => encodeWith(u64, '1' as unknown as bigint)).toThrow(CodecError);
  });

  it('the Writer keeps every integer intact when it grows past its initial capacity', () => {
    // Regression: integer writes used to land in the pre-growth DataView.
    for (const pad of [250, 251, 252, 253, 254, 255, 256, 509, 510, 511]) {
      const w = new Writer().raw(new Uint8Array(pad).fill(0xee));
      w.u8(0x11).u16(0x2233).u32(0x44556677).u64(0x8899aabbccddeeffn);
      const out = w.toBytes();
      expect(out.length).toBe(pad + 15);
      expect(toHex(out.subarray(pad))).toBe('11' + '3322' + '77665544' + 'ffeeddccbbaa9988');
      expect(out.subarray(0, pad).every((b) => b === 0xee)).toBe(true);
    }
    const big = new Writer();
    for (let i = 0; i < 200; i++) big.u64(BigInt(i));
    const r = new Reader(big.toBytes());
    for (let i = 0; i < 200; i++) expect(r.u64()).toBe(BigInt(i));
  });

  it('the Writer accepts safe-integer numbers for u64 but not unsafe ones', () => {
    expect(toHex(new Writer().u64(5).toBytes())).toBe('0500000000000000');
    expect(() => new Writer().u64(2 ** 53)).toThrow(CodecError);
  });
});

describe('fixed-size byte fields', () => {
  it('Hash and AccountAddress are 32 raw bytes', () => {
    const h = new Uint8Array(32).fill(7);
    expect(encodeWith(hash, h)).toEqual(h);
    expect(encodeWith(accountAddress, h)).toEqual(h);
    expect(() => encodeWith(hash, new Uint8Array(31))).toThrow(CodecError);
    expect(() => decodeWith(hash, new Uint8Array(33))).toThrow(/trailing/);
  });

  it('ContractAddress is index u64 then subindex u64', () => {
    const bytes = encodeWith(contractAddressCodec, contractAddress(12802n, 3n));
    expect(toHex(bytes)).toBe('0232000000000000' + '0300000000000000');
    expect(decodeWith(contractAddressCodec, bytes)).toEqual({ index: 12802n, subindex: 3n });
  });

  it('AgentTokenId is the byte 8 then the id as u64 (CIS-2 TokenIdU64)', () => {
    expect(toHex(encodeWith(agentTokenId, 10n))).toBe('080a00000000000000');
    expect(decodeWith(agentTokenId, fromHex('080a00000000000000'))).toBe(10n);
    expect(() => decodeWith(agentTokenId, fromHex('040a000000'))).toThrow(/length byte 8/);
  });
});

describe('String and Bytestring', () => {
  it('String is a u32 byte length then UTF-8', () => {
    expect(toHex(encodeWith(string, 'ed25519'))).toBe('07000000' + toHex(utf8('ed25519')));
    // multi-byte characters count bytes, not UTF-16 units
    expect(toHex(encodeWith(string, '€'))).toBe('03000000e282ac');
    expect(decodeWith(string, fromHex('03000000e282ac'))).toBe('€');
  });

  it('decoding is strict UTF-8 and keeps a leading BOM', () => {
    expect(() => decodeWith(string, fromHex('02000000c328'))).toThrow(/UTF-8/);
    expect(decodeWith(string, fromHex('03000000efbbbf'))).toBe('﻿');
  });

  it('encoding rejects lone surrogates', () => {
    expect(() => encodeWith(string, 'a\uD800b')).toThrow(/surrogate/);
  });

  it('Bytestring is a u32 length then raw bytes', () => {
    expect(toHex(encodeWith(bytestring, fromHex('deadbeef')))).toBe('04000000deadbeef');
    expect(() => decodeWith(bytestring, fromHex('05000000deadbeef'))).toThrow(/end of input/);
  });
});

describe('Option and Vec', () => {
  it('Option<T> is 0 for absent or 1 followed by T', () => {
    const c = option(u16);
    expect(toHex(encodeWith(c, null))).toBe('00');
    expect(toHex(encodeWith(c, 0x0102))).toBe('010201');
    expect(decodeWith(c, fromHex('00'))).toBeNull();
    expect(decodeWith(c, fromHex('010201'))).toBe(0x0102);
    expect(() => decodeWith(c, fromHex('020201'))).toThrow(/option tag/);
    expect(() => encodeWith(c, undefined as unknown as null)).toThrow(CodecError);
  });

  it('Vec<T> in contract parameters has a u16 count', () => {
    const c = vec(u32);
    expect(toHex(encodeWith(c, [1, 2]))).toBe('0200' + '01000000' + '02000000');
    expect(decodeWith(c, fromHex('0200' + '01000000' + '02000000'))).toEqual([1, 2]);
    expect(toHex(encodeWith(c, []))).toBe('0000');
  });

  it('Vec rejects counts larger than the remaining input and over its maximum', () => {
    expect(() => decodeWith(vec(u32), fromHex('ffff01000000'))).toThrow(/exceeds/);
    expect(() => encodeWith(vec(u8, 2, 2), [1, 2, 3])).toThrow(/at most 2/);
  });

  it('bool is a strict 0/1 byte', () => {
    expect(toHex(encodeWith(bool, true))).toBe('01');
    expect(decodeWith(bool, fromHex('00'))).toBe(false);
    expect(() => decodeWith(bool, fromHex('02'))).toThrow(/boolean/);
  });
});

describe('ExternalKeyId (CIS-8 form)', () => {
  it('is namespace String, key_type String, public_key Bytestring', () => {
    const key = { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: new Uint8Array(32).fill(0xaa) };
    const bytes = encodeExternalKeyId(key);
    // 4 + 17 + 4 + 7 + 4 + 32
    expect(bytes.length).toBe(68);
    expect(toHex(bytes.subarray(0, 4))).toBe('11000000');
    expect(new TextDecoder().decode(bytes.subarray(4, 21))).toBe('ccdtab:session-v1');
    expect(toHex(bytes.subarray(21, 25))).toBe('07000000');
    expect(toHex(bytes.subarray(32, 36))).toBe('20000000');
    expect(decodeExternalKeyId(bytes)).toEqual(key);
  });
});

describe('Reader strictness', () => {
  it('reports truncation with the field name', () => {
    expect(() => new Reader(new Uint8Array(3)).u32('lane')).toThrow(/lane/);
  });

  it('end() rejects trailing bytes', () => {
    const r = new Reader(fromHex('0102'));
    r.u8();
    expect(() => r.end()).toThrow(/trailing/);
  });

  it('reads from a subarray view without copying its offset wrong', () => {
    const backing = fromHex('ff0807060504030201ff');
    expect(new Reader(backing.subarray(1, 9)).u64()).toBe(0x0102030405060708n);
  });
});

describe('hex', () => {
  it('round-trips and validates', () => {
    expect(toHex(fromHex('0x00ff10'))).toBe('00ff10');
    expect(() => fromHex('abc')).toThrow(CodecError);
    expect(() => fromHex('zz')).toThrow(CodecError);
    expect(() => fromHex('00', 2)).toThrow(/expected 2 bytes/);
  });
});
