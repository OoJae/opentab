import { describe, expect, it } from 'vitest';
import {
  acceptSigningBytes,
  acceptTranscriptPart,
  agentTokenAddress,
  CodecError,
  concatBytes,
  contractAddress,
  encodeTabAgreementV1,
  type HandshakeAccept,
  type HandshakeHello,
  handshakeHash,
  helloHash,
  helloSigningBytes,
  jcs,
  jcsString,
  sha256,
  signAccept,
  signHello,
  statementsHash,
  TabAgreementV1Codec,
  TESTNET_CIS8004,
  toHex,
  utf8,
  verifyAccept,
  verifyHello,
} from '../src/index.js';
import {
  asciiBytes,
  BUYER_SESSION_PUB,
  BUYER_SESSION_SEED,
  SELLER_SESSION_PUB,
  SELLER_SESSION_SEED,
  sampleAgreement,
} from './helpers.js';

describe('JCS (RFC 8785)', () => {
  it('matches the RFC 8785 §3.2.2 example', () => {
    const input = JSON.parse(
      '{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],' +
        '"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}',
    );
    expect(jcsString(input)).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],' +
        '"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
    );
  });

  it('sorts keys by UTF-16 code units, recursively, with no whitespace', () => {
    expect(jcsString({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null }, 'é': 0, A: true })).toBe(
      '{"A":true,"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1,"é":0}',
    );
  });

  it('rejects bigint, non-finite numbers and non-plain objects', () => {
    expect(() => jcs({ amount: 1n })).toThrow(/decimal strings/);
    expect(() => jcs({ x: Number.NaN })).toThrow(CodecError);
    expect(() => jcs({ x: Number.POSITIVE_INFINITY })).toThrow(CodecError);
    expect(() => jcs({ when: new Date(0) })).toThrow(/plain objects/);
    expect(() => jcs(undefined)).toThrow(CodecError);
  });

  it('drops undefined properties like JSON.stringify', () => {
    expect(jcsString({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it('statements_hash = H(JCS(statements))', () => {
    const statements = [{ type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper: '20081118' }];
    expect(statementsHash(statements)).toEqual(sha256(utf8(jcsString(statements))));
  });
});

const sellerBadge = agentTokenAddress(TESTNET_CIS8004, 202n);
const buyerBadge = agentTokenAddress(TESTNET_CIS8004, 101n);

function sampleHello(): HandshakeHello {
  return {
    iss: { badge: buyerBadge, lineId: '7', sessionKey: toHex(BUYER_SESSION_PUB) },
    aud: { badge: sellerBadge, url: 'https://seller.example/.well-known/ccd-tab/handshake' },
    terms: { limit: '50000000', cycleMs: 3_600_000, maxLanes: 16 },
    nonce: 'b6f0c2d4e8a1',
    iat: 1_795_000_000,
    exp: 1_795_000_060,
  };
}

describe('hello (buyer)', () => {
  it('is signed over "CCD-TAB/v1/hello" ‖ JCS(body)', () => {
    const hello = sampleHello();
    const bytes = helloSigningBytes(hello);
    expect(bytes.subarray(0, 16)).toEqual(asciiBytes('CCD-TAB/v1/hello'));
    expect(new TextDecoder().decode(bytes.subarray(16))).toBe(jcsString(hello));
    const sig = signHello(hello, BUYER_SESSION_SEED);
    expect(verifyHello(hello, sig, BUYER_SESSION_PUB)).toBe(true);
    // Key order does not matter: JCS canonicalizes it.
    const reordered = { exp: hello.exp, iat: hello.iat, nonce: hello.nonce, terms: hello.terms, aud: hello.aud, iss: hello.iss };
    expect(verifyHello(reordered, sig, BUYER_SESSION_PUB)).toBe(true);
    // Any change breaks it.
    expect(verifyHello({ ...hello, aud: { ...hello.aud, url: 'https://evil.example/' } }, sig, BUYER_SESSION_PUB)).toBe(false);
    expect(verifyHello(hello, sig, SELLER_SESSION_PUB)).toBe(false);
  });

  it('a hello signature does not verify as an accept', () => {
    const hello = sampleHello();
    const sig = signHello(hello, BUYER_SESSION_SEED);
    expect(verifyAccept(hello as unknown as HandshakeAccept, sig, BUYER_SESSION_PUB)).toBe(false);
  });

  it('helloHash = H(JCS(hello))', () => {
    expect(helloHash(sampleHello())).toEqual(sha256(jcs(sampleHello())));
  });
});

describe('accept (seller) and the transcript hash', () => {
  it('handshake_hash = H(JCS(hello) ‖ JCS(accept without agreement and sellerSig))', () => {
    const hello = sampleHello();
    const partial = { helloHash: toHex(helloHash(hello)), iat: 1_795_000_001 };
    const hh = handshakeHash(hello, partial);
    expect(hh).toEqual(sha256(concatBytes(jcs(hello), jcs(partial))));

    // The seller builds the agreement with that hash, signs it, then completes the accept.
    const agreement = { ...sampleAgreement(), handshakeHash: hh };
    const sellerSig = TabAgreementV1Codec.sign(agreement, SELLER_SESSION_SEED);
    const accept: HandshakeAccept = {
      ...partial,
      agreement: toHex(encodeTabAgreementV1(agreement)),
      sellerSig: toHex(sellerSig),
    };
    // The full accept gives the same transcript hash: agreement and sellerSig are excluded.
    expect(handshakeHash(hello, accept)).toEqual(hh);
    expect(acceptTranscriptPart(accept)).toEqual(partial);

    const acceptSig = signAccept(accept, SELLER_SESSION_SEED);
    expect(acceptSigningBytes(accept).subarray(0, 17)).toEqual(asciiBytes('CCD-TAB/v1/accept'));
    expect(verifyAccept(accept, acceptSig, SELLER_SESSION_PUB)).toBe(true);
    expect(verifyAccept({ ...accept, iat: accept.iat + 1 }, acceptSig, SELLER_SESSION_PUB)).toBe(false);
    expect(TabAgreementV1Codec.verify(agreement, sellerSig, SELLER_SESSION_PUB)).toBe(true);
  });

  it('changes when the hello changes', () => {
    const partial = { helloHash: 'x', iat: 1 };
    const a = handshakeHash(sampleHello(), partial);
    const b = handshakeHash({ ...sampleHello(), nonce: 'other' }, partial);
    expect(toHex(a)).not.toBe(toHex(b));
  });

  it('badges are CIS-2 token addresses', () => {
    expect(sampleHello().aud.badge).toBe(agentTokenAddress(contractAddress(12802n, 0n), 202n));
  });
});
