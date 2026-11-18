import { ed25519KeyId, type Standing } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  checkHelloTimes,
  checkTerms,
  isSameOwner,
  keyBoundTo,
  lineSpendDecision,
  type LineSpendInput,
  linkedStandingKey,
  MAX_CYCLE_MS,
  sessionPublicKey,
} from '../src/index.js';
import {
  agent,
  BUYER_KEY,
  BUYER_OWNER,
  BUYER_PUB,
  BUYER_TOKEN,
  BUYER_WALLET,
  CCD,
  DAY,
  lineRecord,
  NOW_MS,
  registration,
  SELLER_KEY,
  SELLER_OWNER,
  SELLER_TOKEN,
  SELLER_WALLET,
  sellerRecord,
  STRANGER,
  SUBJECT_KEY,
} from './fakes.js';

const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
const FLAGGED: Standing = { ...ZERO, openDefaults: 1, flagUntil: BigInt(NOW_MS + DAY) };

function spendInput(patch: Partial<LineSpendInput> = {}): LineSpendInput {
  return {
    line: lineRecord(),
    nowMs: BigInt(NOW_MS),
    lineStanding: ZERO,
    linkedStanding: ZERO,
    registryOk: true,
    buyerAgent: agent(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET),
    buyerKey: registration(BUYER_OWNER, BUYER_KEY),
    sellerAgent: agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET),
    ...patch,
  };
}

describe('lineSpendDecision mirrors check_spend for a line', () => {
  it('is Go for a healthy line', () => {
    expect(lineSpendDecision(spendInput())).toEqual({ go: true });
  });

  it('returns each NoGo reason, in the contract\'s order', () => {
    const cases: [Partial<LineSpendInput>, string][] = [
      [{ line: { ...lineRecord(), status: 'Closed' }, registryOk: false }, 'LineNotActive'],
      [{ line: { ...lineRecord(), validUntil: BigInt(NOW_MS) }, lineStanding: FLAGGED }, 'LineExpired'],
      [{ lineStanding: FLAGGED, registryOk: false }, 'OwnerDefaulted'],
      [{ linkedStanding: FLAGGED }, 'OwnerDefaulted'],
      [{ registryOk: false, buyerAgent: null }, 'RegistryChanged'],
      [{ buyerAgent: null, buyerKey: null }, 'AgentRevoked'],
      [{ buyerAgent: { ...agent(BUYER_TOKEN, BUYER_OWNER, null), status: 'Revoked' } }, 'AgentRevoked'],
      [{ buyerAgent: agent(BUYER_TOKEN, STRANGER, null), buyerKey: null }, 'OwnerChanged'],
      [{ buyerKey: null, sellerAgent: null }, 'KeyRevokedOrDisplaced'],
      [{ buyerKey: registration(BUYER_OWNER, BUYER_KEY, 'Revoked') }, 'KeyRevokedOrDisplaced'],
      [{ buyerKey: registration(STRANGER, BUYER_KEY) }, 'KeyRevokedOrDisplaced'],
      [{ sellerAgent: null }, 'SellerNotActive'],
      [{ sellerAgent: { ...agent(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET), status: 'Revoked' } }, 'SellerNotActive'],
    ];
    for (const [patch, reason] of cases) expect(lineSpendDecision(spendInput(patch))).toEqual({ go: false, reason });
  });

  it('a flag counts only while defaults are open and the flag has not lapsed', () => {
    expect(lineSpendDecision(spendInput({ lineStanding: { ...FLAGGED, flagUntil: BigInt(NOW_MS) } }))).toEqual({ go: true });
    expect(lineSpendDecision(spendInput({ lineStanding: { ...FLAGGED, openDefaults: 0 } }))).toEqual({ go: true });
    expect(lineSpendDecision(spendInput({ linkedStanding: null }))).toEqual({ go: true });
  });
});

describe('keys', () => {
  it('sessionPublicKey accepts only ccdtab:session-v1 ed25519 32-byte keys', () => {
    expect(sessionPublicKey(BUYER_KEY)).toEqual(BUYER_PUB);
    expect(sessionPublicKey(ed25519KeyId(BUYER_PUB, 'ccdtab:attestor-v1'))).toBeNull();
    expect(sessionPublicKey({ ...BUYER_KEY, keyType: 'secp256k1' })).toBeNull();
    expect(sessionPublicKey({ ...BUYER_KEY, publicKey: new Uint8Array(33) })).toBeNull();
  });

  it('keyBoundTo is the displacement check', () => {
    expect(keyBoundTo(registration(BUYER_OWNER, BUYER_KEY), BUYER_OWNER, BUYER_KEY)).toBe(true);
    expect(keyBoundTo(null, BUYER_OWNER, BUYER_KEY)).toBe(false);
    expect(keyBoundTo(registration(BUYER_OWNER, BUYER_KEY, 'Revoked'), BUYER_OWNER, BUYER_KEY)).toBe(false);
    expect(keyBoundTo(registration(STRANGER, BUYER_KEY), BUYER_OWNER, BUYER_KEY)).toBe(false);
    expect(keyBoundTo(registration(BUYER_OWNER, SELLER_KEY), BUYER_OWNER, BUYER_KEY)).toBe(false);
    const attestor = ed25519KeyId(BUYER_PUB, 'ccdtab:attestor-v1');
    expect(keyBoundTo(registration(BUYER_OWNER, attestor), BUYER_OWNER, attestor)).toBe(false);
  });

  it('a T1/T2 line links its owner account; a T0 line links nothing', () => {
    expect(linkedStandingKey(lineRecord())).toEqual({ kind: 'account', account: BUYER_OWNER });
    expect(linkedStandingKey({ ...lineRecord(), standingKey: { kind: 'account', account: BUYER_OWNER } })).toBeNull();
    expect(lineRecord().standingKey).toEqual({ kind: 'subject', subjectKey: SUBJECT_KEY });
  });
});

