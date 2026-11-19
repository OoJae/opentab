import {
  accountAddressFromBase58,
  decodeLineTermsV1,
  ed25519KeyId,
  encodeLineTermsV1,
  fromHex,
  sessionKeyHash,
  termsHash,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { encodeJsonBase64url, PayloadError } from '../src/lib/base64url.js';
import { buildLineTerms, buyerResourceId, decodeLineProposal, describeTerms, type TermsInput, termsHashHex, termsHex, termsProblems } from '../src/lib/terms.js';
import { BUREAU_INDEX, NOW, OWNER, SESSION_PUB } from './fakes.js';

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
  ])('reports %s', (_n, patch, words) => {
    expect(termsProblems({ ...input, ...patch }, NOW).join(' ')).toContain(words);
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

  it.each([
    ['an unknown field', { owner: OWNER }],
    ['a short key', { sessionKey: 'ab'.repeat(31) }],
    ['an uppercase key', { sessionKey: toHex(SESSION_PUB).toUpperCase() }],
    ['a negative limit', { lineLimit: '-1' }],
    ['a numeric limit', { lineLimit: 100 }],
    ['an amount beyond u64', { lineLimit: '18446744073709551616' }],
    ['an unknown tier', { tier: 3 }],
    ['another version', { v: 2 }],
  ])('refuses %s', (_n, patch) => {
    expect(() => decodeLineProposal(encodeJsonBase64url({ ...proposal, ...patch }))).toThrow(PayloadError);
  });
});
