/**
 * Card signature primitives (spec §2.12): the A2A v1.0 payload, the CIS-8 kid, the protected header
 * and the signing input.
 *
 * The payload must be the one the A2A SDKs compute, or a stock A2A client could not verify our
 * signatures. The cross-SDK case below is the a2a-python interop corpus's (tests/utils/
 * signing_interop_vectors.json at a2aproject/a2a-python v1.3.1, Apache-2.0): one card signed by
 * a2a-python 1.2.1 and by @a2a-js/sdk 1.3.0 with a published TEST-ONLY P-256 key. Our signing input
 * verifies both signatures, so it is byte for byte the one those SDKs signed.
 */
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  a2aCardPayload,
  a2aCardProjection,
  ATTESTOR_KEY_NAMESPACE,
  base64urlDecode,
  base64urlEncode,
  CARD_JWS_ALG,
  cardKid,
  cardProtected,
  cardProtectedHeader,
  cardSigningInput,
  chainIdOfGenesis,
  CodecError,
  contractAddress,
  decodeCardProtected,
  ed25519KeyId,
  ed25519Verify,
  encodeExternalKeyId,
  fromUtf8,
  jcsString,
  parseCardKid,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  testnetGenesis,
  toHex,
  utf8,
  withCardSignature,
} from '../src/index.js';

