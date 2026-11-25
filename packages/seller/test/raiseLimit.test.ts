/**
 * The seller's side of raiseLimit and pruneExpired: the contract's ceiling and checks, the seller's
 * own condition (an on-time, acked settlement), the LimitV1 signed in keyd (a real in-process keyd
 * with a TEST-ONLY seed) and the parameter handed to the submitter; and pruneExpired's rule per key
 * and its relay call. Nothing here talks to a chain.
 */
import {
  decodePruneExpiredParams,
  decodeRaiseLimitParams,
  ed25519KeyId,
  ed25519PublicKey,
  LimitV1Codec,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabView,
  toHex,
  zeroHash,
} from '@opentab/codec';
import { createLocalSigners } from '@opentab/keyd';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMIT_TTL_MS,
  isPrunable,
  MAX_RELAYED_PRUNE_KEYS,
  newLimitRaise,
  planLimitRaise,
  pruneEffect,
  type RaiseFacts,
  type RaiseReads,
  RaiseRefused,
  raiseCeiling,
  raiseTabLimit,
  readRaiseFacts,
  relayPruneExpired,
  type RelayPort,
  standingAfterPrune,
} from '../src/index.js';
import { BUREAU, BUYER_OWNER, CCD, GENESIS, HOUR, makeLine, makeTab, OTHER_SEED, SELLER_OWNER, SELLER_PUB, SELLER_SEED, SELLER_TOKEN, SELLER_WALLET, T0 } from './helpers.js';

const NOW = T0 + HOUR;
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };

function makeSeller(over: Partial<SellerView> = {}): SellerView {
  return {
    owner: SELLER_OWNER,
    wallet: SELLER_WALLET,
    idp: 0,
    createdAt: T0 - 1000n * HOUR,
    sessionKey: ed25519KeyId(SELLER_PUB),
    policy: {
      maxTabLimit: 300n * CCD,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 24n * HOUR,
      maxNewTabsPerDay: 100,
      priceScheduleHash: zeroHash(),
      admitBadgeInvalid: false,
    },
    registeredAt: T0 - 10n * HOUR,
    day: 0n,
    tabsToday: 0,
    ...over,
  };
}

/** Tab 7 at 100 CCD on line 1 (1000 CCD, 500 a seller), settled on time and acked. */
const PAID = { lastSettledCycle: 0, lastSettledAt: T0 + HOUR / 2n, lastOnTime: true, lastAcked: true, settledTotal: 40n * CCD } as const;

function facts(over: Partial<RaiseFacts> = {}): RaiseFacts {
  return {
    tabId: 7n,
    tab: makeTab(PAID),
    line: makeLine(),
    seller: makeSeller(),
    otherTabs: [],
    standings: [ZERO],
    signingKey: SELLER_PUB,
    nowMs: NOW,
    ...over,
  };
}

const refusal = (f: RaiseFacts, limit: bigint | null = 200n * CCD, policy = {}): string | null => {
  const p = planLimitRaise(f, limit, policy);
  return p.ok ? null : p.refusal;
};

