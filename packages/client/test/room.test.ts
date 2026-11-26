/**
 * The room for a new tab against the contract's openTab rules (contracts/tab_bureau/src/contract.rs
 * `open_tab` and `seller_exposure`): the limit is at most min(max_tab_limit, per_seller_max, line
 * headroom), and the line's open tabs with the same seller owner or the same seller token plus the
 * new limit stay within per_seller_max. The numbers of the first case are testnet line 3 on
 * 26 Nov 2026: Meter (1494) and Notary (1495) share an owner, and Meter's tab 33 holds 20 CCD.
 */
import { ed25519KeyId, type SellerView, type Standing } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { ClientError, type OpenTabAsk, type OpenTabFacts, openTabRefused, type OpenTabReads, planOpenTab, readOpenTabFacts } from '../src/index.js';
import { lineView, PRICE, SELLER_PUB, T0, tabView } from './helpers.js';

const CCD = 1_000_000n;
const SHARED_OWNER = new Uint8Array(32).fill(7);
const OTHER_OWNER = new Uint8Array(32).fill(8);
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
const TODAY = BigInt(T0) / 86_400_000n;

function seller(over: Partial<SellerView> = {}, policy: Partial<SellerView['policy']> = {}): SellerView {
  return {
    owner: SHARED_OWNER,
    wallet: new Uint8Array(32).fill(9),
    idp: 0,
    createdAt: 0n,
    sessionKey: ed25519KeyId(SELLER_PUB),
    policy: {
      maxTabLimit: 100n * CCD,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 10,
      priceScheduleHash: new Uint8Array(32),
      admitBadgeInvalid: false,
      ...policy,
    },
    registeredAt: 0n,
    day: TODAY,
    tabsToday: 0,
    ...over,
  };
}

/** Line 3: 100 CCD, 25 a seller; Meter's tab 33 (token 1494, the shared owner) holds 20 CCD. */
function facts(over: Partial<OpenTabFacts> = {}): OpenTabFacts {
  return {
    lineId: 3n,
    line: lineView({ lineLimit: 100n * CCD, perSellerMax: 25n * CCD, openTotal: 20n * CCD, openTabs: [33n] }),
    sellerToken: 1495n,
    seller: seller(),
    lineStanding: ZERO,
    openTabs: [{ tabId: 33n, view: tabView({ sellerToken: 1494n, sellerOwner: SHARED_OWNER, limit: 20n * CCD }) }],
    nowMs: BigInt(T0),
    ...over,
  };
}

const ask = (over: Partial<OpenTabAsk> = {}): OpenTabAsk => ({ limit: 20n * CCD, minLimit: PRICE, cycleMs: 3_600_000n, maxLanes: 4, ...over });

