import { serializeTypeValue } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { BYTE_ARRAY_SCHEMA_TAG, byteArrayTypeSchema, toBase64 } from '../src/wallet/rawParameter.js';
import { registerKeyParam } from './payloads.js';

describe('byteArrayTypeSchema', () => {
  it('is tag 30 followed by the length as u32 little-endian', () => {
    expect([...byteArrayTypeSchema(3)]).toEqual([BYTE_ARRAY_SCHEMA_TAG, 3, 0, 0, 0]);
    expect([...byteArrayTypeSchema(0x01020304)]).toEqual([30, 4, 3, 2, 1]);
    expect(() => byteArrayTypeSchema(-1)).toThrow(RangeError);
    expect(() => byteArrayTypeSchema(1.5)).toThrow(RangeError);
  });

  it('makes the SDK serializer (the one the wallet uses) emit the codec bytes unchanged', () => {
    const hex = registerKeyParam();
    const schema = byteArrayTypeSchema(hex.length / 2);
    const out = serializeTypeValue(hex, schema.buffer as ArrayBuffer);
    expect(Buffer.from(out.buffer).toString('hex')).toBe(hex);
  });

  it('base64-encodes the schema for the wallet API', () => {
    expect(toBase64(byteArrayTypeSchema(3))).toBe(Buffer.from([30, 3, 0, 0, 0]).toString('base64'));
  });
});
