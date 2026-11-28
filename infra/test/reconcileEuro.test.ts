/**
 * The € reconcile (scripts/ops/reconcile-euro.ts): exact microEUR arithmetic, the transaction count of
 * a ledger line, the per-tab replay of settlements against the tab's state on chain, and the whole run
 * against a fake indexer and a fake node, down to the record and its file name. Nothing here talks to
 * a node or the hosted indexer.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isEvidenceId } from '../../apps/web/src/lib/evidence.js';
import { IndexerApiError, type Ledger, type LedgerLine, type MetricsSummary } from '../../packages/indexer-client/src/index.js';
import { explorerUrls, linkProblem } from '../../scripts/ci/check-explorer-links.js';
import { ceil, dashboardRatio, decimal, energyFeeMicroCcd, frac, microEurOf, parseDecimal, type Rate, roundHalfUp, within } from '../../scripts/ops/reconcile/euro.js';
import type { ChainPort } from '../../scripts/ops/reconcile/node.js';
import { type ChainTx, measure, RECONCILE_FORMAT, replayTab, type SettleClose, type SettlementFacts, type TabState, txCountOf } from '../../scripts/ops/reconcile/reconcile.js';
import { markdownReport, RECONCILE_ID, reconcileId, recordOf, textReport } from '../../scripts/ops/reconcile/report.js';
import { type IndexerPort, runReconcile } from '../../scripts/ops/reconcile/run.js';

/** microGTUPerEuro and euroPerEnergy at testnet block 51404280 (an exact payment of 635 NRG, fee 5 128 683 microCCD). */
const MICRO_CCD_PER_EURO: Rate = { numerator: 1_700_923_853_312_720_896n, denominator: 4_211_945_485n };
const EURO_PER_ENERGY: Rate = { numerator: 1n, denominator: 50_000n };
const RATES = { microCcdPerEuro: MICRO_CCD_PER_EURO, euroPerEnergy: EURO_PER_ENERGY };
const SPONSOR = '3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE';
const OTHER_SPONSOR = '3eATHFosYU76oJmETE3PKBmmzVSYJYfFG7QEEu9Rq5dfqwvRXn';
const SENDER = '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X';
const ONE_PERCENT = frac(1n);

describe('euro arithmetic', () => {
  it('converts a fee to microEUR exactly, and rounds it as the indexer does', () => {
    // services/indexer/test/metrics.test.ts: 22 010 289 microCCD at ≈ 462 397 microCCD per EUR.
    const rate = { numerator: 16_340_332_504_025_546_752n, denominator: 35_338_011_375n };
    const x = microEurOf(22_010_289n, rate);
    expect(x.n * rate.numerator).toBe(22_010_289n * 35_338_011_375n * 1_000_000n * x.d);
    expect(roundHalfUp(x)).toBe((2n * 22_010_289n * 35_338_011_375n * 1_000_000n + rate.numerator) / (2n * rate.numerator));
    expect(roundHalfUp(frac(5n, 2n))).toBe(3n);
    expect(roundHalfUp(frac(4n, 3n))).toBe(1n);
    // The live exact payment: 12 700.000158 microEUR.
    expect(decimal(microEurOf(5_128_683n, MICRO_CCD_PER_EURO), 6)).toBe('12700.000158');
  });

  it('charges ⌈energy × euroPerEnergy × microGTUPerEuro⌉ microCCD, as the chain did', () => {
    expect(ceil(energyFeeMicroCcd(635n, EURO_PER_ENERGY, MICRO_CCD_PER_EURO))).toBe(5_128_683n);
    expect(ceil(frac(6n, 3n))).toBe(2n);
    expect(ceil(frac(7n, 3n))).toBe(3n);
  });

  it('compares a dashboard figure within a tolerance, exactly', () => {
    expect(within(frac(101n), frac(100n), ONE_PERCENT)).toBe(true);
    expect(within(frac(99n), frac(100n), ONE_PERCENT)).toBe(true);
    expect(within(frac(10_101n, 100n), frac(100n), ONE_PERCENT)).toBe(false);
    expect(within(frac(104n), parseDecimal('104.086156'), ONE_PERCENT)).toBe(true);
    expect(within(frac(0n), frac(0n), ONE_PERCENT)).toBe(true);
    expect(parseDecimal('122.1')).toEqual(frac(1221n, 10n));
    expect(() => parseDecimal('-1')).toThrow();
  });

  it('derives the "N× lower" ratio as the dashboard does', () => {
    expect(dashboardRatio('12700', '104')).toBe('122.1');
    expect(dashboardRatio(null, '104')).toBeNull();
    expect(dashboardRatio('12700', '0')).toBeNull();
  });
});

