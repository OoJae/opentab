/**
 * The card signature verifier (spec §2.12): the AgentCardSignatureV1 golden vector verifies, and each
 * way a signature can fail gives its own code: the list, the header, the kid, the key, the
 * signature, and the CIS-8 binding (not registered, revoked, another owner, another form of the key).
 * Entries that name no CIS-8 key are foreign: reported, never held against the card. CIS-8 is read
 * in entry order, until a binding stands, for at most MAX_SIGNER_READS keys.
 */
import { readFileSync } from 'node:fs';
import {
  base64urlEncode,
  cardKid,
  cardProtected,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeExternalKeyId,
  type ExternalKeyId,
  fromHex,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  utf8,
  withCardSignature,
  cardSigningInput,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  accountToBase58,
  type CardSignatureVerdict,
  checkCardSignatures,
  describeForeignEntry,
  externalKeyId,
  fromCis8Registration,
  fromCodecRegistration,
  MAX_SIGNER_READS,
  type SignerRegistration,
  verifyCardSignature,
} from '../src/index.js';

interface VectorCase {
  readonly name: string;
  readonly signer_seed: string;
  readonly public_key: string;
  readonly key_id: string;
  readonly kid: string;
  readonly card: Record<string, unknown>;
  readonly unsigned_members: readonly string[];
  readonly signed_card: string;
}
const VECTOR = JSON.parse(readFileSync(new URL('../../../spec/vectors/offchain/AgentCardSignatureV1.json', import.meta.url), 'utf8')) as { cases: VectorCase[] };

const OWNER = accountToBase58(sha256(utf8('opentab test bytes: card owner')));
const OTHER = accountToBase58(sha256(utf8('opentab test bytes: someone else')));

/** A registration as `ownerOfKey` would answer it for `key`. */
const reg = (key: Uint8Array, over: Partial<SignerRegistration> = {}): SignerRegistration => ({ status: 'Active', owner: OWNER, externalKey: key, ...over });

/** ownerOfKey over a fixed table (by serialized key id), recording its calls. */
function lookup(table: Record<string, SignerRegistration | null>) {
  const calls: string[] = [];
  const ownerOfKey = async (key: ExternalKeyId): Promise<SignerRegistration | null> => {
    const hex = Buffer.from(encodeExternalKeyId(key)).toString('hex');
    calls.push(hex);
    return table[hex] ?? null;
  };
  return { calls, ownerOfKey };
}

const signedCard = (c: VectorCase): Record<string, unknown> => JSON.parse(c.signed_card) as Record<string, unknown>;

/** Signs `card` with `seed` under the fixed header for `keyId` (what keyd does), or under `header`. */
function sign(card: Record<string, unknown>, seed: Uint8Array, keyId: ExternalKeyId, header?: Record<string, unknown>): Record<string, unknown> {
  const prot = header === undefined ? cardProtected(cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId })) : base64urlEncode(utf8(JSON.stringify(header)));
  return withCardSignature(card, { protected: prot, signature: base64urlEncode(ed25519Sign(cardSigningInput(prot, card), seed)) });
}

const codes = (v: CardSignatureVerdict): string[] => (v.status === 'valid' || v.status === 'invalid' ? v.problems.map((p) => p.code) : []);

