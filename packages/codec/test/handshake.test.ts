import { describe, expect, it } from 'vitest';
import {
  acceptSigningBytes,
  acceptTranscriptPart,
  agentTokenAddress,
  ATTESTOR_KEY_NAMESPACE,
  CodecError,
  concatBytes,
  contractAddress,
  ed25519KeyId,
  encodeTabAgreementV1,
  fromHex,
  type HandshakeAccept,
  type HandshakeHello,
  type HandshakeHelloWithKeyId,
  handshakeHash,
  helloHash,
  helloSessionKeyId,
  helloSigningBytes,
  jcs,
  jcsString,
  type JsonObject,
  SECP256K1_N,
  secp256k1SignEip191,
  sessionKeyIdHex,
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
  BUYER_EVM_KEY,
  BUYER_EVM_PUB,
  BUYER_EVM_SECRET,
  BUYER_SESSION_KEY,
  BUYER_SESSION_PUB,
  BUYER_SESSION_SEED,
  SELLER_SESSION_KEY,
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

  it('an ed25519 hello has the bytes and signature it had before sessionKeyId existed', () => {
    const hello = sampleHello();
    const bytes = helloSigningBytes(hello);
    expect(bytes.length).toBe(369);
    expect(toHex(sha256(bytes))).toBe('a37cae2aa9ea3edde1f32979d8fee358bf291f096066f9deea3f7398b31ed50b');
    const sig = signHello(hello, BUYER_SESSION_SEED);
    expect(toHex(sig)).toBe(
      '98bd487d972748f46d78837851878ae82573abd3976b4ba8c3150e78329048c3f1c801066eb7c751ac2c287b1b4c72e4c532f28f0c7613f869023f703bd47b07',
    );
    // It presents the ed25519 key id, and verifies under it as under the raw key.
    expect(helloSessionKeyId(hello)).toEqual(BUYER_SESSION_KEY);
    expect(verifyHello(hello, sig, BUYER_SESSION_KEY)).toBe(true);
    expect(verifyHello(hello, sig, SELLER_SESSION_KEY)).toBe(false);
    expect(verifyHello(hello, sig, BUYER_EVM_KEY)).toBe(false);
  });
});

