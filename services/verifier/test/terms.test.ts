import { agentCaip19, contractAddress, termsHash, TESTNET_CAIP2, TESTNET_CIS8004, testnetGenesis, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { VerifierError } from '../src/errors.js';
import { checkTerms, decodeTerms, MAX_VALID_UNTIL_MS } from '../src/terms.js';
import { BUREAU, makeTerms, NOW, OWNER, termsHex } from './helpers.js';

const DOMAIN = { genesis: testnetGenesis(), bureau: BUREAU };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof VerifierError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('decodeTerms', () => {
  it('derives the context string and resource id', () => {
    const terms = makeTerms();
    const d = decodeTerms(termsHex(terms));
    expect(d.contextString).toBe(toHex(termsHash(terms)));
    expect(d.resourceId).toBe(agentCaip19(TESTNET_CAIP2, TESTNET_CIS8004, 42n));
    expect(d.resourceId.startsWith('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:')).toBe(true);
    expect(d.owner).toBe(OWNER);
  });

  it.each([
    ['', 'empty'],
    ['00', 'short'],
    [`${termsHex()}00`, 'trailing byte'],
    [`00${termsHex().slice(2)}`, 'wrong tag'],
  ])('rejects %#: %s', (hex) => {
    const e = (() => {
      try {
        decodeTerms(hex);
      } catch (x) {
        return x as VerifierError;
      }
      return null;
    })();
    expect(e?.code).toBe('bad_terms');
    expect(e?.status).toBe(400);
  });
});

describe('checkTerms', () => {
  const check = (overrides: Parameters<typeof makeTerms>[0], now = NOW): string =>
    code(() => checkTerms(decodeTerms(termsHex(makeTerms(overrides))), DOMAIN, now));

  it('accepts current terms for this network and bureau', () => {
    expect(check({})).toBe('no error');
  });

  it('refuses another network or bureau', () => {
    expect(check({ genesis: new Uint8Array(32).fill(1) })).toBe('wrong_domain');
    expect(check({ bureau: contractAddress(13000n, 1n) })).toBe('wrong_domain');
  });

  it('refuses expired terms (expiry or valid_until)', () => {
    expect(check({ expiry: BigInt(NOW) })).toBe('terms_expired');
    expect(check({ validUntil: BigInt(NOW - 1) })).toBe('terms_expired');
  });

  it('refuses a zero limit and an absurd valid_until', () => {
    expect(check({ lineLimit: 0n })).toBe('bad_terms');
    expect(check({ validUntil: MAX_VALID_UNTIL_MS + 1n })).toBe('bad_terms');
  });
});
