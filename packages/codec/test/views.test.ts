import { describe, expect, it } from 'vitest';
import {
  BUREAU_ERRORS,
  BUREAU_EVENT_TAGS,
  type BureauEvent,
  bureauErrorCode,
  bureauErrorName,
  countsAgainstSeller,
  cycleEnd,
  decodeBureauEvent,
  decodeCapOfResult,
  decodeLineOfResult,
  decodeSellerOfResult,
  decodeSpendDecision,
  decodeStandingOfResult,
  decodeTabOfResult,
  encodeBureauEvent,
  encodeCapOfParams,
  encodeCheckSpendParams,
  encodeExternalKeyId,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeSellerOfParams,
  encodeSellerOfResult,
  encodeSpendDecision,
  encodeStanding,
  encodeStandingOfParams,
  encodeTabOfParams,
  encodeTabOfResult,
  fromHex,
  isFlagged,
  type LineView,
  noGo,
  SPEND_NOGO_REASONS,
  type SellerView,
  type Standing,
  tabLimitBounds,
  type TabView,
  toHex,
} from '../src/index.js';
import {
  BUYER_OWNER,
  BUYER_SESSION_KEY,
  layoutMismatch,
  le,
  SELLER_SESSION_KEY,
  SELLER_SESSION_PUB,
  SELLER_WALLET,
  testBytes32,
} from './helpers.js';

describe('check_spend(tab_id, amount_after) -> SpendDecision', () => {
  it('parameter is tab_id u64 ‖ amount_after u64', () => {
    expect(toHex(encodeCheckSpendParams({ tabId: 3n, amountAfter: 1_000_000n }))).toBe(
      toHex(Uint8Array.from([...le(3n, 8), ...le(1_000_000n, 8)])),
    );
  });

  it('(0) Go | (1) NoGo(reason: u8) with the 11 spec reasons', () => {
    expect(decodeSpendDecision(Uint8Array.of(0))).toEqual({ go: true });
    const names = Object.values(SPEND_NOGO_REASONS);
    expect(names).toEqual([
      'TabNotActive',
      'LineNotActive',
      'LineExpired',
      'OwnerDefaulted',
      'AgentRevoked',
      'OwnerChanged',
      'KeyRevokedOrDisplaced',
      'SellerNotActive',
      'OverLimit',
      'PastDue',
      'RegistryChanged',
    ]);
    names.forEach((reason, i) => {
      expect(decodeSpendDecision(Uint8Array.of(1, i + 1))).toEqual({ go: false, code: i + 1, reason });
      expect(encodeSpendDecision(noGo(reason))).toEqual(Uint8Array.of(1, i + 1));
    });
  });

  it('rejects unknown tags, unknown reasons and trailing bytes', () => {
    expect(() => decodeSpendDecision(Uint8Array.of(2))).toThrow(/tag/);
    expect(() => decodeSpendDecision(Uint8Array.of(1, 0))).toThrow(/reason/);
    expect(() => decodeSpendDecision(Uint8Array.of(1, 12))).toThrow(/reason/);
    expect(() => decodeSpendDecision(Uint8Array.of(0, 0))).toThrow(/trailing/);
  });
});

describe('id parameters', () => {
  it('lineOf, tabOf and sellerOf take a plain u64', () => {
    expect(toHex(encodeLineOfParams(1n))).toBe('0100000000000000');
    expect(toHex(encodeTabOfParams(2n))).toBe('0200000000000000');
    expect(toHex(encodeSellerOfParams(202n))).toBe('ca00000000000000');
  });

  it('standingOf takes a StandingKey; capOf a StandingKey and a u8 tier', () => {
    const key = { kind: 'account', account: BUYER_OWNER } as const;
    expect(encodeStandingOfParams(key)).toEqual(Uint8Array.of(0, ...BUYER_OWNER));
    expect(encodeCapOfParams({ key, tier: 2 })).toEqual(Uint8Array.of(0, ...BUYER_OWNER, 2));
    expect(decodeCapOfResult(le(500_000_000n, 8))).toBe(500_000_000n);
  });
});