describe('verifyCardSignature: the golden vector', () => {
  for (const c of VECTOR.cases) {
    it(`${c.name}: valid when CIS-8 binds the key to the owner`, async () => {
      const keyId = fromHex(c.key_id);
      const { ownerOfKey, calls } = lookup({ [c.key_id]: reg(keyId) });
      const v = await verifyCardSignature(signedCard(c), { owner: OWNER, ownerOfKey });
      expect(v.status).toBe('valid');
      if (v.status !== 'valid') return;
      expect(v.signer.kid).toBe(c.kid);
      expect(v.unsignedMembers).toEqual(c.unsigned_members);
      expect(calls).toEqual([c.key_id]);
    });
  }

  const c = VECTOR.cases[0] as VectorCase;
  const keyId = fromHex(c.key_id);

  it('fails each CIS-8 binding condition with its own code', async () => {
    const run = (r: SignerRegistration | null) => verifyCardSignature(signedCard(c), { owner: OWNER, ownerOfKey: async () => r });
    expect(codes(await run(null))).toEqual(['key_not_registered']);
    expect(codes(await run(reg(keyId, { status: 'Revoked' })))).toEqual(['key_revoked']);
    expect(codes(await run(reg(keyId, { owner: OTHER })))).toEqual(['key_other_owner']);
    const attestorForm = encodeExternalKeyId(ed25519KeyId(fromHex(c.public_key, 32), 'ccdtab:attestor-v1'));
    expect(codes(await run(reg(attestorForm)))).toEqual(['key_displaced']);
    // The owner may be given as 32 bytes too, and the registration in either package's types.
    const raw = { status: 'Active' as const, owner: OWNER, externalKey: externalKeyId('ccdtab:session-v1', 'ed25519', c.public_key), proofScheme: 'solana-ed25519', metadata: [], lastUpdated: 0n };
    expect((await verifyCardSignature(signedCard(c), { owner: OWNER, ownerOfKey: async () => fromCis8Registration(raw) })).status).toBe('valid');
  });

  it('fails a card changed after signing, but not a change to a member outside A2A', async () => {
    const { ownerOfKey } = lookup({ [c.key_id]: reg(keyId) });
    const edited = { ...signedCard(c), description: 'edited' };
    expect(codes(await verifyCardSignature(edited, { owner: OWNER, ownerOfKey }))).toEqual(['bad_signature']);
    const outside = { ...signedCard(c), services: [] };
    expect((await verifyCardSignature(outside, { owner: OWNER, ownerOfKey })).status).toBe('valid');
  });

  it('refuses a kid for another chain or CIS-8 instance before any read', async () => {
    const { ownerOfKey, calls } = lookup({});
    const v = await verifyCardSignature(signedCard(c), { owner: OWNER, ownerOfKey, cis8: contractAddress(1n, 0n) });
    expect(codes(v)).toEqual(['kid_other_registry']);
    expect(calls).toEqual([]);
  });
});