const INTEROP_CARD = {
  name: 'Interop Probe',
  description: 'Probe card for cross-SDK signature checks',
  version: '1.0.0',
  supportedInterfaces: [{ url: 'https://example.com/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  capabilities: { streaming: true, pushNotifications: false },
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [{ id: 'probe', name: 'Probe', description: 'Answers a probe', tags: ['probe'] }],
};
const INTEROP_CANONICAL =
  '{"capabilities":{"pushNotifications":false,"streaming":true},"defaultInputModes":["text/plain"],"defaultOutputModes":["text/plain"],' +
  '"description":"Probe card for cross-SDK signature checks","name":"Interop Probe","skills":[{"description":"Answers a probe","id":"probe","name":"Probe","tags":["probe"]}],' +
  '"supportedInterfaces":[{"protocolBinding":"JSONRPC","protocolVersion":"1.0","url":"https://example.com/a2a/v1"}],"version":"1.0.0"}';
/** The corpus's published TEST-ONLY verification key. */
const INTEROP_JWK = { kty: 'EC', crv: 'P-256', x: 'khLaGq9LmIvsjFv8YF0N4IJwRGvldb36SwqntLYct04', y: 'XCMP49DgLRfdGJKDr5MacrOCNaDXIwSvoFjID8ORkmQ' };
const INTEROP_SIGNED = [
  {
    signer: 'a2a-python (a2a-sdk 1.2.1)',
    protected:
      'eyJhbGciOiJFUzI1NiIsImprdSI6Imh0dHBzOi8vZXhhbXBsZS5jb20vYTJhLWNhcmQtc2lnbi12MDEvdGVzdGtleV9qd2tzLmpzb24iLCJraWQiOiJocy1pbnRlcm9wLXRlc3QtdjEiLCJ0eXAiOiJKT1NFIn0',
    signature: 'nw-32J6gLi6LsENaVDE6Qjz1oiagGEGtY6hYEc-LLXD3hmMLSYZ6cIZH7U9YHja3Hkqk-Uh4CUq2EtZY_TnjDg',
  },
  {
    signer: '@a2a-js/sdk 1.3.0',
    protected:
      'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpPU0UiLCJraWQiOiJocy1pbnRlcm9wLXRlc3QtdjEiLCJqa3UiOiJodHRwczovL2V4YW1wbGUuY29tL2EyYS1jYXJkLXNpZ24tdjAxL3Rlc3RrZXlfandrcy5qc29uIn0',
    signature: 'aJbacfQKkE_YmVBGBCqwVtLZR9HOIPLlbzhVkF27T6ISnYiSJPeXX9xcVl9EhhRu-bk8P2iRQGtBmMd_eWR1oQ',
  },
];

/** An OpenTab-shaped card: extension `required: false`, plus `registrations` and `services` outside A2A. */
function openTabCard(): Record<string, unknown> {
  return {
    name: 'Meter',
    description: 'Decoded registry data per call.',
    supportedInterfaces: [{ url: 'https://meter.example.org/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    version: '1.0.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [{ uri: 'urn:ccd-tab:v1', description: 'tabs', required: false, params: { binding: 'ccd-tab/v1', assets: ['CCD'], bureau: { index: '13064', subindex: '0' }, empty: '', none: [] } }],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [{ id: 'ask', name: 'Ask', description: 'A question.', tags: ['registry'] }],
    registrations: [{ agentId: 1494, agentRegistry: 'ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0' }],
    services: [{ name: 'api', endpoint: 'https://meter.example.org/v1' }],
  };
}

describe('base64url', () => {
  it('matches Node for every length and refuses non-canonical text', () => {
    for (let n = 0; n < 40; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff);
      const text = base64urlEncode(bytes);
      expect(text).toBe(Buffer.from(bytes).toString('base64url'));
      expect(base64urlDecode(text)).toEqual(bytes);
    }
    for (const bad of ['AA==', 'A', 'AB+/', 'AB.C', 'AB', 'AAB']) {
      // `AB` and `AAB` leave non-zero trailing bits: `AA` and `AAA` are the canonical encodings.
      expect(() => base64urlDecode(bad), bad).toThrow(CodecError);
    }
    expect(base64urlDecode('AA')).toEqual(new Uint8Array([0]));
  });
});

describe('a2aCardProjection: the payload A2A v1.0 signs', () => {
  it('is the canonical form of the a2a-python interop corpus', () => {
    expect(fromUtf8(a2aCardPayload(INTEROP_CARD))).toBe(INTEROP_CANONICAL);
    // `signatures` never enters the payload, and is not reported as an unknown member.
    const signed = { ...INTEROP_CARD, signatures: [{ protected: 'x', signature: 'y' }] };
    expect(fromUtf8(a2aCardPayload(signed))).toBe(INTEROP_CANONICAL);
    expect(a2aCardProjection(signed).unknownMembers).toEqual([]);
  });

  for (const s of INTEROP_SIGNED) {
    it(`gives the signing input ${s.signer} signed (ES256, TEST-ONLY key)`, () => {
      const key = createPublicKey({ key: INTEROP_JWK, format: 'jwk' });
      const input = cardSigningInput(s.protected, INTEROP_CARD);
      expect(verify('sha256', input, { key, dsaEncoding: 'ieee-p1363' }, base64urlDecode(s.signature))).toBe(true);
      const edited = { ...INTEROP_CARD, description: `${INTEROP_CARD.description}.` };
      expect(verify('sha256', cardSigningInput(s.protected, edited), { key, dsaEncoding: 'ieee-p1363' }, base64urlDecode(s.signature))).toBe(false);
    });
  }

  it('reads the §8.4.1 example as both SDKs do (A2A issue 2122): empty required members are dropped too', () => {
    const fragment = { name: 'Example Agent', description: '', capabilities: { streaming: false, pushNotifications: false, extensions: [] }, skills: [] };
    expect(fromUtf8(a2aCardPayload(fragment))).toBe('{"capabilities":{"pushNotifications":false,"streaming":false},"name":"Example Agent"}');
  });

  it('drops members outside the schema and proto3 defaults, keeps optional booleans, cleans Struct params', () => {
    const p = a2aCardProjection(openTabCard());
    expect(p.unknownMembers).toEqual(['registrations', 'services']);
    expect(p.value['registrations']).toBeUndefined();
    const caps = p.value['capabilities'] as Record<string, unknown>;
    expect(caps['streaming']).toBe(false);
    expect(caps['pushNotifications']).toBe(false);
    // `required: false` is AgentExtension.required's default (a bool without presence): omitted.
    expect(caps['extensions']).toEqual([{ uri: 'urn:ccd-tab:v1', description: 'tabs', params: { binding: 'ccd-tab/v1', assets: ['CCD'], bureau: { index: '13064', subindex: '0' } } }]);
    const required = { ...openTabCard(), capabilities: { extensions: [{ uri: 'u', required: true }] } };
    expect(a2aCardProjection(required).value['capabilities']).toEqual({ extensions: [{ uri: 'u', required: true }] });
  });

  it('reports nested unknown members by path and reads proto field names as ProtoJSON does', () => {
    const card = { ...INTEROP_CARD, skills: [{ ...INTEROP_CARD.skills[0], x_vendor: 1 }] };
    expect(a2aCardProjection(card).unknownMembers).toEqual(['skills.0.x_vendor']);
    const snake: Record<string, unknown> = { ...INTEROP_CARD, default_input_modes: INTEROP_CARD.defaultInputModes };
    delete snake['defaultInputModes'];
    expect(fromUtf8(a2aCardPayload(snake))).toBe(INTEROP_CANONICAL);
  });

  it('signs a member named __proto__ like any other member', () => {
    const card = JSON.parse(`{"name":"N","capabilities":{"extensions":[{"uri":"u","params":{"__proto__":{"x":1}}}]}}`) as unknown;
    expect(fromUtf8(a2aCardPayload(card))).toBe('{"capabilities":{"extensions":[{"params":{"__proto__":{"x":1}},"uri":"u"}]},"name":"N"}');
  });

  it('refuses what a protobuf reader refuses', () => {
    expect(() => a2aCardProjection([])).toThrow(CodecError);
    expect(() => a2aCardProjection({ ...INTEROP_CARD, name: 7 })).toThrow(/name: expected a string/);
    expect(() => a2aCardProjection({ ...INTEROP_CARD, default_output_modes: ['x'] })).toThrow(/given twice/);
    expect(() => a2aCardProjection({ ...INTEROP_CARD, capabilities: { streaming: 'yes' } })).toThrow(/expected a boolean/);
    expect(() =>
      a2aCardProjection({ ...INTEROP_CARD, securitySchemes: { k: { mtlsSecurityScheme: {}, apiKeySecurityScheme: { location: 'header', name: 'k' } } } }),
    ).toThrow(/more than one/);
    let deep: unknown = 1;
    for (let i = 0; i < 40; i++) deep = { d: deep };
    expect(() => a2aCardProjection({ ...INTEROP_CARD, capabilities: { extensions: [{ uri: 'u', params: deep }] } })).toThrow(/nesting/);
  });

  it('projects security schemes and requirements field by field', () => {
    const card = {
      ...INTEROP_CARD,
      securitySchemes: { oauth: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://t', scopes: { read: 'Read', none: '' } } }, vendor: 1 } } },
      securityRequirements: [{ schemes: { oauth: { list: ['read'] } } }],
    };
    const p = a2aCardProjection(card);
    expect(p.value['securitySchemes']).toEqual({ oauth: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: 'https://t', scopes: { read: 'Read' } } } } } });
    expect(p.value['securityRequirements']).toEqual([{ schemes: { oauth: { list: ['read'] } } }]);
    expect(p.unknownMembers).toEqual(['securitySchemes.oauth.oauth2SecurityScheme.vendor']);
  });
});