describe('Standing', () => {
  const s: Standing = {
    k: 3,
    openLimits: 1_000_000n,
    openDefaults: 1,
    flagUntil: 1_795_100_000_000n,
    defaultsTotal: 2,
    onTimeCycles: 9,
  };

  it('is k u8 ‖ open_limits ‖ open_defaults u16 ‖ flag_until ‖ defaults_total u32 ‖ on_time_cycles u32', () => {
    const bytes = encodeStanding(s);
    expect(bytes).toEqual(
      Uint8Array.from([...le(3, 1), ...le(1_000_000n, 8), ...le(1, 2), ...le(s.flagUntil, 8), ...le(2, 4), ...le(9, 4)]),
    );
    expect(bytes.length).toBe(27);
    expect(decodeStandingOfResult(bytes)).toEqual(s);
  });

  it('is flagged while open_defaults > 0 && now < flag_until', () => {
    expect(isFlagged(s, s.flagUntil - 1n)).toBe(true);
    expect(isFlagged(s, s.flagUntil)).toBe(false);
    expect(isFlagged({ ...s, openDefaults: 0 }, 0n)).toBe(false);
  });
});

describe('view records (not in the spec; follow the contract draft records)', () => {
  const line: LineView = {
    buyerToken: 101n,
    owner: BUYER_OWNER,
    buyerWallet: null,
    sessionKey: BUYER_SESSION_KEY,
    tier: 0,
    standingKey: { kind: 'account', account: BUYER_OWNER },
    lineLimit: 500_000_000n,
    perSellerMax: 100_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: 1_798_761_600_000n,
    openTotal: 50_000_000n,
    ci: false,
    status: 'Active',
    steppedBy: [testBytes32('seller owner')],
    openTabs: [3n, 4n],
    termsHash: testBytes32('terms'),
    openedAt: 1_795_000_000_000n,
  };
  const tab: TabView = {
    lineId: 7n,
    sellerToken: 202n,
    sellerOwner: testBytes32('seller owner'),
    sellerWallet: SELLER_WALLET,
    sellerKey: SELLER_SESSION_PUB,
    limit: 50_000_000n,
    cycleMs: 3_600_000n,
    graceMs: 600_000n,
    settleWindowMs: 600_000n,
    maxLanes: 2,
    openedAt: 1_795_000_000_000n,
    lanes: [
      { seq: 3n, chargedCumulative: 900n },
      { seq: 0n, chargedCumulative: 0n },
    ],
    settledTotal: 900n,
    lastSettledCycle: 0,
    lastSettledAt: 1_795_003_700_000n,
    lastAcked: true,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Defaulted',
    closeRequestedAt: 1_795_003_800_000n,
    curedAt: 1_795_003_900_000n,
    agreementHash: testBytes32('agreement'),
  };
  const seller: SellerView = {
    owner: testBytes32('seller owner'),
    wallet: SELLER_WALLET,
    idp: 0,
    createdAt: 1_790_000_000_000n,
    sessionKey: SELLER_SESSION_KEY,
    policy: {
      maxTabLimit: 100_000_000n,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 20,
      priceScheduleHash: testBytes32('prices'),
      admitBadgeInvalid: true,
    },
    registeredAt: 1_794_000_000_000n,
    day: 20_774n,
    tabsToday: 3,
  };

  it('Line layout', () => {
    expect(
      layoutMismatch(encodeLineOfResult(line), [
        ['Some', Uint8Array.of(1)],
        ['buyer_token u64', le(101n, 8)],
        ['owner', BUYER_OWNER],
        ['buyer_wallet None', Uint8Array.of(0)],
        ['session_key', encodeExternalKeyId(BUYER_SESSION_KEY)],
        ['tier', Uint8Array.of(0)],
        ['standing_key', Uint8Array.of(0, ...BUYER_OWNER)],
        ['line_limit', le(line.lineLimit, 8)],
        ['per_seller_max', le(line.perSellerMax, 8)],
        ['max_cycle_ms', le(line.maxCycleMs, 8)],
        ['valid_until', le(line.validUntil, 8)],
        ['open_total', le(line.openTotal, 8)],
        ['ci', Uint8Array.of(0)],
        ['status', Uint8Array.of(0)],
        ['stepped_by', Uint8Array.from([...le(1, 2), ...testBytes32('seller owner')])],
        ['open_tabs', Uint8Array.from([...le(2, 2), ...le(3n, 8), ...le(4n, 8)])],
        ['terms_hash', testBytes32('terms')],
        ['opened_at', le(line.openedAt, 8)],
      ]),
    ).toBeNull();
  });

  it('Tab layout', () => {
    expect(
      layoutMismatch(encodeTabOfResult(tab), [
        ['Some', Uint8Array.of(1)],
        ['line_id', le(7n, 8)],
        ['seller_token u64', le(202n, 8)],
        ['seller_owner', tab.sellerOwner],
        ['seller_wallet', SELLER_WALLET],
        ['seller_key', SELLER_SESSION_PUB],
        ['limit', le(tab.limit, 8)],
        ['cycle_ms', le(tab.cycleMs, 8)],
        ['grace_ms', le(tab.graceMs, 8)],
        ['settle_window_ms', le(tab.settleWindowMs, 8)],
        ['max_lanes', le(2, 2)],
        ['opened_at', le(tab.openedAt, 8)],
        ['lanes', Uint8Array.from([...le(2, 2), ...le(3n, 8), ...le(900n, 8), ...le(0n, 8), ...le(0n, 8)])],
        ['settled_total', le(900n, 8)],
        ['last_settled_cycle', Uint8Array.from([1, ...le(0, 4)])],
        ['last_settled_at', Uint8Array.from([1, ...le(tab.lastSettledAt!, 8)])],
        ['last_acked', Uint8Array.of(1)],
        ['last_on_time', Uint8Array.of(0)],
        ['reported_total', le(0n, 8)],
        ['status', Uint8Array.of(1)],
        ['close_requested_at', Uint8Array.from([1, ...le(tab.closeRequestedAt!, 8)])],
        ['cured_at', Uint8Array.from([1, ...le(tab.curedAt!, 8)])],
        ['agreement_hash', tab.agreementHash],
      ]),
    ).toBeNull();
    // Without a close request or a cure each option is the single byte 0.
    const full = encodeTabOfResult(tab).length;
    const open = encodeTabOfResult({ ...tab, closeRequestedAt: null });
    expect(open.length).toBe(full - 8);
    expect(open[open.length - 32 - 9 - 1]).toBe(0);
    const uncured = encodeTabOfResult({ ...tab, curedAt: null });
    expect(uncured.length).toBe(full - 8);
    expect(uncured[uncured.length - 33]).toBe(0);
  });

  it('Seller layout', () => {
    const bytes = encodeSellerOfResult(seller);
    expect(bytes.length).toBe(1 + 32 + 32 + 4 + 8 + 68 + 63 + 8 + 8 + 4);
    expect(bytes.subarray(1 + 32 + 32 + 4 + 8 + 68 + 63, 1 + 32 + 32 + 4 + 8 + 68 + 63 + 8)).toEqual(
      le(seller.registeredAt, 8),
    );
  });

  it('lineOf/tabOf/sellerOf results are Option<record> and round-trip', () => {
    expect(decodeLineOfResult(encodeLineOfResult(line))).toEqual(line);
    expect(decodeTabOfResult(encodeTabOfResult(tab))).toEqual(tab);
    expect(decodeSellerOfResult(encodeSellerOfResult(seller))).toEqual(seller);
    expect(decodeLineOfResult(Uint8Array.of(0))).toBeNull();
    expect(decodeTabOfResult(Uint8Array.of(0))).toBeNull();
    expect(decodeSellerOfResult(Uint8Array.of(0))).toBeNull();
  });

  it('rejects unknown status bytes', () => {
    const bytes = encodeTabOfResult(tab);
    // status ‖ close_requested_at (01 ‖ u64) ‖ cured_at (01 ‖ u64) ‖ agreement_hash (32)
    const statusAt = bytes.length - 32 - 9 - 9 - 1;
    expect(bytes[statusAt]).toBe(1);
    bytes[statusAt] = 3;
    expect(() => decodeTabOfResult(bytes)).toThrow(/TabStatus/);
  });

  it('cycle end = opened_at + (cycle + 1) * cycle_ms', () => {
    expect(cycleEnd(1_000n, 0, 3_600_000n)).toBe(3_601_000n);
    expect(cycleEnd(1_000n, 2, 10n)).toBe(1_030n);
  });
});