describe('checkCardSignatures: no reads', () => {
  const seed = sha256(utf8('opentab test-only seed: registry card test'));
  const pub = ed25519PublicKey(seed);
  const keyId = ed25519KeyId(pub);
  const card = (): Record<string, unknown> => {
    const base = { ...(JSON.parse((VECTOR.cases[0] as VectorCase).signed_card) as Record<string, unknown>) };
    delete base['signatures'];
    return base;
  };

  it('is unsigned without signatures, or with an empty list', () => {
    expect(checkCardSignatures(card()).status).toBe('unsigned');
    expect(checkCardSignatures({ ...card(), signatures: [] }).status).toBe('unsigned');
    expect(checkCardSignatures('not a card').status).toBe('unsigned');
  });

  it('gives each malformed OpenTab entry its code', () => {
    const scan = (signatures: unknown, base: Record<string, unknown> = card()) => {
      const s = checkCardSignatures({ ...base, signatures });
      return s.status === 'signed' ? s.problems.map((p) => p.code) : [s.status];
    };
    const kid = cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId });
    const good = (sign(card(), seed, keyId)['signatures'] as unknown[])[0] as Record<string, string>;
    const headerOf = (h: Record<string, unknown>) => base64urlEncode(utf8(JSON.stringify(h)));
    expect(scan('x')).toEqual(['signatures_malformed']);
    expect(scan(new Array(17).fill(good))).toEqual(['signatures_malformed']);
    // A kid of ours in the unprotected header only: OpenTab's entry, refused (the kid must be protected).
    expect(scan([{ protected: 1, signature: 'x', header: { kid } }])).toEqual(['signatures_malformed']);
    expect(scan([{ ...good, protected: 'e30=', header: { kid } }])).toEqual(['header_malformed']);
    expect(scan([{ ...good, protected: headerOf({ alg: 'EdDSA', typ: 'JOSE' }), header: { kid } }])).toEqual(['kid_malformed']);
    expect(scan([{ ...good, header: 'x' }])).toEqual(['header_malformed']);
    expect(scan([{ ...good, header: { kid } }])).toEqual(['header_malformed']);
    expect(scan([{ ...good, protected: headerOf({ alg: 'EdDSA', kid, typ: 'JOSE', crit: ['b64'] }) }])).toEqual(['header_malformed']);
    expect(scan([{ ...good, protected: headerOf({ alg: 'ES256', kid, typ: 'JOSE' }) }])).toEqual(['alg_unsupported']);
    expect(scan([{ ...good, protected: headerOf({ alg: 'none', kid }) }])).toEqual(['alg_unsupported']);
    expect(scan([{ ...good, protected: headerOf({ alg: 'EdDSA', kid, typ: 'JWT' }) }])).toEqual(['typ_unsupported']);
    expect(scan([{ ...good, protected: headerOf({ alg: 'EdDSA', kid: 'urn:ccd-tab:cis8:ccd:00:1.0:ab', typ: 'JOSE' }) }])).toEqual(['kid_malformed']);
    const foreignKid = cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId: { namespace: 'eip155:1', keyType: 'ed25519', publicKey: pub } });
    expect(scan([{ ...good, protected: headerOf({ alg: 'EdDSA', kid: foreignKid, typ: 'JOSE' }) }])).toEqual(['key_not_opentab']);
    expect(scan([{ ...good, signature: `${good['signature']}A` }])).toEqual(['signature_malformed']);
    expect(scan([{ ...good, signature: base64urlEncode(new Uint8Array(63)) }])).toEqual(['signature_malformed']);
    expect(scan([{ ...good, signature: base64urlEncode(new Uint8Array(64)) }])).toEqual(['bad_signature']);
    expect(scan([good], { ...card(), name: 7 })).toEqual(['card_not_a2a']);
  });

  it('reports entries that name no CIS-8 key as foreign, and never holds them against the card', () => {
    const good = (sign(card(), seed, keyId)['signatures'] as unknown[])[0] as Record<string, string>;
    const headerOf = (h: Record<string, unknown>) => base64urlEncode(utf8(JSON.stringify(h)));
    const foreignEntries = [
      { protected: 1, signature: 'x' },
      'not an entry',
      { ...good, protected: 'e30=' },
      { ...good, protected: headerOf({ alg: 'EdDSA', typ: 'JOSE' }) },
      { ...good, protected: headerOf({ alg: 'EdDSA', kid: 'key-1', typ: 'JOSE' }) },
      { ...good, protected: headerOf({ alg: 'ES256', kid: 'did:web:agent.example.org#k1', jku: 'https://agent.example.org/jwks.json' }) },
    ];
    const only = checkCardSignatures({ ...card(), signatures: foreignEntries });
    expect(only).toEqual({
      status: 'unverifiable',
      foreign: [
        { index: 0, kid: null, alg: null },
        { index: 1, kid: null, alg: null },
        { index: 2, kid: null, alg: null },
        { index: 3, kid: null, alg: 'EdDSA' },
        { index: 4, kid: 'key-1', alg: 'EdDSA' },
        { index: 5, kid: 'did:web:agent.example.org#k1', alg: 'ES256' },
      ],
    });
    // Beside a valid OpenTab entry they are listed, and the card verifies; a card that is not A2A
    // is not refused for its foreign entries alone.
    const mixed = checkCardSignatures({ ...card(), signatures: [foreignEntries[5], good] });
    expect(mixed.status === 'signed' && [mixed.verified.map((e) => e.index), mixed.problems, mixed.foreign.map((f) => f.index)]).toEqual([[1], [], [0]]);
    expect(checkCardSignatures({ ...card(), name: 7, signatures: [foreignEntries[5]] }).status).toBe('unverifiable');
  });

  it('describes a foreign entry with its card content quoted, so no control character gets through', () => {
    expect(describeForeignEntry({ index: 2, kid: 'k\u001b[31m', alg: null })).toBe('signature 2: no alg, kid "k\\u001b[31m"');
    expect(describeForeignEntry({ index: 0, kid: null, alg: 'ES256' })).toBe('signature 0: alg "ES256", no kid');
    expect(describeForeignEntry({ index: 0, kid: 'x'.repeat(100), alg: 'ES256' })).toMatch(/^signature 0: alg "ES256", kid "x{32}…x{12}"$/);
  });

  it('accepts typ in any case, no typ, the fully specified alg Ed25519, and an unprotected header with other members', () => {
    const kid = cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId });
    for (const header of [{ alg: 'EdDSA', kid }, { alg: 'Ed25519', kid, typ: 'jose' }]) {
      const s = checkCardSignatures(sign(card(), seed, keyId, header));
      expect(s.status === 'signed' && s.verified.length === 1 && s.problems.length === 0, JSON.stringify(header)).toBe(true);
    }
    const signed = sign(card(), seed, keyId);
    const entry = (signed['signatures'] as Record<string, unknown>[])[0] as Record<string, unknown>;
    const s = checkCardSignatures({ ...signed, signatures: [{ ...entry, header: { note: 'unsigned hint' } }] });
    expect(s.status === 'signed' && s.verified.length === 1).toBe(true);
  });

  it('a card signed by a stock A2A SDK is unverifiable, not invalid', async () => {
    // The a2a-python interop corpus signs ES256 with kid "hs-interop-test-v1" (codec test, agentCard.test.ts).
    const es256 = { protected: base64urlEncode(utf8('{"alg":"ES256","kid":"hs-interop-test-v1","typ":"JOSE"}')), signature: base64urlEncode(new Uint8Array(64)) };
    const stock = { ...card(), signatures: [es256] };
    expect(checkCardSignatures(stock)).toEqual({ status: 'unverifiable', foreign: [{ index: 0, kid: 'hs-interop-test-v1', alg: 'ES256' }] });
    const { ownerOfKey, calls } = lookup({});
    expect((await verifyCardSignature(stock, { owner: OWNER, ownerOfKey })).status).toBe('unverifiable');
    expect(calls).toEqual([]);
  });
});

