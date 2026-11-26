/**
 * The drill preflight against fakes of the 26 Nov 2026 testnet state (TEST ONLY accounts and keys,
 * derived from public labels): Lapse-1's line 4 with cured tab 31 still open at 10 CCD with Meter,
 * Lapse-3's line 5 under the same owner, O3 not flagged, and Lapse-1's status page as deployed.
 */
import type { AgentView, ExternalKeyId, LineView, Registration, SellerView, Standing, StandingKey, TabView } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { ccd, drillChecks, type DrillPreflightOptions, type DrillReads, findLine, gatherDrillFacts, type PreflightCheck, sharesStanding } from '../src/index.js';
import { flaggedStanding, h, standing, tabView } from './fixtures.js';

const NOW = Date.UTC(2026, 10, 27, 10);
const METER = 1494n;
const LAPSE1 = 1497n;
const LAPSE3 = 1513n;
const O3 = h('O3');
const O3P = h('O3p');
const METER_OWNER = h('meter owner');
const CURE = '82aeefd07ccf20dab3d095748f6a288c0c7019dfa85dfa1eec6d4ed6a52bb33b';

const sessionKey = (label: string): ExternalKeyId => ({ namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: h(label) });

function line(o: Partial<LineView> & { owner?: Uint8Array } = {}): LineView {
  const owner = o.owner ?? O3;
  return {
    buyerToken: LAPSE1,
    owner,
    buyerWallet: h('W_lapse1'),
    sessionKey: sessionKey('lapse1'),
    tier: 0,
    standingKey: { kind: 'account', account: owner },
    lineLimit: 100_000_000n,
    perSellerMax: 25_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(Date.UTC(2026, 11, 25)),
    openTotal: 0n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: h('terms'),
    openedAt: BigInt(Date.UTC(2026, 10, 25)),
    ...o,
  };
}

const agent = (tokenId: bigint, owner: Uint8Array): AgentView => ({
  tokenId,
  ownerAccount: owner,
  agentUri: `https://lapse.opentab.example/cards/${tokenId}.json`,
  metadataHash: h(`card ${tokenId}`),
  externalReference: null,
  agentWallet: h(`wallet ${tokenId}`),
  status: 'Active',
  registeredAt: 0n,
  revokedAt: null,
  revocationReason: null,
  onChainMetadata: [],
});

const meterSeller: SellerView = {
  owner: METER_OWNER,
  wallet: h('meter wallet'),
  idp: 0,
  createdAt: 0n,
  sessionKey: sessionKey('meter'),
  policy: {
    maxTabLimit: 500_000_000n,
    minBuyerTier: 0,
    minBuyerK: 0,
    minCycleMs: 60_000n,
    maxCycleMs: 86_400_000n,
    maxNewTabsPerDay: 20,
    priceScheduleHash: h('prices'),
    admitBadgeInvalid: false,
  },
  registeredAt: 0n,
  day: 20_782n,
  tabsToday: 3,
};

/** Tab 31 on 26 Nov: cured, Active, still open on line 4 at 10 CCD with Meter. */
const tab31: TabView = tabView({
  lineId: 4n,
  sellerToken: METER,
  sellerOwner: METER_OWNER,
  limit: 10_000_000n,
  graceMs: 12_000n,
  settleWindowMs: 600_000n,
  settledTotal: 6_000_000n,
  reportedTotal: 5_000_000n,
  curedAt: BigInt(Date.UTC(2026, 10, 25, 13, 48, 8)),
});

const keyHex = (k: StandingKey): string => (k.kind === 'account' ? `a${Buffer.from(k.account).toString('hex')}` : `s${Buffer.from(k.subjectKey).toString('hex')}`);

class FakeReads implements DrillReads {
  readonly lines: LineView[] = [
    line({ buyerToken: 1307n, owner: h('ci owner') }),
    line({ buyerToken: 1318n, owner: h('ci owner') }),
    line({ buyerToken: 1319n, owner: h('ci owner 2'), status: 'Closed' }),
    line({ buyerToken: 1492n, owner: h('O2') }),
    line({ openTabs: [31n], openTotal: 10_000_000n }),
    line({ buyerToken: LAPSE3, buyerWallet: h('W_lapse3'), sessionKey: sessionKey('lapse3') }),
  ];
  readonly tabs = new Map<bigint, TabView>([[31n, tab31]]);
  readonly standings = new Map<string, Standing>();
  readonly agents = new Map<bigint, AgentView>([
    [LAPSE1, agent(LAPSE1, O3)],
    [LAPSE3, agent(LAPSE3, O3)],
    [METER, agent(METER, METER_OWNER)],
  ]);
  status: unknown = {
    staged: true,
    agent: 'Lapse-1',
    tabId: '31',
    calls: 6,
    switchAfterCalls: null,
    switchTripped: true,
    cureTx: CURE,
    settlesInRun: false,
  };
  price: bigint | Error = 5_000n;
  lineReads = 0;