describe('raiseCeiling: the contract’s bound on new_limit', () => {
  it('is the smallest of the policy maximum, per_seller_max, the line headroom and the room left for this seller', () => {
    const tab = makeTab(PAID);
    // Line 1000 CCD with 600 open in all (this tab's 100 included): headroom 1000 - 500 = 500.
    const line = makeLine({ openTotal: 600n * CCD, openTabs: [7n, 8n, 9n] });
    const sameOwner = makeTab({ sellerToken: 78n, limit: 150n * CCD });
    const sameToken = makeTab({ sellerOwner: BUYER_OWNER, limit: 50n * CCD });
    const someoneElse = makeTab({ sellerToken: 79n, sellerOwner: BUYER_OWNER, limit: 300n * CCD });
    const b = raiseCeiling(tab, line, makeSeller(), [sameOwner, sameToken, someoneElse]);
    expect(b).toEqual({ policyMax: 300n * CCD, lineHeadroom: 500n * CCD, perSellerRoom: 300n * CCD, ceiling: 300n * CCD });
    expect(raiseCeiling(tab, line, makeSeller({ policy: { ...makeSeller().policy, maxTabLimit: 120n * CCD } }), []).ceiling).toBe(120n * CCD);
    expect(raiseCeiling(tab, makeLine({ openTotal: 950n * CCD }), makeSeller(), []).lineHeadroom).toBe(150n * CCD);
    expect(raiseCeiling(tab, makeLine({ perSellerMax: 200n * CCD }), makeSeller(), [sameOwner]).perSellerRoom).toBe(50n * CCD);
    // Room never goes below zero.
    expect(raiseCeiling(tab, makeLine({ perSellerMax: 100n * CCD }), makeSeller(), [sameOwner]).ceiling).toBe(0n);
  });
});

describe('planLimitRaise', () => {
  it('plans a raise within the ceiling, and raises to the ceiling when no amount is given', () => {
    const p = planLimitRaise(facts(), 200n * CCD);
    expect(p).toMatchObject({ ok: true, tabId: 7n, current: 100n * CCD, newLimit: 200n * CCD });
    expect(planLimitRaise(facts(), null)).toMatchObject({ ok: true, newLimit: 300n * CCD });
  });

  it('refuses in the contract’s order: tab, line, expiry, flag, seller record, pinned key', () => {
    expect(refusal(facts({ tab: null }))).toBe('tab_not_found');
    expect(refusal(facts({ tab: makeTab({ ...PAID, status: 'Defaulted' }) }))).toBe('tab_not_active');
    expect(refusal(facts({ tab: makeTab({ ...PAID, closeRequestedAt: NOW - 1n }) }))).toBe('tab_not_active');
    expect(refusal(facts({ line: null }))).toBe('line_not_found');
    expect(refusal(facts({ line: makeLine({ status: 'Closed' }) }))).toBe('line_not_active');
    expect(refusal(facts({ line: makeLine({ validUntil: NOW }) }))).toBe('line_expired');
    expect(refusal(facts({ standings: [ZERO, { ...ZERO, openDefaults: 1, flagUntil: NOW + 1n }] }))).toBe('owner_flagged');
    // A flag whose time ran out, or one with nothing open, flags nobody.
    expect(refusal(facts({ standings: [{ ...ZERO, openDefaults: 1, flagUntil: NOW }] }))).toBeNull();
    expect(refusal(facts({ seller: null }))).toBe('unknown_seller');
    expect(refusal(facts({ seller: makeSeller({ owner: BUYER_OWNER }) }))).toBe('unknown_seller');
    expect(refusal(facts({ signingKey: ed25519PublicKey(OTHER_SEED) }))).toBe('key_not_pinned');
  });

  it('needs an on-time, acked settlement by default; the policy can waive it', () => {
    expect(refusal(facts({ tab: makeTab() }))).toBe('no_acked_settlement');
    expect(refusal(facts({ tab: makeTab({ ...PAID, lastAcked: false }) }))).toBe('no_acked_settlement');
    expect(refusal(facts({ tab: makeTab({ ...PAID, lastOnTime: false }) }))).toBe('no_acked_settlement');
    expect(refusal(facts({ tab: makeTab() }), 200n * CCD, { requireAckedSettlement: false })).toBeNull();
  });

  it('refuses an amount that does not raise the limit or exceeds the ceiling', () => {
    expect(refusal(facts(), 100n * CCD)).toBe('not_a_raise');
    expect(refusal(facts(), 300n * CCD + 1n)).toBe('over_ceiling');
    const full = facts({ line: makeLine({ perSellerMax: 100n * CCD }) });
    expect(refusal(full, null)).toBe('not_a_raise');
  });
});

