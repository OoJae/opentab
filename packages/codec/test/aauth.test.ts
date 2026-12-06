/**
 * The AAuth request signature base (RFC 9421 as AAuth -11 profiles it): byte-exact, one line per
 * component, and never confusable with a ccd-tab, CIS-8, agent card or EIP-191 message.
 */
import { describe, expect, it } from 'vitest';
import {
  aauthCoveredComponents,
  aauthPartsFor,
  type AAuthRequestParts,
  aauthSignatureBase,
  aauthSignatureHeaders,
  aauthSignatureKeyValue,
  base64Decode,
  base64Encode,
  base64urlEncode,
  CodecError,
  contentDigestValue,
  DOMAIN_TAGS,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  fromUtf8,
  httpSignatureBase,
  sha256,
  utf8,
} from '../src/index.js';
import { BUYER_SESSION_PUB, BUYER_SESSION_SEED } from './helpers.js';

/** A stand-in agent token (only its characters matter here), built so no token literal is committed. */
const TOKEN = [base64urlEncode(utf8('{"alg":"Ed25519"}')), base64urlEncode(utf8('{"sub":"x"}')), 'c2ln'].join('.');

function parts(over: Partial<AAuthRequestParts> = {}): AAuthRequestParts {
  return {
    method: 'POST',
    authority: 'meter.example.com',
    path: '/v1/quote',
    query: null,
    contentType: 'application/json',
    contentDigest: sha256(utf8('{"q":1}')),
    created: 1_800_000_000,
    signatureKey: { scheme: 'jwt', token: TOKEN },
    ...over,
  };
}

describe('base64 (RFC 8941 byte sequences)', () => {
  it('round-trips every length and refuses what is not canonical', () => {
    for (let n = 0; n < 70; n++) {
      const b = sha256(utf8(`b${n}`)).slice(0, n % 33);
      expect(base64Decode(base64Encode(b))).toEqual(b);
      expect(base64Encode(b)).toBe(Buffer.from(b).toString('base64'));
    }
    expect(() => base64Decode('abc')).toThrow(CodecError);
    expect(() => base64Decode('ab-_')).toThrow(CodecError);
    expect(() => base64Decode('QR==')).toThrow(/trailing bits/);
  });
});

describe('the signature base', () => {
  it('is the RFC 9421 base (Appendix B.2.6, the ed25519 test key)', () => {
    // RFC 9421 B.1.4 test-key-ed25519 (published in the RFC; TEST ONLY).
    const der = base64Decode('MC4CAQAwBQYDK2VwBCIEIJ+DYvh6SEqVTm50DFtMDoQikTmiCqirVv9mWG9qfSnF');
    const seed = der.slice(der.length - 32);
    const base = httpSignatureBase(
      [
        ['date', 'Tue, 20 Apr 2021 02:07:55 GMT'],
        ['@method', 'POST'],
        ['@path', '/foo'],
        ['@authority', 'example.com'],
        ['content-type', 'application/json'],
        ['content-length', '18'],
      ],
      '("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
    );
    const sig = 'wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==';
    expect(base64Encode(ed25519Sign(base, seed))).toBe(sig);
  });

  it('covers method, authority, path, body and the token, in the reference order', () => {
    const p = parts();
    expect(fromUtf8(aauthSignatureBase(p))).toBe(
      [
        '"@method": POST',
        '"@authority": meter.example.com',
        '"@path": /v1/quote',
        '"content-type": application/json',
        `"content-digest": sha-256=:${base64Encode(p.contentDigest!)}:`,
        `"signature-key": sig=jwt;jwt="${TOKEN}"`,
        '"@signature-params": ("@method" "@authority" "@path" "content-type" "content-digest" "signature-key");created=1800000000',
      ].join('\n'),
    );
    const get = parts({ method: 'GET', query: 'a=1&b=2', contentType: null, contentDigest: null });
    expect(aauthCoveredComponents(get)).toEqual(['@method', '@authority', '@path', '@query', 'signature-key']);
    expect(fromUtf8(aauthSignatureBase(get))).toContain('\n"@query": ?a=1&b=2\n');
  });

  it('presents the key inline for enrolment, as the reference SDK does', () => {
    const key = { scheme: 'hwk', publicKey: BUYER_SESSION_PUB } as const;
    expect(aauthSignatureKeyValue(key)).toBe(`sig=hwk;alg="Ed25519";kty="OKP";crv="Ed25519";x="${base64urlEncode(BUYER_SESSION_PUB)}"`);
    expect(aauthPartsFor({ ...parts(), token: null }, BUYER_SESSION_PUB).signatureKey).toEqual(key);
    expect(aauthPartsFor({ ...parts(), token: TOKEN }, BUYER_SESSION_PUB).signatureKey).toEqual({ scheme: 'jwt', token: TOKEN });
  });

  it('starts with "@method", so it is never another signed message', () => {
    const base = aauthSignatureBase(parts());
    const text = fromUtf8(base);
    expect(text.startsWith('"@method": ')).toBe(true);
    for (const tag of Object.values(DOMAIN_TAGS)) expect(text.startsWith(tag)).toBe(false);
    expect(text.startsWith('CIS-8/')).toBe(false);
    expect(text.startsWith('eyJ')).toBe(false);
    expect(base[0]).not.toBe(0x19);
  });

  it('refuses any part that could add or break a line', () => {
    const bad: Partial<AAuthRequestParts>[] = [
      { method: 'get' },
      { method: 'POST\n"@path": /x' },
      { authority: 'Meter.example.com' },
      { authority: 'meter.example.com\n' },
      { authority: 'a b' },
      { path: 'v1' },
      { path: '/v1\n"x": y' },
      { path: '/a"b' },
      { query: 'a=é' },
      { contentType: 'application/json\r\nx: y' },
      { contentDigest: new Uint8Array(31) },
      { created: -1 },
      { created: 1.5 },
      { signatureKey: { scheme: 'jwt', token: 'not a jws' } },
      { signatureKey: { scheme: 'jwt', token: `${TOKEN}"\n` } },
      { signatureKey: { scheme: 'jwt', token: `a.${'b'.repeat(8200)}.c` } },
      { signatureKey: { scheme: 'hwk', publicKey: new Uint8Array(33) } },
    ];
    for (const over of bad) expect(() => aauthSignatureBase(parts(over)), JSON.stringify(Object.keys(over))).toThrow(CodecError);
    expect(() => httpSignatureBase([['x', 'a\nb']], '()')).toThrow(CodecError);
  });

  it('gives the headers a verifier rebuilds the same base from', () => {
    const p = parts();
    const sig = ed25519Sign(aauthSignatureBase(p), BUYER_SESSION_SEED);
    const h = aauthSignatureHeaders(p, sig);
    expect(h['signature-input']).toBe('sig=("@method" "@authority" "@path" "content-type" "content-digest" "signature-key");created=1800000000');
    expect(h['signature']).toBe(`sig=:${base64Encode(sig)}:`);
    expect(h['signature-key']).toBe(`sig=jwt;jwt="${TOKEN}"`);
    expect(h['content-digest']).toBe(contentDigestValue(p.contentDigest!));
    expect(ed25519Verify(sig, aauthSignatureBase(p), ed25519PublicKey(BUYER_SESSION_SEED))).toBe(true);
    expect(aauthSignatureHeaders(parts({ contentType: null, contentDigest: null }), sig)['content-digest']).toBeUndefined();
    expect(() => aauthSignatureHeaders(p, sig.slice(1))).toThrow(CodecError);
  });
});