describe('tabLimitBounds: the bound of openTab and raiseLimit (contract.rs, seller_exposure)', () => {
  const CCD = 1_000_000n;
  const owner = (label: string) => testBytes32(`owner ${label}`);
  const open = (sellerToken: bigint, ownerLabel: string, limit: bigint) => ({ sellerToken, sellerOwner: owner(ownerLabel), limit });
  const line = (over: { lineLimit?: bigint; openTotal?: bigint; perSellerMax?: bigint } = {}) => ({
    lineLimit: 100n * CCD,
    openTotal: 0n,
    perSellerMax: 25n * CCD,
    ...over,
  });

  it('counts tabs of the same seller owner against the room (Meter 20 CCD open, per_seller_max 25: Notary gets 5)', () => {
    // Testnet line 3: Meter (1494) and Notary (1495) share an owner; Meter's tab 33 holds 20 CCD.
    const b = tabLimitBounds({ line: line({ openTotal: 20n * CCD }), policyMax: 100n * CCD, sellerOwner: owner('a'), sellerToken: 1495n, otherTabs: [open(1494n, 'a', 20n * CCD)] });
    expect(b).toEqual({ policyMax: 100n * CCD, perSellerMax: 25n * CCD, lineHeadroom: 80n * CCD, exposure: 20n * CCD, perSellerRoom: 5n * CCD, ceiling: 5n * CCD });
  });

  it('counts tabs of the same seller token, whoever owns it now, and no one else’s', () => {
    const others = [open(1495n, 'previous owner', 10n * CCD), open(1600n, 'b', 15n * CCD), open(1601n, 'c', 25n * CCD)];
    const b = tabLimitBounds({ line: line({ openTotal: 50n * CCD }), policyMax: 100n * CCD, sellerOwner: owner('a'), sellerToken: 1495n, otherTabs: others });
    expect(b).toMatchObject({ exposure: 10n * CCD, perSellerRoom: 15n * CCD, lineHeadroom: 50n * CCD, ceiling: 15n * CCD });
    expect(countsAgainstSeller(others[0]!, owner('a'), 1495n)).toBe(true);
    expect(countsAgainstSeller(others[1]!, owner('a'), 1495n)).toBe(false);
    expect(countsAgainstSeller(open(9n, 'a', 1n), owner('a'), 1495n)).toBe(true);
  });

  it('is bounded by the line headroom, the policy maximum and per_seller_max', () => {
    const base = { policyMax: 100n * CCD, sellerOwner: owner('a'), sellerToken: 1n, otherTabs: [] };
    expect(tabLimitBounds({ ...base, line: line({ lineLimit: 100n * CCD, openTotal: 97n * CCD }) }).ceiling).toBe(3n * CCD);
    expect(tabLimitBounds({ ...base, line: line(), policyMax: 7n * CCD }).ceiling).toBe(7n * CCD);
    expect(tabLimitBounds({ ...base, line: line() }).ceiling).toBe(25n * CCD);
  });

  it('saturates at zero like the contract', () => {
    const full = tabLimitBounds({ line: line({ lineLimit: 10n * CCD, openTotal: 30n * CCD }), policyMax: CCD, sellerOwner: owner('a'), sellerToken: 1n, otherTabs: [open(2n, 'a', 30n * CCD)] });
    expect(full).toMatchObject({ lineHeadroom: 0n, perSellerRoom: 0n, ceiling: 0n });
  });

  it('leaves the raised tab out of the headroom (raiseLimit)', () => {
    // 60 CCD open in all, 20 of them the tab being raised: the others hold 40 of the 100.
    const b = tabLimitBounds({ line: line({ openTotal: 60n * CCD, perSellerMax: 50n * CCD }), policyMax: 100n * CCD, sellerOwner: owner('a'), sellerToken: 1n, otherTabs: [open(2n, 'a', 10n * CCD)], currentLimit: 20n * CCD });
    expect(b).toMatchObject({ lineHeadroom: 60n * CCD, exposure: 10n * CCD, perSellerRoom: 40n * CCD, ceiling: 40n * CCD });
  });
});

