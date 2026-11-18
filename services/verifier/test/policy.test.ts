import { describe, expect, it } from 'vitest';
import { VerifierError } from '../src/errors.js';
import {
  checkPresentedStatements,
  checkRequestedClaims,
  DEFAULT_POLICY,
  dobUpperBound,
  EEA_COUNTRIES,
  isSupportedTier,
  MAX_DATE,
  MIN_DATE,
  type PresentedStatement,
  type RequestedClaim,
  requestedClaims,
  revealedValues,
  ymd,
} from '../src/policy.js';

const NOW = Date.UTC(2026, 10, 18, 12);
const VALID_UNTIL = Date.UTC(2027, 1, 16);

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof VerifierError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('dates', () => {
  it('ymd is UTC', () => {
    expect(ymd(Date.UTC(2026, 0, 2, 23, 59))).toBe('20260102');
    expect(() => ymd(Number.NaN)).toThrow(RangeError);
    expect(() => ymd(Date.UTC(10000, 0, 1))).toThrow(RangeError);
  });

  it('dobUpperBound is tomorrow minus the minimum age (exclusive bound)', () => {
    expect(dobUpperBound(NOW, 18)).toBe('20081119');
    // Leap day: on 28 Feb 2028 the bound is 29 Feb 2010, a numeric bound that is not a date.
    expect(dobUpperBound(Date.UTC(2028, 1, 28), 18)).toBe('20100229');
    expect(dobUpperBound(Date.UTC(2026, 11, 31, 23), 18)).toBe('20090101');
  });
});

describe('requestedClaims', () => {
  it('individual T0: adult, document valid through valid_until, EEA residence, account credential', () => {
    expect(requestedClaims(DEFAULT_POLICY, 'individual', 0, VALID_UNTIL, NOW)).toEqual([
      {
        type: 'identity',
        source: ['accountCredential'],
        issuers: ['did:ccd:testnet:idp:0', 'did:ccd:testnet:idp:3', 'did:ccd:testnet:idp:5'],
        statements: [
          { type: 'AttributeInRange', attributeTag: 'dob', lower: MIN_DATE, upper: '20081119' },
          { type: 'AttributeInRange', attributeTag: 'idDocExpiresAt', lower: '20270216', upper: MAX_DATE },
          { type: 'AttributeInSet', attributeTag: 'countryOfResidence', set: [...EEA_COUNTRIES] },
        ],
      },
    ]);
  });

  it('individual T1 adds the document number and issuer reveals', () => {
    const [claim] = requestedClaims(DEFAULT_POLICY, 'individual', 1, VALID_UNTIL, NOW);
    expect(claim?.statements.slice(3)).toEqual([
      { type: 'RevealAttribute', attributeTag: 'idDocNo' },
      { type: 'RevealAttribute', attributeTag: 'idDocIssuer' },
    ]);
  });

  it('company T0 and T2 use IdP 4 and the legal country', () => {
    const [t0] = requestedClaims(DEFAULT_POLICY, 'company', 0, VALID_UNTIL, NOW);
    expect(t0?.issuers).toEqual(['did:ccd:testnet:idp:4']);
    expect(t0?.statements).toEqual([{ type: 'AttributeInSet', attributeTag: 'legalCountry', set: [...EEA_COUNTRIES] }]);
    const [t2] = requestedClaims(DEFAULT_POLICY, 'company', 2, VALID_UNTIL, NOW);
    expect(t2?.statements.slice(1)).toEqual([
      { type: 'RevealAttribute', attributeTag: 'businessNumber' },
      { type: 'RevealAttribute', attributeTag: 'registrationAuth' },
    ]);
  });

  it('refuses tiers that do not exist for a credential type', () => {
    expect(isSupportedTier('individual', 2)).toBe(false);
    expect(isSupportedTier('company', 1)).toBe(false);
    expect(code(() => requestedClaims(DEFAULT_POLICY, 'individual', 2, VALID_UNTIL, NOW))).toBe('tier_not_supported');
    expect(code(() => requestedClaims(DEFAULT_POLICY, 'company', 1, VALID_UNTIL, NOW))).toBe('tier_not_supported');
  });
});

