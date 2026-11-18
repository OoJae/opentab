/**
 * Eligibility statements per credential type and tier, and the checks that an anchored verification
 * request and a presentation carry exactly those statements.
 *
 * Individual identities: T0 proves adult age, a document valid through the line's `valid_until` and
 * residence in the allowed set; T1 also reveals the document number and issuer. Company identities
 * (IdP 4 on testnet): T0 proves the registration country; T2 also reveals the business number and
 * registration authority. Every request asks for an account credential, so the proof is bound to
 * an on-chain credential that the attestor can find on the owner account.
 */
import { refuse } from './errors.js';

export type CredentialType = 'individual' | 'company';
export type TierNumber = 0 | 1 | 2;

export const ATTRIBUTE_TAGS = [
  'firstName',
  'lastName',
  'sex',
  'dob',
  'countryOfResidence',
  'nationality',
  'idDocType',
  'idDocNo',
  'idDocIssuer',
  'idDocIssuedAt',
  'idDocExpiresAt',
  'nationalIdNo',
  'taxIdNo',
  'lei',
  'legalName',
  'legalCountry',
  'businessNumber',
  'registrationAuth',
] as const;
export type AttributeTag = (typeof ATTRIBUTE_TAGS)[number];

/** Requested statements (the verification request side). */
export type RequestedStatement =
  | { type: 'RevealAttribute'; attributeTag: AttributeTag }
  | { type: 'AttributeInSet'; attributeTag: AttributeTag; set: string[] }
  | { type: 'AttributeNotInSet'; attributeTag: AttributeTag; set: string[] }
  | { type: 'AttributeInRange'; attributeTag: AttributeTag; lower: string; upper: string };

/** Proven statements (the presentation side): a reveal becomes `AttributeValue`. */
export type PresentedStatement =
  | { type: 'AttributeValue'; attributeTag: AttributeTag; attributeValue: string }
  | { type: 'AttributeInSet'; attributeTag: AttributeTag; set: string[] }
  | { type: 'AttributeNotInSet'; attributeTag: AttributeTag; set: string[] }
  | { type: 'AttributeInRange'; attributeTag: AttributeTag; lower: string; upper: string };

export type CredentialSource = 'identityCredential' | 'accountCredential';

/** One `subjectClaims` entry as the verification service takes and returns it. */
export interface RequestedClaim {
  type: 'identity';
  source: CredentialSource[];
  statements: RequestedStatement[];
  issuers: string[];
}

export interface PolicyConfig {
  /** Identity providers accepted for individual credentials. */
  readonly individualIdps: readonly number[];
  /** Identity providers accepted for company credentials (Global FinReg is IdP 4 on testnet). */
  readonly companyIdps: readonly number[];
  /** ISO 3166-1 alpha-2 codes accepted as `countryOfResidence`. */
  readonly residenceCountries: readonly string[];
  /** ISO 3166-1 alpha-2 codes accepted as `legalCountry`. */
  readonly companyCountries: readonly string[];
  /** Minimum age in years for individuals. */
  readonly minAge: number;
}

/** The EU member states plus Iceland, Liechtenstein and Norway. */
export const EEA_COUNTRIES: readonly string[] = Object.freeze([
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT',
  'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'IS', 'LI', 'NO',
]);

export const DEFAULT_POLICY: PolicyConfig = Object.freeze({
  individualIdps: [0, 3, 5],
  companyIdps: [4],
  residenceCountries: EEA_COUNTRIES,
  companyCountries: EEA_COUNTRIES,
  minAge: 18,
});

/** The lower and upper sentinels the Concordium SDK uses for open-ended date ranges. */
export const MIN_DATE = '18000101';
export const MAX_DATE = '99990101';

/** Attributes each reveal tier discloses, in subject-key order. */
export const REVEALED_ATTRIBUTES = Object.freeze({
  1: ['idDocNo', 'idDocIssuer'],
  2: ['businessNumber', 'registrationAuth'],
} as const);

/** Individuals can hold T0 or T1, companies T0 or T2. */
export function isSupportedTier(type: CredentialType, tier: TierNumber): boolean {
  return tier === 0 || (type === 'individual' ? tier === 1 : tier === 2);
}

export function idpsFor(policy: PolicyConfig, type: CredentialType): readonly number[] {
  return type === 'individual' ? policy.individualIdps : policy.companyIdps;
}

export function idpDid(index: number): string {
  return `did:ccd:testnet:idp:${index}`;
}