const line = (over: Partial<LedgerLine>): LedgerLine => ({ perCallEurMicro: '1', basis: '', txHashes: [], ...over });
const hashes = (n: number): string[] => Array.from({ length: n }, (_, i) => i.toString(16).padStart(64, '0'));

describe('txCountOf', () => {
  it('reads txCount, else the basis an older indexer wrote, else a list shorter than its cap', () => {
    expect(txCountOf('exact', line({ txHashes: hashes(18), txCount: '18' }))).toEqual({ count: 18n, source: 'txCount' });
    const exact = line({ basis: 'Mean fee of 18 sponsored exact-payment transfers (18 of them sent by CI accounts); each paid call is one transaction.', txHashes: hashes(10) });
    expect(txCountOf('exact', exact)).toEqual({ count: 18n, source: 'basis' });
    const steady = line({ basis: "Fees of 6 settleTab transactions after each tab's first cycle, divided by the 4875 calls their close vouchers proved.", txHashes: hashes(6) });
    expect(txCountOf('steadyStateTab', steady)).toEqual({ count: 6n, source: 'basis' });
    const first = line({ basis: 'openLine, openTab and first settleTab fees of 5 tabs (each line’s fee counted once), divided by the 1332 calls their first settlements proved.' });
    expect(txCountOf('firstCycleAllIn', { ...first, txHashes: hashes(12) })).toEqual({ count: 12n, source: 'list shorter than the old cap' });
    expect(txCountOf('firstCycleAllIn', { ...first, txHashes: hashes(30) })).toEqual({ count: null, source: 'unknown' });
    expect(txCountOf('steadyStateTab', line({ perCallEurMicro: null, basis: 'No settlement yet.' }))).toEqual({ count: 0n, source: 'basis' });
  });
});

// ---------------------------------------------------------------------------
// A small chain: lines, tabs, settlements and exact payments, and the indexer's view of it.

const hashOf = (label: string): string => createHash('sha256').update(`tx ${label}`).digest('hex');
const blockOf = (height: bigint): string => height.toString(16).padStart(64, '0');
const feeFor = (energy: bigint): bigint => ceil(energyFeeMicroCcd(energy, EURO_PER_ENERGY, MICRO_CCD_PER_EURO));

interface WorldTx {
  readonly label: string;
  readonly tx: ChainTx;
}

class World {
  readonly txs: WorldTx[] = [];
  /** lineId → CI flag. */
  readonly lines = new Map<bigint, boolean>();
  /** tabId → lineId. */
  readonly tabs = new Map<bigint, bigint>();
  height = 51_400_000n;

  #add(label: string, energy: bigint, over: Partial<ChainTx>): ChainTx {
    this.height += 3n;
    const tx: ChainTx = {
      hash: hashOf(label),
      blockHash: blockOf(this.height),
      blockHeight: this.height,
      txIndex: 0n,
      parentBlock: blockOf(this.height - 1n),
      type: 'update',
      sender: SENDER,
      sponsor: SPONSOR,
      senderCostMicroCcd: 0n,
      sponsorCostMicroCcd: feeFor(energy),
      energy,
      payment: null,
      bureauEntrypoint: null,
      settle: null,
      events: [],
      ...over,
    };
    this.txs.push({ label, tx });
    return tx;
  }

  openLine(lineId: bigint, ci: boolean): ChainTx {
    this.lines.set(lineId, ci);
    return this.#add(`openLine ${lineId}`, 4704n, { bureauEntrypoint: 'openLine', events: [{ type: 'LineOpened', lineId }] });
  }

  openTab(tabId: bigint, lineId: bigint): ChainTx {
    this.tabs.set(tabId, lineId);
    return this.#add(`openTab ${tabId}`, 6680n, { bureauEntrypoint: 'openTab', events: [{ type: 'TabOpened', tabId, lineId }] });
  }

  settle(label: string, tabId: bigint, lanes: SettleClose['lanes'], energy = 4227n): ChainTx {
    return this.#add(label, energy, { bureauEntrypoint: 'settleTab', settle: { tabId, lanes }, events: [{ type: 'TabSettled', tabId, cycle: 0 }] });
  }

  exact(label: string, sponsor = SPONSOR): ChainTx {
    return this.#add(label, 635n, { type: 'transfer', payment: 'transfer', sponsor });
  }

  /** `tabOf` at a height: lanes and whether a settlement came before, from the settlements up to it. */
  tabAt(tabId: bigint, height: bigint): TabState | null {
    const lineId = this.tabs.get(tabId);
    const opened = this.txs.find((t) => t.tx.events.some((e) => e.type === 'TabOpened' && e.tabId === tabId));
    if (lineId === undefined || opened === undefined || opened.tx.blockHeight > height) return null;
    const seqs: bigint[] = Array.from({ length: 4 }, () => 0n);
    let settled = false;
    for (const { tx } of this.txs) {
      if (tx.settle?.tabId !== tabId || tx.blockHeight > height) continue;
      settled = true;
      for (const l of tx.settle.lanes) if (l.seq > (seqs[l.lane] ?? 0n)) seqs[l.lane] = l.seq;
    }
    return { lineId, laneSeqs: seqs, settled };
  }
}