describe('hello with an EVM session key (iss.sessionKeyId, spec §5)', () => {
  function evmHello(): HandshakeHelloWithKeyId {
    const { sessionKey: _sessionKey, ...iss } = sampleHello().iss;
    return { ...sampleHello(), iss: { ...iss, sessionKeyId: sessionKeyIdHex(BUYER_EVM_KEY) } };
  }
  const evmSign = (hello: HandshakeHelloWithKeyId | JsonObject) => secp256k1SignEip191(helloSigningBytes(hello), BUYER_EVM_SECRET);
  /** A hello with `iss` replaced, signed by the EVM key over its own bytes. */
  const withIss = (iss: Record<string, string>) => {
    const hello = { ...evmHello(), iss: { badge: buyerBadge, lineId: '7', ...iss } } as unknown as JsonObject;
    return { hello, sig: evmSign(hello) };
  };

  it('names the whole key id, lowercase hex of the 77-byte serialization, inside the signed body', () => {
    const hello = evmHello();
    expect(hello.iss.sessionKeyId).toBe(
      '0c0000006569703135353a383435333214000000736563703235366b312d636f6d707265737365642100000002d12fa56d4216f8f58cdd296fd5115f3898eaacd96b74ce03d2afa142e22f4dde',
    );
    expect(new TextDecoder().decode(helloSigningBytes(hello))).toContain(`"sessionKeyId":"${hello.iss.sessionKeyId}"`);
    expect(helloSessionKeyId(hello)).toEqual(BUYER_EVM_KEY);
    expect(helloHash(hello)).toEqual(sha256(jcs(hello)));
    expect(handshakeHash(hello, { helloHash: toHex(helloHash(hello)), iat: 1 })).toEqual(
      sha256(jcs(hello), jcs({ helloHash: toHex(helloHash(hello)), iat: 1 })),
    );
  });

  it('verifies under the presented EVM key id with EIP-191, and under nothing else', () => {
    const hello = evmHello();
    const sig = evmSign(hello);
    expect(verifyHello(hello, sig, BUYER_EVM_KEY)).toBe(true);
    // A raw key is the ed25519 path: the EVM key verifies nothing there.
    expect(verifyHello(hello, sig, BUYER_EVM_PUB)).toBe(false);
    // The same key under another chain is another key id: not the one the hello presents.
    expect(verifyHello(hello, sig, { ...BUYER_EVM_KEY, namespace: 'eip155:8453' })).toBe(false);
    expect(verifyHello(hello, sig, BUYER_SESSION_KEY)).toBe(false);
    // Any change to the body breaks it, the key id included.
    expect(verifyHello({ ...hello, aud: { ...hello.aud, url: 'https://evil.example/' } }, sig, BUYER_EVM_KEY)).toBe(false);
    expect(verifyHello({ ...hello, nonce: 'other' }, sig, BUYER_EVM_KEY)).toBe(false);
    // An ed25519 signature over the EVM hello does not verify under the key it presents.
    expect(verifyHello(hello, signHello(hello as unknown as JsonObject, BUYER_SESSION_SEED), BUYER_EVM_KEY)).toBe(false);
  });

  it('refuses a high S and a 65-byte signature', () => {
    const hello = evmHello();
    const sig = evmSign(hello);
    const high = Uint8Array.from(sig);
    high.set(fromHex((SECP256K1_N - BigInt(`0x${toHex(sig.subarray(32))}`)).toString(16).padStart(64, '0'), 32), 32);
    expect(verifyHello(hello, high, BUYER_EVM_KEY)).toBe(false);
    expect(verifyHello(hello, Uint8Array.of(...sig, 0x1b), BUYER_EVM_KEY)).toBe(false);
  });

  it('requires exactly one of sessionKey and sessionKeyId', () => {
    const both = withIss({ sessionKey: toHex(BUYER_SESSION_PUB), sessionKeyId: sessionKeyIdHex(BUYER_EVM_KEY) });
    expect(() => helloSessionKeyId(both.hello)).toThrow(/exactly one/);
    expect(verifyHello(both.hello, both.sig, BUYER_EVM_KEY)).toBe(false);
    const neither = withIss({});
    expect(() => helloSessionKeyId(neither.hello)).toThrow(/exactly one/);
    expect(verifyHello(neither.hello, neither.sig, BUYER_EVM_KEY)).toBe(false);
    expect(() => helloSessionKeyId({ nonce: 'x' })).toThrow(CodecError);
  });

  it('refuses a key id that is not lowercase hex of an EVM buyer session key', () => {
    const cases: [string, string, RegExp][] = [
      ['uppercase hex', sessionKeyIdHex(BUYER_EVM_KEY).toUpperCase(), /lowercase hex/],
      ['a 0x prefix', `0x${sessionKeyIdHex(BUYER_EVM_KEY)}`, /lowercase hex/],
      ['a trailing byte', `${sessionKeyIdHex(BUYER_EVM_KEY)}00`, /trailing/],
      ['an ed25519 session key (it goes in sessionKey)', sessionKeyIdHex(BUYER_SESSION_KEY), /goes in hello\.iss\.sessionKey/],
      ['an attestor key', sessionKeyIdHex(ed25519KeyId(BUYER_SESSION_PUB, ATTESTOR_KEY_NAMESPACE)), /not a buyer session key/],
      ['an uncompressed EVM key', sessionKeyIdHex({ ...BUYER_EVM_KEY, keyType: 'secp256k1-uncompressed' }), /not a buyer session key/],
    ];
    for (const [what, sessionKeyId, error] of cases) {
      const { hello, sig } = withIss({ sessionKeyId });
      expect(() => helloSessionKeyId(hello), what).toThrow(error);
      expect(verifyHello(hello, sig, BUYER_EVM_KEY), what).toBe(false);
    }
    const upper = withIss({ sessionKey: toHex(BUYER_SESSION_PUB).toUpperCase() });
    expect(() => helloSessionKeyId(upper.hello)).toThrow(/64 lowercase hex/);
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
