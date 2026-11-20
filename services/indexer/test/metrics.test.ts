import { metricsSummarySchema } from '@opentab/indexer-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db/sql.js';
import { microCcdToMicroEur, roundDiv } from '../src/metrics/eur.js';
import { PaidCallScraper, parsePrometheus, total } from '../src/metrics/prometheus.js';
import { ledger, type MetricsConfig, metricsSummary, ratio } from '../src/metrics/summary.js';
import { silentLogger } from '../src/log.js';
import { SPONSOR, TEAM, W_NOTARY } from './helpers/builders.js';
import { txHash } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { buildWorld, CI_OWNER, DEPLOYER, followAll, worldFollower } from './helpers/world.js';

let sql: Sql;
let close: () => Promise<void>;
const CFG: MetricsConfig = { team: [...TEAM, DEPLOYER, CI_OWNER], sponsors: [SPONSOR], notaryWallet: W_NOTARY };
const NOW = Date.parse('2026-11-20T00:00:00Z');

beforeEach(async () => {
  ({ sql, close } = await newDb());
  await followAll(await worldFollower(sql, buildWorld()));
});
afterEach(async () => close());

describe('metricsSummary', () => {
  it('splits usage ours vs external and excludes CI lines', async () => {
    const m = metricsSummarySchema.parse(await metricsSummary(sql, CFG, null, NOW));
    expect(m.generatedAt).toBe('2026-11-20T00:00:00.000Z');
    expect(m.ours).toEqual({
      sellers: '1',
      buyers: '1',
      lines: '1',
      tabs: '1',
      settledCycles: '2',
      settledMicroCcd: '6000000',
      defaults: '0',
      cures: '0',
      vouchersReported: '0',
      notaryRepairs: '1',
      // openLine, openTab, two settlements, the repair, and the CI line (sponsored, sent by CI_OWNER).
      sponsoredTx: '6',
      sponsorSpendMicroCcd: String(40_000 + 30_000 + 50_000 + 20_000 + 6_000 + 10_000),
      paidCallsPerSponsoredTx: null,
    });
    expect(m.external).toEqual({
      sellers: '0',
      buyers: '1',
      lines: '1',
      tabs: '1',
      settledCycles: '1',
      settledMicroCcd: '4000000',
      defaults: '1',
      cures: '1',
      vouchersReported: '2',
      notaryRepairs: '0',
      // the external exact payment, openLine2 and openTab2.
      sponsoredTx: '3',
      sponsorSpendMicroCcd: String(4_000 + 40_000 + 10_000),
      paidCallsPerSponsoredTx: null,
    });
  });

  it('treats an unknown team as all external', async () => {
    const m = await metricsSummary(sql, { ...CFG, team: [] }, null, NOW);
    expect(m.ours.lines).toBe('0');
    // CI lines stay excluded whoever owns them.
    expect(m.external.lines).toBe('2');
    expect(m.external.sponsoredTx).toBe('9');
  });

  it('takes paid calls per sponsored transaction from the facilitator, else the tab-gates', async () => {
    const fac = await metricsSummary(sql, CFG, { facilitatorPaidCalls: 400n, facilitatorTransactions: 3n, gatePaidCalls: 999n, scrapedAt: NOW }, NOW);
    expect(fac.ours.paidCallsPerSponsoredTx).toBe('133.33');
    expect(fac.external.paidCallsPerSponsoredTx).toBeNull();
    const gates = await metricsSummary(sql, CFG, { facilitatorPaidCalls: null, facilitatorTransactions: null, gatePaidCalls: 600n, scrapedAt: NOW }, NOW);
    expect(gates.ours.paidCallsPerSponsoredTx).toBe('100.00');
    const zero = await metricsSummary(sql, CFG, { facilitatorPaidCalls: 5n, facilitatorTransactions: 0n, gatePaidCalls: null, scrapedAt: NOW }, NOW);
    expect(zero.ours.paidCallsPerSponsoredTx).toBeNull();
  });

  it('is all zero on an empty database', async () => {
    const empty = await newDb();
    const m = await metricsSummary(empty.sql, CFG, null, NOW);
    expect(Object.values(m.ours).every((v) => v === '0' || v === null)).toBe(true);
    await empty.close();
  });
});