/** The world of the tests below. Line 0 is a CI line; lines 1 and 2 are not. */
function buildWorld(): World {
  const w = new World();
  w.openLine(0n, true);
  w.openTab(0n, 0n);
  w.settle('ci settle a', 0n, [{ lane: 0, seq: 3n }], 9000n);
  w.settle('ci settle b', 0n, [{ lane: 0, seq: 8n }], 9000n);
  w.openLine(1n, false);
  w.openTab(1n, 1n);
  w.exact('exact 1');
  w.settle('s1a', 1n, [
    { lane: 0, seq: 500n },
    { lane: 1, seq: 200n },
  ]);
  w.openTab(2n, 1n);
  w.settle('s2a', 2n, [{ lane: 0, seq: 0n }], 3198n);
  w.settle('s1b', 1n, [{ lane: 0, seq: 1500n }], 4236n);
  w.exact('exact 2');
  w.openLine(2n, false);
  w.openTab(3n, 2n);
  w.settle('s3a', 3n, [{ lane: 0, seq: 1000n }], 3341n);
  w.settle('s1c', 1n, [
    { lane: 0, seq: 1500n },
    { lane: 1, seq: 200n },
  ]);
  w.settle('s2b', 2n, [{ lane: 0, seq: 300n }]);
  w.openTab(4n, 2n);
  w.exact('exact 3');
  return w;
}

const tx = (w: World, label: string): ChainTx => {
  const t = w.txs.find((x) => x.label === label);
  if (t === undefined) throw new Error(`no ${label}`);
  return t.tx;
};
const microEur = (t: ChainTx): bigint => roundHalfUp(microEurOf(t.senderCostMicroCcd + t.sponsorCostMicroCcd, MICRO_CCD_PER_EURO));
const div = (a: bigint, b: bigint): string => roundHalfUp(frac(a, b)).toString();
const newestFirst = (w: World, labels: readonly string[]): string[] =>
  labels
    .map((l) => tx(w, l))
    .sort((a, b) => (a.blockHeight > b.blockHeight ? -1 : 1))
    .map((t) => t.hash);

/** The ledger the indexer serves for {@link buildWorld}, with its rounding: each fee to a microEUR, then the quotient. */
function ledgerOf(w: World): Ledger {
  const eur = (labels: readonly string[]): bigint => labels.reduce((a, l) => a + microEur(tx(w, l)), 0n);
  const exact = ['exact 1', 'exact 2', 'exact 3'];
  // Steady: s1b (1000 calls: lane 0 from 500 to 1500) and s2b (300 calls); s1c proves none, s2a is tab 2's first.
  const steady = ['s1b', 's2b'];
  // First: tab 1 (s1a, 700 calls, with line 1's openLine: it is the lowest tab there) and tab 3 (s3a, 1000 calls, with line 2's openLine).
  // Tab 2's first settlement proved no call, so tab 2 is left out; tab 4 never settled.
  const first = ['s1a', 'openTab 1', 'openLine 1', 's3a', 'openTab 3', 'openLine 2'];
  return {
    exact: { perCallEurMicro: div(eur(exact), 3n), basis: 'Mean fee of 3 sponsored exact-payment transfers (0 of them sent by CI accounts); each paid call is one transaction.', txHashes: newestFirst(w, exact), txCount: '3' },
    steadyStateTab: { perCallEurMicro: div(eur(steady), 1300n), basis: "Fees of 2 settleTab transactions after each tab's first cycle, divided by the 1300 calls their close vouchers proved.", txHashes: newestFirst(w, steady), txCount: '2' },
    firstCycleAllIn: {
      perCallEurMicro: div(eur(first), 1700n),
      basis: "openLine, openTab and first settleTab fees of 2 tabs (each line's fee counted once), divided by the 1700 calls their first settlements proved.",
      txHashes: newestFirst(w, first),
      txCount: '6',
    },
  };
}