class Reads implements RaiseReads {
  readonly tabs = new Map<bigint, TabView>();
  readonly standing = new Map<string, Standing>();
  readonly line = makeLine({ openTabs: [7n, 8n] });
  readonly seller = makeSeller();
  readonly asked: string[] = [];
  async tabOf(id: bigint) {
    this.asked.push(`tabOf(${id})`);
    return this.tabs.get(id) ?? null;
  }
  async lineOf(id: bigint) {
    this.asked.push(`lineOf(${id})`);
    return this.line;
  }
  async sellerOf(id: bigint) {
    this.asked.push(`sellerOf(${id})`);
    return id === SELLER_TOKEN ? this.seller : null;
  }
  async standingOf(key: StandingKey) {
    const id = key.kind === 'account' ? `account:${toHex(key.account)}` : `subject:${toHex(key.subjectKey)}`;
    this.asked.push(`standingOf(${key.kind})`);
    return this.standing.get(id) ?? ZERO;
  }
}

describe('readRaiseFacts', () => {
  it('reads the tab, its line and seller, the line’s other open tabs and both standing keys of a T1 line', async () => {
    const reads = new Reads();
    reads.tabs.set(7n, makeTab(PAID));
    reads.tabs.set(8n, makeTab({ limit: 5n * CCD }));
    const t1 = makeLine({ tier: 1, standingKey: { kind: 'subject', subjectKey: zeroHash() }, openTabs: [7n, 8n] });
    Object.assign(reads.line, t1);
    const f = await readRaiseFacts(reads, 7n, SELLER_PUB, NOW);
    expect(f.otherTabs.map((t) => t.limit)).toEqual([5n * CCD]);
    expect(f.standings).toHaveLength(2);
    expect(reads.asked.filter((a) => a.startsWith('standingOf'))).toEqual(['standingOf(subject)', 'standingOf(account)']);
  });

  it('stops after a missing tab', async () => {
    const reads = new Reads();
    const f = await readRaiseFacts(reads, 9n, SELLER_PUB, NOW);
    expect(f.tab).toBeNull();
    expect(reads.asked).toEqual(['tabOf(9)']);
  });
});

describe('newLimitRaise', () => {
  it('expires ttl after now, with a random nonce, and refuses a ttl keyd would not sign', () => {
    const a = newLimitRaise({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, newLimit: 2n, nowMs: NOW });
    const b = newLimitRaise({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, newLimit: 2n, nowMs: NOW });
    expect(a.expiry).toBe(NOW + BigInt(DEFAULT_LIMIT_TTL_MS));
    expect(a.nonce).not.toBe(b.nonce);
    expect(() => newLimitRaise({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, newLimit: 2n, nowMs: NOW, ttlMs: 15 * 60_000 + 1 })).toThrow(RangeError);
    expect(() => newLimitRaise({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, newLimit: 2n, nowMs: NOW, ttlMs: 0 })).toThrow(RangeError);
  });
});