describe('ledger', () => {
  it('computes the three lines from measured fees and proven calls only', async () => {
    const l = await ledger(sql, CFG);
    // Exact: mean of the two sponsored transfers (6 000 and 4 000 microCCD) at 2 CCD/EUR.
    expect(l.exact).toEqual({
      perCallEurMicro: '2500',
      basis: 'Mean fee of 2 sponsored exact-payment transfers; each paid call is one transaction.',
      txHashes: [txHash('externalExact'), txHash('repair')],
    });
    // Steady state: settle1 (20 000 microCCD = 10 000 microEUR) proved 3 calls.
    expect(l.steadyStateTab.perCallEurMicro).toBe(roundDiv(10_000n, 3n).toString());
    expect(l.steadyStateTab.txHashes).toEqual([txHash('settle1')]);
    // First cycle all-in: tab 1 = openLine 40 000 + openTab 30 000 + settle0 50 000 microCCD over 3 calls;
    // tab 2 = openLine2 40 000 + openTab2 10 000 + cure 10 000 microCCD over 4 calls.
    expect(l.firstCycleAllIn.perCallEurMicro).toBe(roundDiv(60_000n + 30_000n, 7n).toString());
    expect(l.firstCycleAllIn.txHashes.sort()).toEqual(
      [txHash('settle0'), txHash('openTab'), txHash('openLine'), txHash('cure'), txHash('openTab2'), txHash('openLine2')].sort(),
    );
  });

  it('excludes CI lines, as the usage metrics do', async () => {
    // The nightly CI run opens a tab on its CI line and settles it like any buyer, with large fees.
    const ci = await newDb();
    await followAll(await worldFollower(ci.sql, buildWorld({ ciTab: true })));
    const settled = await ci.sql.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM settlements WHERE tab_id = 3`);
    expect(settled[0]?.n).toBe('2');
    expect(await ledger(ci.sql, CFG)).toEqual(await ledger(sql, CFG));
    // The usage metrics already left the CI tab out.
    const m = await metricsSummary(ci.sql, CFG, null, NOW);
    expect(m.ours.tabs).toBe('1');
    expect(m.ours.settledCycles).toBe('2');
    await ci.close();
  });

  it('is null with a reason when nothing has been measured', async () => {
    const empty = await newDb();
    const l = await ledger(empty.sql, CFG);
    for (const line of [l.exact, l.steadyStateTab, l.firstCycleAllIn]) {
      expect(line.perCallEurMicro).toBeNull();
      expect(line.txHashes).toEqual([]);
      expect(line.basis.length).toBeGreaterThan(10);
    }
    await empty.close();
  });
});

describe('EUR conversion and ratios', () => {
  it('converts at the chain rate, rounding to the nearest microEUR', () => {
    const rates = { microCcdPerEuro: { numerator: 16_340_332_504_025_546_752n, denominator: 35_338_011_375n } };
    // ≈ 462 397 microCCD per EUR: 22 010 289 microCCD ≈ 47.6 EUR.
    expect(microCcdToMicroEur(22_010_289n, rates)).toBe(roundDiv(22_010_289n * 35_338_011_375n * 1_000_000n, 16_340_332_504_025_546_752n));
    expect(roundDiv(5n, 2n)).toBe(3n);
    expect(roundDiv(4n, 3n)).toBe(1n);
    expect(() => roundDiv(1n, 0n)).toThrow();
    expect(ratio(400n, 3n)).toBe('133.33');
    expect(ratio(1n, 3n)).toBe('0.33');
    expect(ratio(2n, 3n)).toBe('0.67');
    expect(ratio(1n, 0n)).toBeNull();
  });
});

describe('Prometheus scraping', () => {
  const FAC = [
    '# HELP facilitator_ledger_paid_calls Paid calls',
    '# TYPE facilitator_ledger_paid_calls gauge',
    'facilitator_ledger_paid_calls 400',
    'facilitator_ledger_onchain_transactions 3',
    'facilitator_paid_calls_total{kind="redeem"} 390',
    'facilitator_fees_micro_ccd_total{payer="sponsor",note="a \\"q\\""} 12',
    'garbage line',
    'facilitator_ratio 1.5',
  ].join('\n');

  it('parses integer samples with labels and skips the rest', () => {
    const s = parsePrometheus(FAC);
    expect(total(s, 'facilitator_ledger_paid_calls')).toBe(400n);
    expect(s.find((x) => x.name === 'facilitator_fees_micro_ccd_total')?.labels).toEqual({ payer: 'sponsor', note: 'a "q"' });
    expect(s.some((x) => x.name === 'facilitator_ratio')).toBe(false);
    expect(total(s, 'absent')).toBe(0n);
  });

  it('scrapes the facilitator and every tab-gate, tolerating failures', async () => {
    let now = 1_000;
    const scraper = new PaidCallScraper({
      facilitatorUrl: 'https://facilitator.opentab.example',
      tabGateUrls: ['https://meter.opentab.example/', 'https://notary.opentab.example', 'https://down.opentab.example'],
      log: silentLogger,
      now: () => now,
      staleMs: 100,
      fetch: async (url) => {
        if (url.startsWith('https://facilitator')) return new Response(FAC);
        if (url.startsWith('https://meter')) return new Response('tabgate_paid_calls_total 250\n');
        if (url.startsWith('https://notary')) return new Response('tabgate_paid_calls_total 50\n');
        throw new Error('unreachable');
      },
    });
    expect(scraper.configured).toBe(true);
    expect(scraper.reading()).toBeNull();
    await scraper.scrape();
    expect(scraper.reading()).toEqual({ facilitatorPaidCalls: 400n, facilitatorTransactions: 3n, gatePaidCalls: 300n, scrapedAt: 1_000 });
    now = 2_000;
    expect(scraper.reading()).toBeNull();
  });

  it('keeps nothing when every target fails, and refuses oversized bodies', async () => {
    const scraper = new PaidCallScraper({
      facilitatorUrl: 'https://facilitator.opentab.example',
      tabGateUrls: [],
      log: silentLogger,
      maxBytes: 10,
      fetch: async () => new Response('facilitator_ledger_paid_calls 400\n'),
    });
    await scraper.scrape();
    expect(scraper.reading()).toBeNull();
    const unconfigured = new PaidCallScraper({ facilitatorUrl: null, tabGateUrls: [], log: silentLogger, fetch: async () => { throw new Error('never'); } });
    expect(unconfigured.configured).toBe(false);
    await unconfigured.scrape();
    expect(unconfigured.reading()).toBeNull();
    const failing = new PaidCallScraper({ facilitatorUrl: null, tabGateUrls: ['https://g.opentab.example'], log: silentLogger, fetch: async () => new Response('x', { status: 500 }) });
    await failing.scrape();
    expect(failing.reading()).toBeNull();
  });
});