const metrics = (cycles: string, calls: string): MetricsSummary['ours'] => ({
  sellers: '1',
  buyers: '1',
  lines: '2',
  tabs: '4',
  settledCycles: cycles,
  settledMicroCcd: '0',
  settledCalls: calls,
  defaults: '0',
  cures: '0',
  vouchersReported: '0',
  notaryPaidRepairs: '0',
  notaryRepairs: '0',
  sponsoredTx: '0',
  sponsorSpendMicroCcd: '0',
  paidCallsPerSponsoredTx: null,
});

interface Fakes {
  ledger?: Ledger;
  /** Settlement labels the indexer leaves out of a tab's events. */
  hide?: readonly string[];
  /** The follower height the first /healthz reports. */
  heightBefore?: bigint;
  /** Tabs the indexer answers 404 for. */
  unknownTabs?: readonly bigint[];
}

function fakes(w: World, f: Fakes = {}): { indexer: IndexerPort; chain: ChainPort } {
  const ref = w.height;
  let healthReads = 0;
  const health = async () => {
    const h = healthReads++ === 0 ? (f.heightBefore ?? ref) : ref;
    return { status: 'ok' as const, database: 'ok' as const, follower: { height: h.toString(), tip: ref.toString(), lag: '0', halted: null }, bootstrap: { cis8004: 'done', cis8: 'done' } };
  };
  const event = (kind: string, t: ChainTx) => ({ kind, txHash: t.hash, blockHeight: t.blockHeight.toString(), at: '2026-11-28T00:00:00.000Z', data: {} });
  const indexer = {
    baseUrl: 'https://indexer.opentab.example',
    health,
    ledger: async () => f.ledger ?? ledgerOf(w),
    // Six settlements on non-CI lines: 700 + 0 + 1000 + 1000 + 0 + 300 calls.
    metricsSummary: async () => ({ ours: metrics('6', '3000'), external: metrics('0', '0'), generatedAt: '2026-11-28T00:00:00.000Z' }),
    tab: async (id: bigint | string) => {
      const tabId = BigInt(id);
      if (f.unknownTabs?.includes(tabId)) throw new IndexerApiError(404, 'not_found', 'tab not found');
      const events = w.txs
        .filter(({ label, tx: t }) => t.events.some((e) => (e.type === 'TabOpened' || e.type === 'TabSettled') && e.tabId === tabId) && !f.hide?.includes(label))
        .map(({ tx: t }) => event(t.settle === null ? 'TabOpened' : 'TabSettled', t));
      return { view: {}, events };
    },
    line: async (id: bigint | string) => ({ view: {}, events: w.txs.filter(({ tx: t }) => t.events.some((e) => e.type === 'LineOpened' && e.lineId === BigInt(id))).map(({ tx: t }) => event('LineOpened', t)) }),
  } as unknown as IndexerPort;
  const heightOf = (blockHash: string): bigint => BigInt(`0x${blockHash}`);
  const chain: ChainPort = {
    blockAt: async (h) => blockOf(h),
    tx: async (hash) => w.txs.find((t) => t.tx.hash === hash)?.tx ?? null,
    rates: async () => RATES,
    tab: async (id, blockHash) => w.tabAt(id, heightOf(blockHash)),
    lineCi: async (id) => w.lines.get(id) ?? null,
  };
  return { indexer, chain };
}

const run = (w: World, f: Fakes = {}) => {
  const { indexer, chain } = fakes(w, f);
  return runReconcile(indexer, chain, { sponsors: new Set([SPONSOR]), tolerancePercent: ONE_PERCENT, now: () => new Date('2026-11-28T18:41:54.852Z') });
};