describe('raiseTabLimit with keyd', () => {
  async function world() {
    const signers = await createLocalSigners({ bureau: BUREAU, sellerSeed: SELLER_SEED, now: () => Number(NOW) });
    signers.tabs.set({ tabId: 7n, maxLanes: 4, openedAt: T0, cycleMs: HOUR, sellerKeys: [SELLER_PUB] });
    const reads = new Reads();
    reads.tabs.set(7n, makeTab(PAID));
    reads.tabs.set(8n, makeTab({ limit: 5n * CCD }));
    const sent: Uint8Array[] = [];
    const submit = async (parameter: Uint8Array) => {
      sent.push(parameter);
      return { txHash: 'ab'.repeat(32) };
    };
    return { signers, reads, sent, submit };
  }

  it('signs the grant in keyd and hands the exact raiseLimit parameter to the submitter', async () => {
    const w = await world();
    try {
      const r = await raiseTabLimit({ reads: w.reads, signer: w.signers.seller, submit: w.submit, genesis: GENESIS, bureau: BUREAU, tabId: 7n, newLimit: 150n * CCD, now: () => Number(NOW) });
      expect(r.txHash).toBe('ab'.repeat(32));
      expect(w.sent).toHaveLength(1);
      const p = decodeRaiseLimitParams(w.sent[0]!);
      expect(p.tabId).toBe(7n);
      expect(p.limit).toMatchObject({ tabId: 7n, newLimit: 150n * CCD, expiry: NOW + BigInt(DEFAULT_LIMIT_TTL_MS) });
      expect(LimitV1Codec.verify(p.limit, p.sellerSig, SELLER_PUB)).toBe(true);
    } finally {
      await w.signers.keyring.close();
    }
  });

  it('signs and sends nothing when the plan refuses', async () => {
    const w = await world();
    try {
      w.reads.tabs.set(7n, makeTab());
      await expect(
        raiseTabLimit({ reads: w.reads, signer: w.signers.seller, submit: w.submit, genesis: GENESIS, bureau: BUREAU, tabId: 7n, newLimit: 150n * CCD, now: () => Number(NOW) }),
      ).rejects.toBeInstanceOf(RaiseRefused);
      expect(w.sent).toHaveLength(0);
    } finally {
      await w.signers.keyring.close();
    }
  });
});

describe('pruneExpired', () => {
  const flagged: Standing = { ...ZERO, defaultsTotal: 1, flagUntil: NOW };

  it('expires only keys with nothing open whose flag was set and ran out', () => {
    expect(isPrunable(flagged, NOW)).toBe(true);
    expect(isPrunable(flagged, NOW - 1n)).toBe(false);
    expect(isPrunable({ ...flagged, openLimits: 1n }, NOW)).toBe(false);
    expect(isPrunable({ ...flagged, openDefaults: 1 }, NOW)).toBe(false);
    expect(isPrunable(ZERO, NOW)).toBe(false);
  });

  it('deletes a plain record and keeps earned ladder steps or on-time cycles', () => {
    expect(pruneEffect(flagged, NOW)).toBe('delete');
    expect(standingAfterPrune(flagged, NOW)).toEqual(ZERO);
    const earned = { ...flagged, k: 2, onTimeCycles: 3 };
    expect(pruneEffect(earned, NOW)).toBe('clear_default');
    expect(standingAfterPrune(earned, NOW)).toEqual({ ...earned, flagUntil: 0n, defaultsTotal: 0 });
    expect(standingAfterPrune({ ...flagged, onTimeCycles: 1 }, NOW).onTimeCycles).toBe(1);
    expect(pruneEffect({ ...flagged, openLimits: 1n }, NOW)).toBe('skip');
    expect(standingAfterPrune({ ...flagged, openLimits: 1n }, NOW)).toEqual({ ...flagged, openLimits: 1n });
  });

  it('relays the encoded keys, 1 to 64 of them', async () => {
    const calls: { entrypoint: string; parameter: Uint8Array }[] = [];
    const relay: RelayPort = {
      async relay(entrypoint, parameter) {
        calls.push({ entrypoint, parameter });
        return { txHash: 'cd'.repeat(32), blockHash: 'ef'.repeat(32) };
      },
    };
    const key: StandingKey = { kind: 'account', account: BUYER_OWNER };
    expect((await relayPruneExpired(relay, [key])).txHash).toBe('cd'.repeat(32));
    expect(calls[0]?.entrypoint).toBe('pruneExpired');
    expect(decodePruneExpiredParams(calls[0]!.parameter)).toEqual([key]);
    await expect(relayPruneExpired(relay, [])).rejects.toBeInstanceOf(RangeError);
    await expect(relayPruneExpired(relay, Array.from({ length: MAX_RELAYED_PRUNE_KEYS + 1 }, () => key))).rejects.toBeInstanceOf(RangeError);
    expect(calls).toHaveLength(1);
  });
});