describe('checkRequestedClaims', () => {
  const expected = (): RequestedClaim[] => requestedClaims(DEFAULT_POLICY, 'individual', 1, VALID_UNTIL, NOW);
  const check = (claims: RequestedClaim[], now = NOW): string =>
    code(() => checkRequestedClaims(claims, DEFAULT_POLICY, 'individual', 1, VALID_UNTIL, now));

  it('accepts the policy claims, reordered sets and issuers, and an older age bound', () => {
    expect(check(expected())).toBe('no error');
    const c = expected();
    const s = c[0]!.statements[2]!;
    if (s.type === 'AttributeInSet') s.set.reverse();
    c[0]!.issuers.reverse();
    expect(check(c)).toBe('no error');
    // A request made yesterday still proves 18+ today.
    expect(check(requestedClaims(DEFAULT_POLICY, 'individual', 1, VALID_UNTIL, NOW - 86_400_000))).toBe('no error');
  });

  const mutations: Array<[string, (c: RequestedClaim[]) => void]> = [
    ['a later (weaker) age bound', (c) => { const s = c[0]!.statements[0]!; if (s.type === 'AttributeInRange') s.upper = '20091119'; }],
    ['a malformed age bound', (c) => { const s = c[0]!.statements[0]!; if (s.type === 'AttributeInRange') s.upper = '2008111'; }],
    ['another document expiry bound', (c) => { const s = c[0]!.statements[1]!; if (s.type === 'AttributeInRange') s.lower = '20270215'; }],
    ['a wider residence set', (c) => { const s = c[0]!.statements[2]!; if (s.type === 'AttributeInSet') s.set.push('US'); }],
    ['a duplicated set member', (c) => { const s = c[0]!.statements[2]!; if (s.type === 'AttributeInSet') s.set[0] = s.set[1]!; }],
    ['a missing reveal', (c) => void c[0]!.statements.pop()],
    ['an extra statement', (c) => void c[0]!.statements.push({ type: 'RevealAttribute', attributeTag: 'firstName' })],
    ['reordered statements', (c) => void c[0]!.statements.reverse()],
    ['identity credentials allowed', (c) => void (c[0]!.source = ['identityCredential', 'accountCredential'])],
    ['another issuer', (c) => void c[0]!.issuers.push('did:ccd:testnet:idp:9')],
    ['two claims', (c) => void c.push(structuredClone(c[0]!))],
    ['no claims', (c) => void c.splice(0)],
  ];
  it.each(mutations)('refuses %s', (_name, mutate) => {
    const c = expected();
    mutate(c);
    expect(check(c)).toBe('statements_mismatch');
  });
});

describe('checkPresentedStatements and revealedValues', () => {
  const requested = requestedClaims(DEFAULT_POLICY, 'individual', 1, VALID_UNTIL, NOW)[0]!.statements;
  const presented = (): PresentedStatement[] =>
    requested.map((s) =>
      s.type === 'RevealAttribute' ? { type: 'AttributeValue', attributeTag: s.attributeTag, attributeValue: `v-${s.attributeTag}` } : structuredClone(s),
    );

  it('accepts answers in order, with sets in any order', () => {
    const p = presented();
    const s = p[2]!;
    if (s.type === 'AttributeInSet') s.set.reverse();
    expect(code(() => checkPresentedStatements(requested, p))).toBe('no error');
    expect(revealedValues(p, 1)).toEqual(['v-idDocNo', 'v-idDocIssuer']);
  });

  it('refuses a reveal answered by a range, a changed bound, a missing answer', () => {
    const a = presented();
    a[3] = { type: 'AttributeInSet', attributeTag: 'idDocNo', set: ['x'] };
    expect(code(() => checkPresentedStatements(requested, a))).toBe('statements_mismatch');
    const b = presented();
    const r = b[0]!;
    if (r.type === 'AttributeInRange') r.upper = '20991231';
    expect(code(() => checkPresentedStatements(requested, b))).toBe('statements_mismatch');
    expect(code(() => checkPresentedStatements(requested, presented().slice(1)))).toBe('statements_mismatch');
  });

  it('revealedValues needs each value exactly once', () => {
    const p = presented();
    expect(code(() => revealedValues(p, 2))).toBe('statements_mismatch');
    p.push({ type: 'AttributeValue', attributeTag: 'idDocNo', attributeValue: 'again' });
    expect(code(() => revealedValues(p, 1))).toBe('statements_mismatch');
  });
});