describe('replayTab', () => {
  const w = buildWorld();
  const facts = (label: string): SettlementFacts => {
    const t = tx(w, label);
    return { tx: measure(t, RATES), close: t.settle as SettleClose, before: w.tabAt(t.settle?.tabId ?? 0n, t.blockHeight - 1n) };
  };

  it('counts each settlement’s calls over the lanes before it, in chain order, and agrees with the tab on chain', () => {
    const r = replayTab(1n, [facts('s1c'), facts('s1a'), facts('s1b')], w.tabAt(1n, w.height));
    expect(r.problems).toEqual([]);
    expect(r.settlements.map((s) => [s.facts.tx.tx.hash, s.calls, s.first])).toEqual([
      [hashOf('s1a'), 700n, true],
      [hashOf('s1b'), 1000n, false],
      [hashOf('s1c'), 0n, false],
    ]);
    expect(r.settlements.map((s) => s.callsFromState)).toEqual([700n, 1000n, 0n]);
  });

  it('finds a settlement left out of the list, before another one or after the last', () => {
    const gap = replayTab(1n, [facts('s1a'), facts('s1c')], w.tabAt(1n, w.height));
    expect(gap.problems.join('\n')).toContain(`settleTab ${hashOf('s1c').slice(0, 10)}… proves 1000 calls in the replay but 0 over the tab's state before its block`);
    const end = replayTab(1n, [facts('s1a'), facts('s1b')], w.tabAt(1n, w.height));
    expect(end.problems).toEqual([]);
    const lost = replayTab(1n, [facts('s1a')], w.tabAt(1n, w.height));
    expect(lost.problems).toEqual(['tab 1: lane 0 is at seq 1500 at the reference block, the replay of 1 settlement(s) reaches 500: a settlement is missing or extra']);
    const firstLost = replayTab(1n, [facts('s1b'), facts('s1c')], w.tabAt(1n, w.height));
    expect(firstLost.problems.join('\n')).toContain('is the first in the replay, but the tab\'s state before its block says it is not the first');
  });
});

