import {
  accountAddressFromBase58,
  decodeLineTermsV1,
  ed25519DidKey,
  ed25519KeyId,
  encodeLineTermsV1,
  evmAddress,
  fromHex,
  secp256k1KeyId,
  sessionKeyHash,
  termsHash,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { encodeJsonBase64url, PayloadError } from '../src/lib/base64url.js';
import {
  buildLineTerms,
  buyerResourceId,
  decodeLineProposal,
  describeSessionKey,
  describeTerms,
  keyChoice,
  listedKeyIs,
  listedSessionKey,
  parseKeyChoice,
  sessionKeyId,
  sessionKeyProblems,
  type TermsInput,
  termsHashHex,
  termsHex,
  termsProblems,
} from '../src/lib/terms.js';
import { BUREAU_INDEX, EVM_NAMESPACE, EVM_SESSION_PUB, NOW, OWNER, SESSION_PUB } from './fakes.js';

/** A 33-byte key with another prefix than 02/03, and a compressed one whose x is on no curve point. */
const withPrefix = (prefix: number): Uint8Array => Uint8Array.of(prefix, ...EVM_SESSION_PUB.subarray(1));
const OFF_CURVE = Uint8Array.of(0x02, ...new Uint8Array(32));

const input: TermsInput = {
  bureauIndex: BUREAU_INDEX,
  buyerToken: 7n,
  owner: OWNER,
  sessionKey: SESSION_PUB,
  lineLimit: 100_000_000n,
  perSellerMax: 25_000_000n,
  maxCycleMs: 86_400_000n,
  validUntil: BigInt(NOW + 30 * 86_400_000),
  nonce: 42n,
  expiry: BigInt(NOW + 1_800_000),
};

describe('buildLineTerms', () => {
  it('builds exactly the LineTermsV1 the codec defines', () => {
    const terms = buildLineTerms(input);
    expect(toHex(terms.genesis)).toBe(toHex(testnetGenesis()));
    expect(terms.bureau).toEqual({ index: BUREAU_INDEX, subindex: 0n });
    expect(terms.owner).toEqual(accountAddressFromBase58(OWNER));
    expect(terms.sessionKeyHash).toEqual(sessionKeyHash(ed25519KeyId(SESSION_PUB)));
    const bytes = encodeLineTermsV1(terms);
    expect(bytes.length).toBe(184);
    expect(termsHex(terms)).toBe(toHex(bytes));
    expect(decodeLineTermsV1(fromHex(termsHex(terms)))).toEqual(terms);
    expect(termsHashHex(terms)).toBe(toHex(termsHash(terms)));
  });

  it('names the buyer token by its CAIP-19 id on the testnet registry', () => {
    expect(buyerResourceId(7n)).toMatch(/^ccd:4221332d34e1694168c2a0c0b3fd0f27\/cis-2:/);
  });

  it('changes the hash when any term changes', () => {
    const base = termsHashHex(buildLineTerms(input));
    for (const patch of [{ lineLimit: 100_000_001n }, { nonce: 43n }, { buyerToken: 8n }, { expiry: input.expiry + 1n }]) {
      expect(termsHashHex(buildLineTerms({ ...input, ...patch }))).not.toBe(base);
    }
  });
});

describe('termsProblems', () => {
  it('accepts sound terms', () => {
    expect(termsProblems(input, NOW)).toEqual([]);
  });

  it.each([
    ['a zero line limit', { lineLimit: 0n }, 'line limit'],
    ['a per-seller limit above the line', { perSellerMax: 200_000_000n }, 'cannot exceed'],
    ['a sub-minute cycle', { maxCycleMs: 59_999n }, 'one minute'],
    ['expired terms', { expiry: BigInt(NOW) }, 'expired'],
    ['a line valid only until it opens', { validUntil: input.expiry }, 'beyond'],
    ['a short key', { sessionKey: new Uint8Array(31) }, '32-byte'],
    ['an EVM key without its namespace', { sessionKey: EVM_SESSION_PUB }, 'eip155'],
    ['an ed25519 key under an eip155 namespace', { sessionKeyNamespace: EVM_NAMESPACE }, 'not under an eip155 namespace'],
  ])('reports %s', (_n, patch, words) => {
    expect(termsProblems({ ...input, ...patch }, NOW).join(' ')).toContain(words);
  });

  it('accepts an EVM session key under its eip155 namespace', () => {
    expect(termsProblems({ ...input, sessionKey: EVM_SESSION_PUB, sessionKeyNamespace: EVM_NAMESPACE }, NOW)).toEqual([]);
  });
});

describe('buyer session keys of both forms (spec §1.2)', () => {
  it('accepts a 32-byte ed25519 key under ccdtab:session-v1, named or not, and a 33-byte EVM key under eip155', () => {
    expect(sessionKeyProblems(SESSION_PUB, undefined)).toEqual([]);
    expect(sessionKeyProblems(SESSION_PUB, 'ccdtab:session-v1')).toEqual([]);
    expect(sessionKeyProblems(EVM_SESSION_PUB, EVM_NAMESPACE)).toEqual([]);
    expect(sessionKeyProblems(withPrefix(0x03), 'eip155:1')).toEqual([]);
  });

  it.each([
    ['33 bytes starting 04', withPrefix(0x04), EVM_NAMESPACE, 'start with 02 or 03'],
    ['33 bytes starting 00', withPrefix(0x00), EVM_NAMESPACE, 'start with 02 or 03'],
    ['33 bytes off the curve', OFF_CURVE, EVM_NAMESPACE, 'not a point of the secp256k1 curve'],
    ['chain id 0', EVM_SESSION_PUB, 'eip155:0', 'no leading zero'],
    ['a chain id with a leading 0', EVM_SESSION_PUB, 'eip155:084532', 'no leading zero'],
    ['no chain id', EVM_SESSION_PUB, 'eip155:', 'no leading zero'],
    ['a 33-digit chain id', EVM_SESSION_PUB, `eip155:${'1'.repeat(33)}`, 'no leading zero'],
    ['an EVM key without a namespace', EVM_SESSION_PUB, undefined, 'needs its eip155:<chain id> namespace'],
    ['an EVM key under ccdtab:session-v1', EVM_SESSION_PUB, 'ccdtab:session-v1', 'needs its eip155:<chain id> namespace'],
    ['an ed25519 key under eip155', SESSION_PUB, EVM_NAMESPACE, 'not under an eip155 namespace'],
    ['another namespace', SESSION_PUB, 'ccdtab:attestor-v1', 'must be ccdtab:session-v1'],
    ['a Solana namespace', EVM_SESSION_PUB, 'solana:devnet', 'must be ccdtab:session-v1'],
    ['a 65-byte uncompressed key', new Uint8Array(65).fill(4), EVM_NAMESPACE, '33-byte compressed'],
  ])('refuses %s', (_n, key, namespace, words) => {
    expect(sessionKeyProblems(key, namespace).join(' ')).toContain(words);
    expect(() => sessionKeyId(key, namespace)).toThrow(PayloadError);
  });

  it('builds the key id the scheme follows', () => {
    expect(sessionKeyId(SESSION_PUB)).toEqual(ed25519KeyId(SESSION_PUB));
    expect(sessionKeyId(SESSION_PUB, 'ccdtab:session-v1')).toEqual(ed25519KeyId(SESSION_PUB));
    expect(sessionKeyId(EVM_SESSION_PUB, EVM_NAMESPACE)).toEqual(secp256k1KeyId(EVM_SESSION_PUB, EVM_NAMESPACE));
  });

  it('says which scheme a key is, with an EVM key’s address', () => {
    expect(describeSessionKey(SESSION_PUB)).toEqual({ scheme: 'ed25519', schemeText: 'ed25519', namespace: 'ccdtab:session-v1', publicKeyHex: toHex(SESSION_PUB), evmAddress: null });
    const evm = describeSessionKey(EVM_SESSION_PUB, EVM_NAMESPACE);
    expect(evm).toMatchObject({ scheme: 'secp256k1', namespace: EVM_NAMESPACE, evmAddress: evmAddress(EVM_SESSION_PUB) });
    expect(evm.schemeText).toContain('EIP-191 personal_sign');
  });

  it('pins the EVM key id in the terms: a different session_key_hash, the same layout', () => {
    const evm = buildLineTerms({ ...input, sessionKey: EVM_SESSION_PUB, sessionKeyNamespace: EVM_NAMESPACE });
    expect(evm.sessionKeyHash).toEqual(sessionKeyHash(secp256k1KeyId(EVM_SESSION_PUB, EVM_NAMESPACE)));
    expect(encodeLineTermsV1(evm).length).toBe(184);
    expect(termsHashHex(evm)).not.toBe(termsHashHex(buildLineTerms(input)));
    // The same key under another chain id is another key id, so other terms.
    const otherChain = buildLineTerms({ ...input, sessionKey: EVM_SESSION_PUB, sessionKeyNamespace: 'eip155:1' });
    expect(otherChain.sessionKeyHash).not.toEqual(evm.sessionKeyHash);
  });

  it('round-trips the form’s key choice and refuses anything that is not a session key', () => {
    expect(parseKeyChoice(keyChoice('ccdtab:session-v1', toHex(SESSION_PUB)))).toEqual({ namespace: 'ccdtab:session-v1', publicKey: SESSION_PUB });
    expect(parseKeyChoice(keyChoice(EVM_NAMESPACE, toHex(EVM_SESSION_PUB)))).toEqual({ namespace: EVM_NAMESPACE, publicKey: EVM_SESSION_PUB });
    const refused = [
      '',
      toHex(SESSION_PUB),
      keyChoice(EVM_NAMESPACE, toHex(SESSION_PUB)),
      keyChoice('ccdtab:session-v1', toHex(EVM_SESSION_PUB)),
      keyChoice('eip155:0', toHex(EVM_SESSION_PUB)),
      keyChoice(EVM_NAMESPACE, toHex(withPrefix(4))),
      keyChoice(EVM_NAMESPACE, toHex(EVM_SESSION_PUB).toUpperCase()),
    ];
    for (const bad of refused) expect(parseKeyChoice(bad), bad).toBeNull();
  });

  it('takes from the indexer only session keys whose key type matches their form', () => {
    const evm = { namespace: EVM_NAMESPACE, keyType: 'secp256k1-compressed', keyId: toHex(EVM_SESSION_PUB) };
    const ed = { namespace: 'ccdtab:session-v1', keyType: 'ed25519', keyId: toHex(SESSION_PUB) };
    expect(listedSessionKey(evm)).toEqual({ namespace: EVM_NAMESPACE, publicKey: EVM_SESSION_PUB });
    expect(listedSessionKey(ed)).toEqual({ namespace: 'ccdtab:session-v1', publicKey: SESSION_PUB });
    expect(listedSessionKey({ ...evm, keyType: 'ed25519' })).toBeNull();
    expect(listedSessionKey({ ...ed, keyType: 'secp256k1-compressed' })).toBeNull();
    expect(listedSessionKey({ ...ed, namespace: 'solana:devnet' })).toBeNull();
    expect(listedSessionKey({ ...evm, namespace: 'eip155:01' })).toBeNull();
    // The CIS-8 lookup compares the whole key id: namespace, key type and key.
    const id = secp256k1KeyId(EVM_SESSION_PUB, EVM_NAMESPACE);
    expect(listedKeyIs(evm, id)).toBe(true);
    expect(listedKeyIs({ ...evm, namespace: 'eip155:1' }, id)).toBe(false);
    expect(listedKeyIs({ ...evm, keyType: 'secp256k1-uncompressed' }, id)).toBe(false);
    expect(listedKeyIs(ed, ed25519KeyId(SESSION_PUB))).toBe(true);
    expect(listedKeyIs(ed, id)).toBe(false);
  });
});

describe('describeTerms', () => {
  const clauses = describeTerms(buildLineTerms(input), SESSION_PUB);
  const text = clauses.map((c) => `${c.title}: ${c.text}`).join('\n');

  it('states the limits, cycle, key, validity and deadline in plain words', () => {
    expect(text).toContain('100 CCD');
    expect(text).toContain('25 CCD');
    expect(text).toContain('1 day');
    expect(text).toContain('did:key:z');
    expect(text).toContain('2026-12-19 12:00 UTC');
    expect(text).toContain('2026-11-19 12:30 UTC');
    expect(text).toContain(`<${BUREAU_INDEX},0>`);
    expect(text).toContain(OWNER);
  });

  it('keeps the ed25519 signing-key clause word for word', () => {
    expect(clauses.find((c) => c.title === 'Signing key')?.text).toBe(
      `The agent signs with session key ${ed25519DidKey(SESSION_PUB)} (CIS-8 namespace ccdtab:session-v1). It must stay registered to your account; revoking it stops new credit.`,
    );
  });

  it('names an EVM key by its address, namespace and scheme', () => {
    const evm = describeTerms(buildLineTerms({ ...input, sessionKey: EVM_SESSION_PUB, sessionKeyNamespace: EVM_NAMESPACE }), EVM_SESSION_PUB, EVM_NAMESPACE);
    const signing = evm.find((c) => c.title === 'Signing key')?.text ?? '';
    expect(signing).toContain(evmAddress(EVM_SESSION_PUB));
    expect(signing).toContain(`CIS-8 namespace ${EVM_NAMESPACE}`);
    expect(signing).toContain('EIP-191 personal_sign');
    expect(signing).not.toContain('did:key');
  });

  it('describes the proof as eligibility bound to the terms, not as the consent itself', () => {
    expect(text).toContain('eligibility proof');
    expect(text).toContain('bound to these terms');
    expect(text).toContain('your signature');
    expect(text).toContain('test-grade');
  });
});

describe('decodeLineProposal', () => {
  const proposal = {
    v: 1,
    sessionKey: toHex(SESSION_PUB),
    lineLimit: '100000000',
    perSellerMax: '25000000',
    maxCycleMs: '86400000',
    validUntil: String(NOW + 30 * 86_400_000),
    credentialType: 'individual',
    tier: 1,
  };

  it('decodes a valid proposal', () => {
    expect(decodeLineProposal(encodeJsonBase64url(proposal))).toEqual(proposal);
  });

  it('decodes a proposal for an EVM session key with its namespace, and an ed25519 one that names its namespace', () => {
    const evm = { ...proposal, sessionKey: toHex(EVM_SESSION_PUB), sessionKeyNamespace: EVM_NAMESPACE };
    expect(decodeLineProposal(encodeJsonBase64url(evm))).toEqual(evm);
    const named = { ...proposal, sessionKeyNamespace: 'ccdtab:session-v1' };
    expect(decodeLineProposal(encodeJsonBase64url(named))).toEqual(named);
  });

  it.each([
    ['33 bytes with a bad prefix', { sessionKey: toHex(withPrefix(0x04)), sessionKeyNamespace: EVM_NAMESPACE }, 'start with 02 or 03'],
    ['33 bytes off the curve', { sessionKey: toHex(OFF_CURVE), sessionKeyNamespace: EVM_NAMESPACE }, 'not a point'],
    ['eip155:0', { sessionKey: toHex(EVM_SESSION_PUB), sessionKeyNamespace: 'eip155:0' }, 'no leading zero'],
    ['a chain id with a leading 0', { sessionKey: toHex(EVM_SESSION_PUB), sessionKeyNamespace: 'eip155:084532' }, 'no leading zero'],
    ['an EVM key without a namespace', { sessionKey: toHex(EVM_SESSION_PUB) }, 'needs its eip155'],
    ['an EVM key under ccdtab:session-v1', { sessionKey: toHex(EVM_SESSION_PUB), sessionKeyNamespace: 'ccdtab:session-v1' }, 'needs its eip155'],
    ['an ed25519 key under eip155', { sessionKeyNamespace: EVM_NAMESPACE }, 'not under an eip155 namespace'],
    ['another namespace', { sessionKeyNamespace: 'ccdtab:attestor-v1' }, 'must be ccdtab:session-v1'],
  ])('refuses %s, saying why', (_n, patch, words) => {
    expect(() => decodeLineProposal(encodeJsonBase64url({ ...proposal, ...patch }))).toThrow(PayloadError);
    expect(() => decodeLineProposal(encodeJsonBase64url({ ...proposal, ...patch }))).toThrow(words);
  });

  it.each([
    ['an unknown field', { owner: OWNER }],
    ['a short key', { sessionKey: 'ab'.repeat(31) }],
    ['an uppercase key', { sessionKey: toHex(SESSION_PUB).toUpperCase() }],
    ['an uppercase EVM key', { sessionKey: toHex(EVM_SESSION_PUB).toUpperCase(), sessionKeyNamespace: EVM_NAMESPACE }],
    ['a 65-byte key', { sessionKey: `04${'ab'.repeat(64)}`, sessionKeyNamespace: EVM_NAMESPACE }],
    ['a numeric namespace', { sessionKeyNamespace: 84532 }],
    ['a negative limit', { lineLimit: '-1' }],
    ['a numeric limit', { lineLimit: 100 }],
    ['an amount beyond u64', { lineLimit: '18446744073709551616' }],
    ['an unknown tier', { tier: 3 }],
    ['another version', { v: 2 }],
  ])('refuses %s', (_n, patch) => {
    expect(() => decodeLineProposal(encodeJsonBase64url({ ...proposal, ...patch }))).toThrow(PayloadError);
  });
});