  async lineOf(id: bigint) {
    this.lineReads += 1;
    return this.lines[Number(id)] ?? null;
  }
  async tabOf(id: bigint) {
    return this.tabs.get(id) ?? null;
  }
  async sellerOf(token: bigint) {
    return token === METER ? meterSeller : null;
  }
  async standingOf(key: StandingKey) {
    return this.standings.get(keyHex(key)) ?? standing({ k: 0, openLimits: 100_000_000n, defaultsTotal: 1 });
  }
  async agentOf(token: bigint) {
    return this.agents.get(token) ?? null;
  }
  /** CIS-8: each session key is bound, Active, to this owner (default O3). */
  readonly keyOwners = new Map<string, Uint8Array>();
  async ownerOfKey(key: ExternalKeyId): Promise<Registration | null> {
    const owner = this.keyOwners.get(Buffer.from(key.publicKey).toString('hex')) ?? O3;
    return { owner, externalKey: key, proofScheme: 'ed25519', metadata: [], status: 'Active', lastUpdated: 0n };
  }
  async registryModulesOk() {
    return true;
  }
  async lapse1Status() {
    return this.status;
  }
  async meterPricePerCall() {
    if (this.price instanceof Error) throw this.price;
    return this.price;
  }
  async credentialExpiries() {
    return [BigInt(Date.UTC(2027, 5, 1))];
  }
  async verifyBadge() {
    return { valid: true, issues: [] };
  }
  flagO3(atMs: number) {
    this.standings.set(keyHex({ kind: 'account', account: O3 }), flaggedStanding(atMs));
  }
}

const options = (o: Partial<DrillPreflightOptions> = {}): DrillPreflightOptions => ({
  phase: 'start',
  nowMs: NOW,
  meterToken: METER,
  lapse1Token: LAPSE1,
  lapse1LineId: 4n,
  lapse3Token: LAPSE3,
  lapse3LineId: null,
  nextDrillId: '2026-11-27',
  lapse1TabLimit: 10_000_000n,
  lapse3TabLimit: 1_000_000n,
  cycleMs: 120_000n,
  maxLanes: 4,
  ...o,
});

async function check(reads: FakeReads, o: Partial<DrillPreflightOptions> = {}): Promise<Record<string, PreflightCheck>> {
  const opts = options(o);
  const checks = drillChecks(opts.phase, await gatherDrillFacts(reads, opts));
  return Object.fromEntries(checks.map((c) => [c.id, c]));
}
const failing = (c: Record<string, PreflightCheck>): string[] => Object.values(c).filter((x) => !x.ok).map((x) => x.id);