describe('runReconcile', () => {
  it('recomputes the three lines and the ratio from the chain, and they agree with the dashboard', async () => {
    const w = buildWorld();
    const r = await run(w);
    expect(r.verdict).toBe('pass');
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.census).toEqual({ tabs: 5, lines: 3, ciLines: ['0'], settledTabs: ['1', '2', '3'] });
    const [exact, steady, first] = r.output.lines;
    expect(exact?.status).toBe('pass');
    expect(exact?.recomputed?.calls).toBe('3');
    expect(steady?.recomputed).toMatchObject({ calls: '1300', transactions: 2 });
    expect(steady?.recomputed?.indexerRounding).toBe(steady?.dashboard.perCallEurMicro);
    expect(steady?.transactions.map((t) => [t.hash, t.calls])).toEqual([
      [hashOf('s1b'), '1000'],
      [hashOf('s2b'), '300'],
    ]);
    expect(first?.recomputed).toMatchObject({ calls: '1700', transactions: 6 });
    expect(first?.transactions.map((t) => t.role)).toEqual(['first settleTab', 'openTab', 'openLine', 'first settleTab', 'openTab', 'openLine']);
    for (const l of r.output.lines) expect(l.status).toBe('pass');
    expect(r.output.ratio.status).toBe('pass');
    expect(r.output.ratio.dashboard).toBe(dashboardRatio(exact?.dashboard.perCallEurMicro ?? null, steady?.dashboard.perCallEurMicro ?? null));
    expect(r.output.settledOnChain).toEqual({ cycles: 6n, calls: 3000n });
  });

  it('reports a line that lists fewer hashes than its count as sampled, and does not reconcile the ratio', async () => {
    const w = buildWorld();
    const full = ledgerOf(w);
    const r = await run(w, { ledger: { ...full, exact: { ...full.exact, txHashes: full.exact.txHashes.slice(0, 2) } } });
    const exact = r.output.lines[0];
    expect(exact?.status).toBe('sampled');
    expect(exact?.summary).toMatch(/^sampled 2 of 3: /);
    expect(r.output.ratio.status).toBe('fail');
    expect(r.output.ratio.summary).toMatch(/^not reconciled: exact is sampled; /);
    expect(r.verdict).toBe('fail');
    // An indexer that predates txCount: the count comes from the basis.
    const { txCount: _dropped, ...old } = full.exact;
    const before = await run(w, { ledger: { ...full, exact: { ...old, txHashes: full.exact.txHashes.slice(0, 2) } } });
    expect(before.output.lines[0]?.dashboard).toMatchObject({ listed: 2, txCount: '3', txCountSource: 'basis' });
    expect(before.indexer.servesTxCount).toBe(false);
  });

  it('passes a figure within the tolerance and fails one outside it', async () => {
    const w = buildWorld();
    const full = ledgerOf(w);
    const steady = Number(full.steadyStateTab.perCallEurMicro);
    const off = async (by: number) => (await run(w, { ledger: { ...full, steadyStateTab: { ...full.steadyStateTab, perCallEurMicro: String(Math.round(steady * by)) } } })).output.lines[1]?.status;
    expect(await off(1.005)).toBe('pass');
    expect(await off(1.02)).toBe('fail');
  });

  it('fails the settlement lines when the indexer leaves out a settlement or a settled tab', async () => {
    const w = buildWorld();
    const r = await run(w, { hide: ['s1b'] });
    const [, steady, first] = r.output.lines;
    expect(steady?.status).toBe('fail');
    expect(steady?.problems.join('\n')).toContain('proves 1000 calls in the replay but 0 over the tab');
    expect(first?.status).toBe('fail');
    expect(r.checks.find((c) => c.name.startsWith('the tab replays'))?.ok).toBe(false);
    const missingTab = await run(w, { unknownTabs: [3n] });
    expect(missingTab.output.lines[2]?.problems).toContain('tab 3 is settled on chain but its settlements could not be listed: the indexer has no record of it');
    expect(missingTab.verdict).toBe('fail');
  });

  it('refuses a listed payment a team sponsor did not pay for, and a listed settlement the chain does not count', async () => {
    const w = buildWorld();
    w.exact('exact elsewhere', OTHER_SPONSOR);
    const full = ledgerOf(w);
    const r = await run(w, {
      ledger: {
        ...full,
        exact: { ...full.exact, txHashes: [hashOf('exact elsewhere'), ...full.exact.txHashes], txCount: '4' },
        // A CI line's settlement and a tab's first settlement are not steady-state settlements.
        steadyStateTab: { ...full.steadyStateTab, txHashes: [...full.steadyStateTab.txHashes, hashOf('ci settle b'), hashOf('s2a')], txCount: '4' },
      },
    });
    const [exact, steady] = r.output.lines;
    expect(exact?.problems).toEqual([`${hashOf('exact elsewhere').slice(0, 10)}… is sponsored by ${OTHER_SPONSOR}, not a team sponsor`]);
    expect(exact?.status).toBe('fail');
    expect(steady?.problems).toContain(`${hashOf('ci settle b').slice(0, 10)}… is listed, but the chain does not count it in this line`);
    expect(steady?.problems).toContain(`${hashOf('s2a').slice(0, 10)}… is listed, but the chain does not count it in this line`);
    expect(steady?.problems).toContain('the dashboard says 4 transaction(s), the chain counts 2');
  });

  it('flags a transaction in the blocks the follower applied while the figures were read', async () => {
    const w = buildWorld();
    const moved = await run(w, { heightBefore: w.height - 1n });
    expect(moved.checks.find((c) => c.name.startsWith('no transaction read here'))).toMatchObject({ ok: false });
    // The follower moved past blocks with nothing in them that the figures count.
    w.height += 5n;
    const quiet = await run(w, { heightBefore: tx(w, 'exact 3').blockHeight });
    expect(quiet.checks.find((c) => c.name.startsWith('no transaction read here'))).toMatchObject({ ok: true, detail: expect.stringContaining('none of the transactions read here is in those blocks') });
    expect(quiet.verdict).toBe('pass');
  });
});

describe('the record', () => {
  it('is named and tagged apart from the run records, with well-formed testnet explorer links', async () => {
    const w = buildWorld();
    const r = await run(w);
    const id = reconcileId(new Date(r.generatedAt));
    expect(id).toBe('2026-11-28-euro-reconcile-184154Z');
    expect(RECONCILE_ID.test(id)).toBe(true);
    // Not a run record the web app lists (apps/web/src/lib/evidence.ts), nor the nightly's golden-path pick.
    expect(isEvidenceId(id)).toBe(false);
    expect(/-golden-path-[0-9].*Z\.json$/.test(`${id}.json`)).toBe(false);
    const rec = recordOf(r, { id, genesis: 'ab'.repeat(32), bureau: '<13064,0>', tolerancePercent: '1.00', node: { host: 'grpc.testnet.concordium.com', reads: 1, retries: 0, concurrency: 3 } });
    expect(rec.format).toBe(RECONCILE_FORMAT);
    const json = JSON.stringify(rec, null, 2);
    const md = markdownReport(rec);
    const urls = [...explorerUrls(json), ...explorerUrls(md)];
    expect(urls.length).toBeGreaterThan(10);
    for (const url of urls) expect(linkProblem(url)).toBeNull();
    expect(textReport(rec)).toContain(`€ reconcile ${id}: PASS`);
    expect(md).toContain('| Ratio exact / steady-state');
  });
});