describe('kid: a key in a CIS-8 registry', () => {
  const keyId = ed25519KeyId(new Uint8Array(32).fill(7));
  const ref = { chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId };

  it('names the chain, the CIS-8 instance and the exact serialized ExternalKeyId', () => {
    const kid = cardKid(ref);
    // u32 length ‖ "ccdtab:session-v1" ‖ u32 length ‖ "ed25519" ‖ u32 length ‖ the 32 key bytes (spec/cis8-namespace-ccdtab.md §2).
    const serialized = `11000000${'6363647461623a73657373696f6e2d7631'}07000000${'65643235353139'}20000000${'07'.repeat(32)}`;
    expect(kid).toBe(`urn:ccd-tab:cis8:ccd:4221332d34e1694168c2a0c0b3fd0f27:12801.0:${serialized}`);
    const back = parseCardKid(kid);
    expect(back.chain).toBe(TESTNET_CAIP2);
    expect(back.cis8).toEqual(TESTNET_CIS8);
    expect(back.keyId.namespace).toBe('ccdtab:session-v1');
    expect(back.keyId.keyType).toBe('ed25519');
    expect(toHex(back.keyId.publicKey)).toBe('07'.repeat(32));
    expect(parseCardKid(cardKid({ ...ref, keyId: ed25519KeyId(keyId.publicKey, ATTESTOR_KEY_NAMESPACE) })).keyId.namespace).toBe(ATTESTOR_KEY_NAMESPACE);
  });

  it('refuses anything else', () => {
    const kid = cardKid(ref);
    for (const bad of [
      'key-1',
      kid.replace('urn:ccd-tab:cis8:', 'urn:ccd-tab:cis9:'),
      kid.replace(':12801.0:', ':12801:'),
      kid.replace(':12801.0:', ':012801.0:'),
      `${kid}00`, // trailing bytes after the ExternalKeyId
      kid.slice(0, -2),
      kid.toUpperCase(),
    ]) {
      expect(() => parseCardKid(bad), bad).toThrow(CodecError);
    }
    expect(() => cardKid({ ...ref, chain: 'ccd:testnet' })).toThrow(CodecError);
  });

  it('derives the chain id from the genesis hash', () => {
    expect(chainIdOfGenesis(testnetGenesis())).toBe(TESTNET_CAIP2);
    expect(() => chainIdOfGenesis(new Uint8Array(31))).toThrow(CodecError);
  });
});

