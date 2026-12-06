/** The RFC 8941 subset the AAuth headers use, and compact JWS decoding. */
import { base64urlEncode, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { AAuthError, decodeJws, parseDictionary, serializeInnerList } from '../src/index.js';
import { isToken } from '../src/sfv.js';

describe('parseDictionary', () => {
  it('reads the three AAuth headers', () => {
    const input = parseDictionary('sig=("@method" "@authority" "@path" "signature-key");created=1618884473;keyid="k-1"').get('sig');
    expect(input?.kind).toBe('list');
    if (input?.kind !== 'list') throw new Error('unreachable');
    expect(input.items.map((i) => i.value)).toEqual(['@method', '@authority', '@path', 'signature-key']);
    expect(input.params.get('created')).toBe(1618884473);
    expect(serializeInnerList(input)).toBe('("@method" "@authority" "@path" "signature-key");created=1618884473;keyid="k-1"');

    const sig = parseDictionary('sig=:AAEC/w==:').get('sig');
    expect(sig?.kind === 'item' && sig.value).toEqual(Uint8Array.of(0, 1, 2, 255));

    const key = parseDictionary('sig=hwk;alg="Ed25519";kty="OKP";crv="Ed25519";x="abc_-"').get('sig');
    if (key?.kind !== 'item') throw new Error('unreachable');
    expect(isToken(key.value) && key.value.token).toBe('hwk');
    expect(key.params.get('x')).toBe('abc_-');

    const jwt = parseDictionary('sig=jwt;jwt="a.b.c"').get('sig');
    if (jwt?.kind !== 'item') throw new Error('unreachable');
    expect(isToken(jwt.value) && jwt.value.token).toBe('jwt');
    expect(jwt.params.get('jwt')).toBe('a.b.c');
  });

  it('reads several members, flags, escapes and whitespace', () => {
    const d = parseDictionary(' a=1, b;x, c="q\\"\\\\" ,d=?0 ');
    expect([...d.keys()]).toEqual(['a', 'b', 'c', 'd']);
    expect(d.get('b')).toEqual({ kind: 'item', value: true, params: new Map([['x', true]]) });
    expect(d.get('c')?.kind === 'item' && d.get('c')?.params.size).toBe(0);
    const c = d.get('c');
    expect(c?.kind === 'item' && c.value).toBe('q"\\');
    expect(parseDictionary('').size).toBe(0);
  });

  it('refuses what is not a dictionary', () => {
    for (const bad of ['sig=', 'Sig=1', 'a=1,', 'a=1 b=2', 'a="x', 'a="é"', 'a=:@@:', 'a=1.5', 'a=("x""y")', 'a=?2', 'a="\\n"', 'x'.repeat(20_000)]) {
      expect(() => parseDictionary(bad), bad.slice(0, 20)).toThrow(AAuthError);
    }
  });
});

describe('decodeJws', () => {
  const part = (v: unknown): string => base64urlEncode(utf8(JSON.stringify(v)));

  it('splits a compact JWS and keeps the signing input', () => {
    const t = `${part({ alg: 'Ed25519' })}.${part({ sub: 'x' })}.${base64urlEncode(new Uint8Array(64))}`;
    const d = decodeJws(t);
    expect(d.header).toEqual({ alg: 'Ed25519' });
    expect(d.payload).toEqual({ sub: 'x' });
    expect(new TextDecoder().decode(d.signingInput)).toBe(t.slice(0, t.lastIndexOf('.')));
    expect(d.signature.length).toBe(64);
  });

  it('refuses a malformed token', () => {
    const ok = part({ a: 1 });
    for (const bad of ['', 'a.b', `${ok}.${ok}`, `${ok}.${ok}.${ok}.x`, `${ok}.${part([1])}.AA`, `${ok}.bm90IGpzb24.AA`, `${ok}=.${ok}.AA`, `${ok}.${ok}.${'A'.repeat(9000)}`]) {
      expect(() => decodeJws(bad)).toThrow(expect.objectContaining({ code: 'malformed_token' }));
    }
  });
});