describe('isSameOwner mirrors openTab check 6', () => {
  const seller = sellerRecord(SELLER_OWNER, SELLER_WALLET, SELLER_KEY);
  it('is false for unrelated parties', () => {
    expect(isSameOwner(lineRecord(), seller, SELLER_OWNER)).toBe(false);
  });
  it('catches each self-dealing combination', () => {
    expect(isSameOwner(lineRecord(), { ...seller, owner: BUYER_OWNER }, SELLER_OWNER)).toBe(true);
    expect(isSameOwner(lineRecord(), seller, BUYER_OWNER)).toBe(true);
    expect(isSameOwner(lineRecord(), { ...seller, owner: BUYER_WALLET }, SELLER_OWNER)).toBe(true);
    expect(isSameOwner(lineRecord(), { ...seller, wallet: BUYER_OWNER }, SELLER_OWNER)).toBe(true);
    expect(isSameOwner(lineRecord(), { ...seller, wallet: BUYER_WALLET }, SELLER_OWNER)).toBe(true);
  });
  it('a line without a buyer wallet compares owners only', () => {
    const line = { ...lineRecord(), buyerWallet: null };
    expect(isSameOwner(line, { ...seller, wallet: BUYER_WALLET }, SELLER_OWNER)).toBe(false);
  });
});

describe('checkTerms', () => {
  const seller = sellerRecord(SELLER_OWNER, SELLER_WALLET, SELLER_KEY);
  const base = { terms: { limit: 10n * CCD, cycleMs: 3_600_000n, maxLanes: 4 }, line: lineRecord(), lineStanding: ZERO, seller, nowMs: BigInt(NOW_MS) };

  it('passes terms inside every bound', () => {
    expect(checkTerms(base)).toBeNull();
  });

  it('reports the first violated bound with the allowed range', () => {
    expect(checkTerms({ ...base, terms: { ...base.terms, maxLanes: 0 } })?.code).toBe('lanes_out_of_range');
    expect(checkTerms({ ...base, terms: { ...base.terms, maxLanes: 5 }, local: { maxLanes: 4 } })?.message).toBe('maxLanes must be 1..4');
    expect(checkTerms({ ...base, terms: { ...base.terms, cycleMs: MAX_CYCLE_MS + 1n } })?.code).toBe('cycle_out_of_range');
    expect(checkTerms({ ...base, terms: { ...base.terms, cycleMs: 120_000n }, local: { minCycleMs: 600_000n } })?.message).toBe(
      'cycleMs must be 600000..86400000',
    );
    expect(checkTerms({ ...base, terms: { ...base.terms, cycleMs: 3_600_000n }, local: { maxCycleMs: 60_000n } })?.code).toBe('cycle_out_of_range');
    expect(checkTerms({ ...base, local: { minBuyerTier: 2 } })?.code).toBe('tier_too_low');
    expect(checkTerms({ ...base, local: { minBuyerK: 1 } })?.code).toBe('standing_too_low');
    expect(checkTerms({ ...base, terms: { ...base.terms, limit: 0n } })?.code).toBe('limit_out_of_range');
    expect(checkTerms({ ...base, line: { ...lineRecord(), perSellerMax: 5n * CCD } })?.message).toBe('limit must be 1..5000000 microCCD');
    expect(checkTerms({ ...base, line: { ...lineRecord(), openTotal: 600n * CCD } })?.message).toBe('limit must be 1..0 microCCD');
    expect(checkTerms({ ...base, local: { maxTabLimit: CCD } })?.code).toBe('limit_out_of_range');
  });

  it('counts the daily budget only for the current day', () => {
    const today = BigInt(NOW_MS) / BigInt(DAY);
    const busy = { ...seller, day: today, tabsToday: 100 };
    expect(checkTerms({ ...base, seller: busy })?.code).toBe('daily_budget_exhausted');
    expect(checkTerms({ ...base, seller: { ...busy, day: today - 1n } })).toBeNull();
  });
});

describe('checkHelloTimes', () => {
  it('enforces the window, the future bound and expiry', () => {
    expect(checkHelloTimes(100, 160, 100, 0)).toBeNull();
    expect(checkHelloTimes(100, 161, 100, 0)).toBe('invalid_window');
    expect(checkHelloTimes(100, 100, 100, 0)).toBe('invalid_window');
    expect(checkHelloTimes(105, 130, 100, 5)).toBeNull();
    expect(checkHelloTimes(106, 130, 100, 5)).toBe('iat_in_future');
    expect(checkHelloTimes(50, 95, 100, 5)).toBeNull();
    expect(checkHelloTimes(50, 94, 100, 5)).toBe('expired');
  });
});