describe('events (spec §3.9)', () => {
  const events: BureauEvent[] = [
    { type: 'SellerRegistered', tokenId: 202n, policyHash: testBytes32('policy') },
    { type: 'LineOpened', lineId: 7n, commitment: testBytes32('commitment') },
    { type: 'TabOpened', tabId: 3n, lineId: 7n, sellerToken: 202n },
    { type: 'TabSettled', tabId: 3n, cycle: 4, onTime: true, acked: false },
    { type: 'CapStepped', lineId: 7n, k: 2 },
    { type: 'DefaultReported', tabId: 3n, evidenceHash: testBytes32('evidence') },
    { type: 'DefaultCured', tabId: 3n },
    { type: 'TabClosed', tabId: 3n },
    { type: 'LineClosed', lineId: 7n },
    { type: 'FlagCleared', evidenceHash: testBytes32('review') },
    { type: 'ParamsChanged', what: 1 },
  ];

  it('tags 1..11 in spec order, avoiding CIS-2, CIS-8004 and CIS-8 tags', () => {
    expect(Object.values(BUREAU_EVENT_TAGS)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it.each(events.map((e) => [e.type, e] as const))('%s round-trips', (_type, e) => {
    const bytes = encodeBureauEvent(e);
    expect(bytes[0]).toBe(BUREAU_EVENT_TAGS[e.type]);
    expect(decodeBureauEvent(bytes)).toEqual(e);
  });

  it('has the spec field layouts', () => {
    expect(encodeBureauEvent({ type: 'TabOpened', tabId: 3n, lineId: 7n, sellerToken: 202n })).toEqual(
      Uint8Array.from([3, ...le(3n, 8), ...le(7n, 8), ...le(202n, 8)]),
    );
    expect(encodeBureauEvent({ type: 'TabSettled', tabId: 3n, cycle: 4, onTime: true, acked: true })).toEqual(
      Uint8Array.from([4, ...le(3n, 8), ...le(4, 4), 1, 1]),
    );
  });

  it('rejects unknown tags (including CIS-8004 and CIS-8 events) and trailing bytes', () => {
    for (const tag of [0, 12, 231, 240, 255]) expect(() => decodeBureauEvent(Uint8Array.of(tag))).toThrow(/tag/);
    expect(() => decodeBureauEvent(fromHex('0703000000000000000000'))).toThrow(/trailing/);
  });
});

describe('errors (spec §3.10)', () => {
  it('maps -7300..-7335', () => {
    expect(Object.keys(BUREAU_ERRORS).length).toBe(36);
    expect(bureauErrorName(-7300)).toBe('ParseParams');
    expect(bureauErrorName(-7310)).toBe('KeyNotBound');
    expect(bureauErrorName(-7335)).toBe('WalletChanged');
    expect(bureauErrorName(-7200)).toBeNull();
    expect(bureauErrorCode('Flagged')).toBe(-7316);
    expect(bureauErrorCode('Overflow')).toBe(-7334);
  });
});