describe('protected header and signing input', () => {
  const kid = cardKid({ chain: TESTNET_CAIP2, cis8: contractAddress(12801n, 0n), keyId: ed25519KeyId(new Uint8Array(32).fill(1)) });

  it('is the fixed JCS header, base64url-encoded', () => {
    expect(cardProtectedHeader(kid)).toBe(`{"alg":"EdDSA","kid":"${kid}","typ":"JOSE"}`);
    expect(decodeCardProtected(cardProtected(kid))).toEqual({ alg: CARD_JWS_ALG, kid, typ: 'JOSE' });
    expect(() => decodeCardProtected(base64urlEncode(utf8('[1]')))).toThrow(/not a JSON object/);
    expect(() => decodeCardProtected('e30=')).toThrow(CodecError);
  });

  it('is ASCII(protected "." base64url(payload)), the same for a card with or without signatures', () => {
    const card = openTabCard();
    const prot = cardProtected(kid);
    const input = fromUtf8(cardSigningInput(prot, card));
    expect(input).toBe(`${prot}.${base64urlEncode(a2aCardPayload(card))}`);
    const signed = withCardSignature(card, { protected: prot, signature: 'sig' });
    expect(signed['signatures']).toEqual([{ protected: prot, signature: 'sig' }]);
    expect(card['signatures']).toBeUndefined();
    expect(fromUtf8(cardSigningInput(prot, signed))).toBe(input);
    // Members outside A2A are not signed: changing one leaves the input as it was.
    expect(fromUtf8(cardSigningInput(prot, { ...card, services: [] }))).toBe(input);
    expect(fromUtf8(cardSigningInput(prot, { ...card, name: 'Meter2' }))).not.toBe(input);
  });
});

describe('AgentCardSignatureV1 golden vector (spec/vectors/offchain, TS-generated by keyd)', () => {
  const file = JSON.parse(readFileSync(new URL('../../../spec/vectors/offchain/AgentCardSignatureV1.json', import.meta.url), 'utf8')) as {
    readonly message: string;
    readonly cases: readonly {
      name: string;
      public_key: string;
      key_id: string;
      kid: string;
      card: Record<string, unknown>;
      unsigned_members: string[];
      payload: string;
      protected_header: string;
      protected: string;
      signing_input_sha256: string;
      signature: string;
      signed_card: string;
      signed_card_sha256: string;
    }[];
  };

  it('names the message', () => {
    expect(file.message).toBe('AgentCardSignatureV1');
    expect(file.cases).toHaveLength(2);
  });

  for (const c of file.cases) {
    it(`${c.name}: the codec rebuilds every part, and two ed25519 implementations accept the signature`, () => {
      const kid = parseCardKid(c.kid);
      expect(toHex(encodeExternalKeyId(kid.keyId))).toBe(c.key_id);
      expect(toHex(kid.keyId.publicKey)).toBe(c.public_key);
      expect(fromUtf8(a2aCardPayload(c.card))).toBe(c.payload);
      expect(a2aCardProjection(c.card).unknownMembers).toEqual(c.unsigned_members);
      expect(cardProtectedHeader(c.kid)).toBe(c.protected_header);
      expect(cardProtected(c.kid)).toBe(c.protected);
      const input = cardSigningInput(c.protected, c.card);
      expect(toHex(sha256(input))).toBe(c.signing_input_sha256);
      const sig = base64urlDecode(c.signature);
      expect(ed25519Verify(sig, input, kid.keyId.publicKey, { strict: true })).toBe(true);
      // Node's own ed25519 (OpenSSL), independent of @noble/ed25519.
      const nodeKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(kid.keyId.publicKey) }, format: 'jwk' });
      expect(verify(null, input, nodeKey, sig)).toBe(true);
      expect(jcsString(withCardSignature(c.card, { protected: c.protected, signature: c.signature }))).toBe(c.signed_card);
      expect(toHex(sha256(utf8(c.signed_card)))).toBe(c.signed_card_sha256);
    });
  }
});