describe('drill preflight: start', () => {
  it('passes on the 26 Nov state once line 5 exists and a DRILL_ID is named', async () => {
    const c = await check(new FakeReads());
    expect(failing(c)).toEqual([]);
    expect(Object.keys(c)).toEqual([
      'lapse1-line',
      'lapse3-line',
      'owner-not-flagged',
      'lapse1-line-admitted',
      'lapse1-room',
      'lapse1-state-opens-fresh-tab',
      'lapse3-line-admitted',
      'lapse3-room',
      'lapse1-owner-credentials',
      'lapse1-badge',
    ]);
    expect(c['lapse3-line']?.detail).toMatch(/^line 5: Active, buyer 1513, .*shares its standing key with line 4$/);
    // Tab 31 still counts 10 CCD against Meter: 15 CCD of room, so the 10 CCD tab opens whole.
    expect(c['lapse1-room']?.detail).toBe('Lapse-1 can open its drill tab with Meter: opens at 10 CCD (room 15 CCD; tabs counted against Meter: tab 31 10 CCD)');
    expect(c['lapse1-state-opens-fresh-tab']?.detail).toMatch(/holds tab 31 \(drill without id, 6 calls, switch tripped, cured\): DRILL_ID=2026-11-27 retires it/);
    // The probe proposes at most 1 CCD: a tab that opened anyway would hold 1 CCD of line 5's 25.
    expect(c['lapse3-room']?.detail).toMatch(/^the probe reaches Meter's handshake: opens at 1 CCD \(room 25 CCD;/);
  });

  it("fails while Lapse-1's state would re-attach to tab 31 (no DRILL_ID named)", async () => {
    const c = await check(new FakeReads(), { nextDrillId: null });
    expect(failing(c)).toEqual(['lapse1-state-opens-fresh-tab']);
    expect(c['lapse1-state-opens-fresh-tab']?.detail).toMatch(/would re-attach to it; name a new DRILL_ID/);
  });

  it('passes when the DRILL_ID is new to a status page that has one, and fails when it is the same', async () => {
    const reads = new FakeReads();
    reads.status = { ...(reads.status as object), drillId: 'a' };
    expect(failing(await check(reads, { nextDrillId: 'b' }))).toEqual([]);
    expect(failing(await check(reads, { nextDrillId: 'a' }))).toEqual(['lapse1-state-opens-fresh-tab']);
  });

  it('fails a DRILL_ID an earlier drill used, read from the status page', async () => {
    const reads = new FakeReads();
    const past = [{ drillId: '2026-11-27', tabId: '40', calls: 6, cureTx: 'cd'.repeat(32), tabStatus: 'Active', retiredAt: '2026-11-28T10:00:00.000Z' }];
    reads.status = { ...(reads.status as object), drillId: '2026-11-28', tabId: '41', pastDrills: past };
    reads.tabs.set(41n, { ...tab31, limit: 5_000_000n });
    const c = await check(reads, { nextDrillId: '2026-11-27' });
    expect(failing(c)).toEqual(['lapse1-state-opens-fresh-tab']);
    expect(c['lapse1-state-opens-fresh-tab']?.detail).toMatch(/drill 2026-11-27 already ran \(tab 40, .*name a DRILL_ID no earlier drill used$/);
    expect(failing(await check(reads, { nextDrillId: '2026-11-29' }))).toEqual([]);
  });

  it('fails until the owner opens Lapse-3\'s line, and finds it by scanning when no id is given', async () => {
    const reads = new FakeReads();
    reads.lines.pop();
    const c = await check(reads);
    expect(failing(c)).toEqual(['lapse3-line', 'lapse3-line-admitted', 'lapse3-room']);
    expect(c['lapse3-line']?.detail).toMatch(/Lapse-3 has no line: the owner opens one/);
    expect(await findLine(new FakeReads(), LAPSE3)).toBe(5n);
    expect(await findLine(new FakeReads(), 1319n)).toBeNull(); // Closed lines do not count
  });

  it('fails a line named for Lapse-3 that is another agent\'s, or under another standing key', async () => {
    expect(failing(await check(new FakeReads(), { lapse3LineId: 3n }))).toContain('lapse3-line');
    const reads = new FakeReads();
    // The same person's fresh account O3p: under T0 a separate standing key, so not refused.
    reads.lines[5] = line({ buyerToken: LAPSE3, owner: O3P, sessionKey: sessionKey('lapse3') });
    reads.agents.set(LAPSE3, agent(LAPSE3, O3P));
    reads.keyOwners.set(Buffer.from(h('lapse3')).toString('hex'), O3P);
    const c = await check(reads, { lapse3LineId: 5n });
    expect(failing(c)).toEqual(['lapse3-line']);
    expect(c['lapse3-line']?.detail).toMatch(/no standing key in common with line 4/);
  });

  it('fails while the owner is flagged: Meter would refuse Lapse-1 itself', async () => {
    const reads = new FakeReads();
    reads.flagO3(NOW - 60_000);
    const c = await check(reads);
    expect(failing(c)).toEqual(['owner-not-flagged', 'lapse1-line-admitted', 'lapse3-line-admitted']);
    expect(c['owner-not-flagged']?.detail).toMatch(/flagged until .*Meter would refuse Lapse-1 itself/);
    expect(c['lapse1-line-admitted']?.detail).toMatch(/OwnerDefaulted/);
  });

  it('fails when line 4 has no room for two calls with Meter', async () => {
    const reads = new FakeReads();
    // Two more 10 CCD tabs with Meter, e.g. two earlier drills never closed: 25 - 30 leaves nothing.
    reads.lines[4] = line({ openTabs: [31n, 32n], openTotal: 20_000_000n });
    reads.tabs.set(32n, { ...tab31, limit: 15_000_000n });
    const c = await check(reads);
    expect(failing(c)).toEqual(['lapse1-room']);
    expect(c['lapse1-room']?.detail).toMatch(/^no_room: line 4 has room for at most 0 microCCD/);
  });

  it("fails every room when Meter's offer cannot be read, and the state check when the status page cannot", async () => {
    const reads = new FakeReads();
    reads.price = new Error('fetch failed');
    reads.status = { hello: 'not a status' };
    const c = await check(reads);
    expect(failing(c)).toEqual(['meter-offer', 'lapse1-room', 'lapse1-state-opens-fresh-tab', 'lapse3-room']);
    expect(c['lapse1-state-opens-fresh-tab']?.detail).toMatch(/not a Lapse status document/);
  });

  it('fails a previous drill that is Defaulted (cure first)', async () => {
    const reads = new FakeReads();
    reads.tabs.set(31n, { ...tab31, status: 'Defaulted', curedAt: null });
    reads.status = { ...(reads.status as object), cureTx: null };
    const c = await check(reads);
    expect(c['lapse1-state-opens-fresh-tab']).toMatchObject({ ok: false, detail: expect.stringMatching(/is Defaulted: cure it first/) });
  });
});

describe('drill preflight: probe and cured', () => {
  /** After the drill's tab 40 defaulted: O3 flagged, Lapse-1's state on tab 40. */
  function defaultedReads(): FakeReads {
    const reads = new FakeReads();
    reads.flagO3(NOW - 60_000);
    reads.lines[4] = line({ openTabs: [31n, 40n], openTotal: 20_000_000n });
    reads.tabs.set(40n, { ...tab31, status: 'Defaulted', curedAt: null, settledTotal: 0n, reportedTotal: 25_000n });
    reads.status = { agent: 'Lapse-1', drillId: '2026-11-27', tabId: '40', calls: 6, switchTripped: true, cureTx: null };
    return reads;
  }

  it('probe: passes once the default is reported, and names the refusal Meter will give', async () => {
    const c = await check(defaultedReads(), { phase: 'probe' });
    expect(failing(c)).toEqual([]);
    expect(Object.keys(c)).toEqual(['lapse1-line', 'lapse3-line', 'owner-flagged', 'lapse1-tab-defaulted', 'lapse3-refused-owner-defaulted', 'lapse3-room']);
    expect(c['lapse3-refused-owner-defaulted']?.detail).toBe('lineSpendDecision: OwnerDefaulted (Meter answers 403 owner_defaulted)');
    expect(c['lapse1-tab-defaulted']?.detail).toMatch(/^tab 40 \(drill 2026-11-27\): Defaulted, reported 0.025 CCD/);
  });

  it('probe: fails before the report lands', async () => {
    const reads = defaultedReads();
    reads.standings.clear();
    reads.tabs.set(40n, { ...tab31, curedAt: null, settledTotal: 0n, reportedTotal: 0n });
    const c = await check(reads, { phase: 'probe' });
    expect(failing(c)).toEqual(['owner-flagged', 'lapse1-tab-defaulted', 'lapse3-refused-owner-defaulted']);
  });

  it('cured: passes once the cure lands and the flag has ended', async () => {
    const reads = defaultedReads();
    reads.standings.clear();
    reads.tabs.set(40n, { ...tab31, settledTotal: 30_000n, reportedTotal: 25_000n, curedAt: BigInt(NOW) });
    reads.status = { ...(reads.status as object), cureTx: 'cd'.repeat(32) };
    const c = await check(reads, { phase: 'cured' });
    expect(failing(c)).toEqual([]);
    expect(Object.keys(c)).toEqual(['lapse1-line', 'lapse1-tab-cured', 'lapse1-cure-recorded', 'owner-not-flagged']);
  });

  it('cured: fails while the tab is still Defaulted', async () => {
    const c = await check(defaultedReads(), { phase: 'cured' });
    expect(failing(c)).toEqual(['lapse1-tab-cured', 'lapse1-cure-recorded', 'owner-not-flagged']);
  });
});

describe('preflight helpers', () => {
  it('ccd formats microCCD', () => {
    expect([ccd(10_000_000n), ccd(5_000n), ccd(0n), ccd(1_250_000n)]).toEqual(['10 CCD', '0.005 CCD', '0 CCD', '1.25 CCD']);
  });

  it('sharesStanding: T0 lines share their owner account; a T1 line also answers for its owner account', () => {
    expect(sharesStanding(line(), line({ buyerToken: LAPSE3 }))).toBe(true);
    expect(sharesStanding(line(), line({ owner: O3P }))).toBe(false);
    const t1: LineView = line({ tier: 1, standingKey: { kind: 'subject', subjectKey: h('subject') } });
    expect(sharesStanding(line(), t1)).toBe(true);
    expect(sharesStanding(line({ owner: O3P }), t1)).toBe(false);
  });
});