describe('planOpenTab: the room for a new tab', () => {
  it('opens a seller at the room its owner’s other seller left (Meter 20 CCD open, per_seller_max 25: Notary gets 5)', () => {
    const p = planOpenTab(facts(), ask());
    expect(p).toMatchObject({ ok: true, limit: 5n * CCD });
    expect(p.bounds).toEqual({ policyMax: 100n * CCD, perSellerMax: 25n * CCD, lineHeadroom: 80n * CCD, exposure: 20n * CCD, perSellerRoom: 5n * CCD, ceiling: 5n * CCD });
    expect(p.counted).toEqual([{ tabId: 33n, sellerToken: 1494n, limit: 20n * CCD, sameOwner: true, sameToken: false }]);
  });

  it('counts the same seller token whoever owns it now, and no other seller', () => {
    const p = planOpenTab(
      facts({
        line: lineView({ lineLimit: 100n * CCD, perSellerMax: 25n * CCD, openTotal: 45n * CCD, openTabs: [40n, 41n] }),
        openTabs: [
          { tabId: 40n, view: tabView({ sellerToken: 1495n, sellerOwner: OTHER_OWNER, limit: 15n * CCD }) },
          { tabId: 41n, view: tabView({ sellerToken: 1600n, sellerOwner: OTHER_OWNER, limit: 30n * CCD }) },
        ],
      }),
      ask(),
    );
    expect(p).toMatchObject({ ok: true, limit: 10n * CCD, counted: [{ tabId: 40n, sameOwner: false, sameToken: true }] });
  });

  it('is bounded by the line headroom and the policy maximum, and keeps a smaller request', () => {
    const empty = { openTabs: [] };
    expect(planOpenTab(facts({ ...empty, line: lineView({ lineLimit: 100n * CCD, perSellerMax: 25n * CCD, openTotal: 97n * CCD, openTabs: [] }) }), ask())).toMatchObject({
      ok: true,
      limit: 3n * CCD,
      bounds: { lineHeadroom: 3n * CCD, ceiling: 3n * CCD },
    });
    expect(planOpenTab(facts({ ...empty, seller: seller({}, { maxTabLimit: 4n * CCD }) }), ask())).toMatchObject({ ok: true, limit: 4n * CCD, bounds: { policyMax: 4n * CCD } });
    expect(planOpenTab(facts(), ask({ limit: 2n * CCD }))).toMatchObject({ ok: true, limit: 2n * CCD });
  });

  it('refuses no_room under the minimum, naming the room, each bound and the tabs counted against the seller', () => {
    const p = planOpenTab(facts(), ask({ minLimit: 6n * CCD }));
    expect(p).toMatchObject({ ok: false, code: 'no_room' });
    if (p.ok) return;
    expect(p.message).toBe(
      'line 3 has room for at most 5000000 microCCD with seller 1495, under the minimum 6000000: policy max_tab_limit 100000000, per_seller_max 25000000, ' +
        'line headroom 80000000 (line_limit 100000000 less open_total 20000000), ' +
        'per-seller room 5000000 (per_seller_max less 20000000 on the open tabs counted against the seller: tab 33 (seller 1494, same owner) 20000000)',
    );
    const e = openTabRefused(facts(), 6n * CCD, p);
    expect(e).toBeInstanceOf(ClientError);
    expect(e.code).toBe('no_room');
    expect(e.details).toEqual({
      lineId: '3',
      sellerToken: '1495',
      room: '5000000',
      minLimit: '6000000',
      policyMax: '100000000',
      perSellerMax: '25000000',
      lineHeadroom: '80000000',
      exposure: '20000000',
      perSellerRoom: '5000000',
      counted: [{ tabId: '33', sellerToken: '1494', limit: '20000000', sameOwner: true, sameToken: false }],
    });
  });

  it('refuses a room of zero even with no minimum (the contract refuses a zero limit)', () => {
    const full = facts({ openTabs: [{ tabId: 33n, view: tabView({ sellerToken: 1494n, sellerOwner: SHARED_OWNER, limit: 25n * CCD }) }] });
    expect(planOpenTab(full, ask({ minLimit: 0n }))).toMatchObject({ ok: false, code: 'no_room', bounds: { ceiling: 0n } });
    expect(() => planOpenTab(facts(), ask({ limit: 0n }))).toThrow(RangeError);
  });

  it('refuses what openTab rejects before the limit, in the contract’s order', () => {
    const fullLine = lineView({ lineLimit: 100n * CCD, perSellerMax: 25n * CCD, openTotal: 20n * CCD, openTabs: Array.from({ length: 32 }, (_, i) => BigInt(100 + i)) });
    expect(planOpenTab(facts({ line: fullLine }), ask())).toMatchObject({ ok: false, code: 'line_full' });
    expect(planOpenTab(facts(), ask({ cycleMs: 30_000n }))).toMatchObject({ ok: false, code: 'cycle_out_of_range' });
    expect(planOpenTab(facts({ seller: seller({}, { maxCycleMs: 600_000n }) }), ask())).toMatchObject({ ok: false, code: 'cycle_out_of_range' });
    expect(planOpenTab(facts({ seller: seller({ tabsToday: 10 }) }), ask())).toMatchObject({ ok: false, code: 'daily_budget_exhausted' });
    // Yesterday's count does not hold today's tabs back.
    expect(planOpenTab(facts({ seller: seller({ day: TODAY - 1n, tabsToday: 10 }) }), ask())).toMatchObject({ ok: true });
    // A cycle the seller refuses is reported before the room.
    const p = planOpenTab(facts({ seller: seller({}, { maxCycleMs: 600_000n }) }), ask({ minLimit: 6n * CCD }));
    expect(p).toMatchObject({ ok: false, code: 'cycle_out_of_range' });
    if (!p.ok) expect(p.message).toMatch(/^seller 1495 on line 3: cycleMs must be 60000\.\.600000$/);
  });
});

describe('readOpenTabFacts', () => {
  const reads = (over: Partial<OpenTabReads> = {}): OpenTabReads => ({
    lineOf: async () => lineView({ openTabs: [33n, 34n] }),
    tabOf: async (id) => (id === 33n ? tabView({ sellerToken: 1494n }) : null),
    sellerOf: async () => seller(),
    standingOf: async () => ZERO,
    ...over,
  });

  it('reads the line, the seller, the line’s standing and the open tabs that exist', async () => {
    const f = await readOpenTabFacts(reads(), 3n, 1495n, 5n);
    expect(f.openTabs.map((t) => t.tabId)).toEqual([33n]);
    expect(f).toMatchObject({ lineId: 3n, sellerToken: 1495n, nowMs: 5n, lineStanding: ZERO });
  });

  it('names a missing line or seller, and a read that failed', async () => {
    const code = (c: string) => (e: unknown) => e instanceof ClientError && e.code === c;
    await expect(readOpenTabFacts(reads({ lineOf: async () => null }), 3n, 1495n, 0n)).rejects.toSatisfy(code('line_not_found'));
    await expect(readOpenTabFacts(reads({ sellerOf: async () => null }), 3n, 1495n, 0n)).rejects.toSatisfy(code('seller_not_registered'));
    await expect(readOpenTabFacts(reads({ tabOf: async () => Promise.reject(new Error('node down')) }), 3n, 1495n, 0n)).rejects.toSatisfy(
      (e: unknown) => code('chain_unavailable')(e) && (e as Error).message === 'tabOf(33) could not be read',
    );
  });
});