/** `YYYYMMDD` of a UTC instant. */
export function ymd(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) throw new RangeError('invalid date');
  const y = d.getUTCFullYear();
  if (y < 1000 || y > 9998) throw new RangeError('date out of range');
  return `${y}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Exclusive upper bound on `dob` for "at least `minAge` years old on the UTC day of `nowMs`":
 * tomorrow's month and day, `minAge` years back (the SDK's `addMinimumAge` rule, in UTC).
 */
export function dobUpperBound(nowMs: number, minAge: number): string {
  const tomorrow = ymd(nowMs + 86_400_000);
  return `${Number(tomorrow.slice(0, 4)) - minAge}${tomorrow.slice(4)}`;
}

/** The claims to request for a credential type and tier. `validUntilMs` is the line's `valid_until`. */
export function requestedClaims(
  policy: PolicyConfig,
  type: CredentialType,
  tier: TierNumber,
  validUntilMs: number,
  nowMs: number,
): RequestedClaim[] {
  if (!isSupportedTier(type, tier)) throw refuse('tier_not_supported', `tier T${tier} is not offered for ${type} credentials`);
  const statements: RequestedStatement[] =
    type === 'individual'
      ? [
          { type: 'AttributeInRange', attributeTag: 'dob', lower: MIN_DATE, upper: dobUpperBound(nowMs, policy.minAge) },
          { type: 'AttributeInRange', attributeTag: 'idDocExpiresAt', lower: ymd(validUntilMs), upper: MAX_DATE },
          { type: 'AttributeInSet', attributeTag: 'countryOfResidence', set: [...policy.residenceCountries] },
        ]
      : [{ type: 'AttributeInSet', attributeTag: 'legalCountry', set: [...policy.companyCountries] }];
  if (tier !== 0) {
    for (const tag of REVEALED_ATTRIBUTES[tier]) statements.push({ type: 'RevealAttribute', attributeTag: tag });
  }
  return [{ type: 'identity', source: ['accountCredential'], statements, issuers: idpsFor(policy, type).map(idpDid) }];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === a.length && sb.size === b.length && sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

const YMD_RE = /^[0-9]{8}$/;

function statementMatchesPolicy(actual: RequestedStatement, expected: RequestedStatement): boolean {
  if (actual.type !== expected.type || actual.attributeTag !== expected.attributeTag) return false;
  switch (expected.type) {
    case 'RevealAttribute':
      return true;
    case 'AttributeInSet':
    case 'AttributeNotInSet':
      return actual.type === expected.type && sameSet(actual.set, expected.set);
    case 'AttributeInRange': {
      if (actual.type !== 'AttributeInRange' || actual.lower !== expected.lower) return false;
      // The age bound moves with the calendar: a request made earlier carries an earlier (stricter)
      // bound, which still proves the minimum age now. Every other bound must match exactly.
      if (expected.attributeTag === 'dob') return YMD_RE.test(actual.upper) && actual.upper <= expected.upper;
      return actual.upper === expected.upper;
    }
  }
}

/**
 * Checks that the claims of an anchored verification request are exactly the policy's claims for
 * this type and tier, evaluated at `nowMs`. Throws `statements_mismatch`.
 */
export function checkRequestedClaims(
  actual: readonly RequestedClaim[],
  policy: PolicyConfig,
  type: CredentialType,
  tier: TierNumber,
  validUntilMs: number,
  nowMs: number,
): void {
  const [expected] = requestedClaims(policy, type, tier, validUntilMs, nowMs);
  const [claim] = actual;
  const ok =
    expected !== undefined &&
    claim !== undefined &&
    actual.length === 1 &&
    claim.type === 'identity' &&
    claim.source.length === 1 &&
    claim.source[0] === 'accountCredential' &&
    sameSet(claim.issuers, expected.issuers) &&
    claim.statements.length === expected.statements.length &&
    claim.statements.every((s, i) => {
      const e = expected.statements[i];
      return e !== undefined && statementMatchesPolicy(s, e);
    });
  if (!ok) throw refuse('statements_mismatch', 'the verification request does not carry the statements this tier requires');
}

/**
 * Checks that proven statements answer the requested ones in order (the SDK's rule: a reveal is
 * answered by `AttributeValue`, sets compare as sets, ranges compare bound for bound).
 */
export function checkPresentedStatements(requested: readonly RequestedStatement[], presented: readonly PresentedStatement[]): void {
  const ok =
    requested.length === presented.length &&
    requested.every((r, i) => {
      const p = presented[i];
      if (p === undefined || p.attributeTag !== r.attributeTag) return false;
      switch (r.type) {
        case 'RevealAttribute':
          return p.type === 'AttributeValue';
        case 'AttributeInSet':
        case 'AttributeNotInSet':
          return p.type === r.type && sameSet(p.set, r.set);
        case 'AttributeInRange':
          return p.type === 'AttributeInRange' && p.lower === r.lower && p.upper === r.upper;
      }
    });
  if (!ok) throw refuse('statements_mismatch', 'the presentation does not prove the requested statements');
}

/** The revealed values of a reveal tier, in subject-key order. Each tag must be revealed exactly once. */
export function revealedValues(presented: readonly PresentedStatement[], tier: 1 | 2): [string, string] {
  const [first, second] = REVEALED_ATTRIBUTES[tier];
  const value = (tag: AttributeTag): string => {
    const hits = presented.filter((s) => s.type === 'AttributeValue' && s.attributeTag === tag);
    const hit = hits[0];
    if (hits.length !== 1 || hit === undefined || hit.type !== 'AttributeValue') {
      throw refuse('statements_mismatch', `the presentation must reveal ${tag} exactly once`);
    }
    return hit.attributeValue;
  };
  return [value(first), value(second)];
}