describe('verifyCardSignature: several signatures', () => {
  const seedA = sha256(utf8('opentab test-only seed: registry card A'));
  const seedB = sha256(utf8('opentab test-only seed: registry card B'));
  const keyA = ed25519KeyId(ed25519PublicKey(seedA));
  const keyB = ed25519KeyId(ed25519PublicKey(seedB));
  const hexOf = (k: ExternalKeyId) => Buffer.from(encodeExternalKeyId(k)).toString('hex');
  const base = (): Record<string, unknown> => {
    const c = JSON.parse((VECTOR.cases[0] as VectorCase).signed_card) as Record<string, unknown>;
    delete c['signatures'];
    return c;
  };

  it('is valid when one entry is (key rotation), and reports the others', async () => {
    const card = sign(sign(base(), seedA, keyA), seedB, keyB);
    const { ownerOfKey, calls } = lookup({ [hexOf(keyA)]: reg(encodeExternalKeyId(keyA), { status: 'Revoked' }), [hexOf(keyB)]: reg(encodeExternalKeyId(keyB)) });
    const v = await verifyCardSignature(card, { owner: OWNER, ownerOfKey });
    expect(v.status).toBe('valid');
    if (v.status === 'valid') {
      expect(v.signer.index).toBe(1);
      expect(v.problems.map((p) => [p.index, p.code])).toEqual([[0, 'key_revoked']]);
    }
    expect(calls.sort()).toEqual([hexOf(keyA), hexOf(keyB)].sort());
  });

  it('reads each key once, and is invalid when no entry stands', async () => {
    const once = sign(base(), seedA, keyA);
    const twice = { ...once, signatures: [...(once['signatures'] as unknown[]), ...(once['signatures'] as unknown[])] };
    const { ownerOfKey, calls } = lookup({});
    const v = await verifyCardSignature(twice, { owner: OWNER, ownerOfKey });
    expect(codes(v)).toEqual(['key_not_registered', 'key_not_registered']);
    expect(calls).toEqual([hexOf(keyA)]);
  });

  it('stops reading at the first binding that stands', async () => {
    const card = sign(sign(base(), seedA, keyA), seedB, keyB);
    const { ownerOfKey, calls } = lookup({ [hexOf(keyA)]: reg(encodeExternalKeyId(keyA)), [hexOf(keyB)]: reg(encodeExternalKeyId(keyB)) });
    const v = await verifyCardSignature(card, { owner: OWNER, ownerOfKey });
    expect(v.status === 'valid' && [v.signer.index, v.problems]).toEqual([0, []]);
    expect(calls).toEqual([hexOf(keyA)]);
  });

  it(`reads at most ${MAX_SIGNER_READS} keys of a card signed by many throwaway keys`, async () => {
    const seeds = Array.from({ length: 16 }, (_, i) => sha256(utf8(`opentab test-only seed: registry card throwaway ${i}`)));
    let card = base();
    for (const s of seeds) card = sign(card, s, ed25519KeyId(ed25519PublicKey(s)));
    const { ownerOfKey, calls } = lookup({});
    const v = await verifyCardSignature(card, { owner: OWNER, ownerOfKey });
    expect(calls).toHaveLength(MAX_SIGNER_READS);
    expect(v.status).toBe('invalid');
    expect(codes(v)).toEqual([...new Array(MAX_SIGNER_READS).fill('key_not_registered'), ...new Array(16 - MAX_SIGNER_READS).fill('key_unchecked')]);
  });

  it('throws when CIS-8 cannot be read (unavailable, never invalid)', async () => {
    const card = sign(base(), seedA, keyA);
    await expect(verifyCardSignature(card, { owner: OWNER, ownerOfKey: async () => Promise.reject(new Error('node down')) })).rejects.toThrow('node down');
  });

  it('takes the handshake chain port (codec types) as well', async () => {
    const card = sign(base(), seedA, keyA);
    const ownerOfKey = async (key: ExternalKeyId) =>
      fromCodecRegistration({ owner: Uint8Array.from(Buffer.from(sha256(utf8('opentab test bytes: card owner')))), externalKey: key, proofScheme: 'solana-ed25519', metadata: [], status: 'Active', lastUpdated: 0n });
    expect((await verifyCardSignature(card, { owner: OWNER, ownerOfKey })).status).toBe('valid');
  });
});
