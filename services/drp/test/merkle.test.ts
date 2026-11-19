import { sha256, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { commitBody, DrpError, leafHash, merkleRoot, packFields } from '../src/index.js';
import { KEY_1, KEY_2 } from './fixtures.js';

const body = { b: { 'x/y': 'v', 'm~n': 2 }, a: [true, null, 'z'], c: [], d: {} };

describe('packFields', () => {
  it('flattens every scalar with its JSON Pointer, sorted by path', () => {
    expect(packFields(body)).toEqual([
      { path: '/a/0', value: 'true' },
      { path: '/a/1', value: 'null' },
      { path: '/a/2', value: '"z"' },
      { path: '/b/m~0n', value: '2' },
      { path: '/b/x~1y', value: '"v"' },
      { path: '/c', value: '[]' },
      { path: '/d', value: '{}' },
    ]);
  });

  it('does not depend on key order', () => {
    expect(packFields({ d: {}, c: [], a: [true, null, 'z'], b: { 'm~n': 2, 'x/y': 'v' } })).toEqual(packFields(body));
  });

  it('refuses values that are not JSON', () => {
    expect(() => packFields({ a: 1n })).toThrow(DrpError);
    expect(() => packFields({ a: Number.NaN })).toThrow(DrpError);
  });
});

describe('keyed leaves', () => {
  const field = { path: '/subjects/0/owner', value: '"3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE"' };

  it('are deterministic: same key and value, same leaf', () => {
    expect(toHex(leafHash(KEY_1, field))).toBe(toHex(leafHash(Uint8Array.from(KEY_1), { ...field })));
  });

  it('differ with another key (salt)', () => {
    expect(toHex(leafHash(KEY_1, field))).not.toBe(toHex(leafHash(KEY_2, field)));
  });

  it('bind the path as well as the value', () => {
    expect(toHex(leafHash(KEY_1, field))).not.toBe(toHex(leafHash(KEY_1, { ...field, path: '/subjects/1/owner' })));
    expect(toHex(leafHash(KEY_1, field))).not.toBe(toHex(leafHash(KEY_1, { ...field, value: '"other"' })));
  });

  it('cannot be confused across the path/value boundary', () => {
    expect(toHex(leafHash(KEY_1, { path: '/a', value: '"bc"' }))).not.toBe(toHex(leafHash(KEY_1, { path: '/a"', value: 'bc"' })));
  });

  it('need a 32-byte key', () => {
    expect(() => leafHash(new Uint8Array(31), field)).toThrow(/32 bytes/);
  });
});

describe('merkleRoot', () => {
  const leaves = [1, 2, 3].map((i) => sha256(Uint8Array.of(i)));
  const L = (x: Uint8Array) => sha256(Uint8Array.of(0), x);
  const N = (a: Uint8Array, b: Uint8Array) => sha256(Uint8Array.of(1), a, b);

  it('domain-separates leaves and nodes and carries an odd node up', () => {
    const [a, b, c] = leaves as [Uint8Array, Uint8Array, Uint8Array];
    expect(toHex(merkleRoot([a]))).toBe(toHex(L(a)));
    expect(toHex(merkleRoot([a, b]))).toBe(toHex(N(L(a), L(b))));
    expect(toHex(merkleRoot([a, b, c]))).toBe(toHex(N(N(L(a), L(b)), L(c))));
  });

  it('refuses an empty tree', () => {
    expect(() => merkleRoot([])).toThrow(DrpError);
  });
});

describe('commitBody', () => {
  it('same body and key: same root; another key: another root', () => {
    const a = commitBody(body, KEY_1);
    expect(commitBody(structuredClone(body), KEY_1)).toEqual(a);
    expect(commitBody(body, KEY_2).root).not.toBe(a.root);
    expect(a.leafCount).toBe(7);
  });

  it('changes when any value changes', () => {
    expect(commitBody({ ...body, a: [true, null, 'y'] }, KEY_1).root).not.toBe(commitBody(body, KEY_1).root);
  });
});
