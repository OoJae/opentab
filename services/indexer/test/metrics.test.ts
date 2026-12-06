import { ledgerSchema, metricsSummarySchema } from '@opentab/indexer-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db/sql.js';
import { microCcdToMicroEur, roundDiv } from '../src/metrics/eur.js';
import { PaidCallScraper, parsePrometheus, total } from '../src/metrics/prometheus.js';
import { LEDGER_HASHES, ledger, ledgerSnapshot, type MetricsConfig, metricsSummary, ratio } from '../src/metrics/summary.js';
import { silentLogger } from '../src/log.js';
import { addr, O2, SPONSOR, TEAM, W_NOTARY, W_SCOUT } from './helpers/builders.js';
import { txHash } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { buildWorld, CI_OWNER, CI_WALLET, DEPLOYER, EXT_OWNER, followAll, worldFollower } from './helpers/world.js';

let sql: Sql;
let close: () => Promise<void>;
/** As docs/provenance.md has them, CI's accounts are team accounts too. */
const CFG: MetricsConfig = { team: [...TEAM, DEPLOYER, CI_OWNER, CI_WALLET], sponsors: [SPONSOR], notaryWallet: W_NOTARY, ci: [CI_OWNER, CI_WALLET] };
/** The owner of the CI seller agents (CI_SELLER_OWNER in docs/provenance.md). */
const CI_SELLER_OWNER = '3y72KbTqDiWwxMBo2uu7ytBkEzRgpoyBjLRFmPbQmogM6akNVL';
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
      // settle0 proved 2 + 1 calls, settle1 3 more on lane 0 (lane 1 unchanged).
      settledCalls: '6',
      defaults: '0',
      cures: '0',
      resolutions: '0',
      vouchersReported: '0',
      // Scout's wallet paid Notary once; no agent of it was re-pinned afterwards.
      notaryPaidRepairs: '1',
      notaryRepairs: '0',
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
      settledCalls: '4',
      defaults: '1',
      cures: '1',
      resolutions: '0',
      vouchersReported: '2',
      notaryPaidRepairs: '0',
      notaryRepairs: '0',
      // the external exact payment, openLine2 and openTab2.
      sponsoredTx: '3',
      sponsorSpendMicroCcd: String(4_000 + 40_000 + 10_000),
      paidCallsPerSponsoredTx: null,
    });
    // The CI line's openLine is in ours' sponsored transactions and spend, and reported as CI's part.
    expect(m.ci).toEqual({ sellers: '0', sponsoredTx: '1', sponsorSpendMicroCcd: '10000', notaryPaidRepairs: '0', notaryRepairs: '0' });
    expect(m.paidCallsSource).toBeNull();
  });

  it('counts an admin resolution (DefaultCured then FlagCleared in one transaction) apart from cures', async () => {
    // resolveDefault on the external line's tab 2, after a human review.
    const resolve = 'ee'.repeat(32);
    for (const [index, kind, data] of [
      [0, 'DefaultCured', { tabId: '2' }],
      [1, 'FlagCleared', { evidenceHash: 'ff'.repeat(32) }],
    ] as const) {
      await sql.query(
        `INSERT INTO events (source, block_height, block_hash, tx_hash, tx_index, event_index, at_ms, tag, kind, data, raw_hex, origin, tab_id, standing_keys)
         VALUES ('bureau', 999999999, $1, $2, 0, $3, $4, 0, $5, $6, '00', 'chain', 2, '{}')`,
        ['dd'.repeat(32), resolve, index, NOW, kind, JSON.stringify(data)],
      );
    }
    const m = metricsSummarySchema.parse(await metricsSummary(sql, CFG, null, NOW));
    expect(m.external).toMatchObject({ defaults: '1', cures: '1', resolutions: '1' });
    expect(m.ours).toMatchObject({ cures: '0', resolutions: '0' });
  });

  it('reports the part of the by-account metrics CI accounts account for', async () => {
    // The nightly run's tab on its CI line: openTab and two settlements, sponsored, sent by CI_WALLET.
    const ci = await newDb();
    await followAll(await worldFollower(ci.sql, buildWorld({ ciTab: true })));
    // A CI seller agent, and a badge repair CI_WALLET paid Notary (a sponsored transfer).
    await ci.sql.query(`INSERT INTO sellers (token, owner, view, as_of_height) VALUES (1311, $1, '{}'::jsonb, 0)`, [CI_SELLER_OWNER]);
    await ci.sql.query(
      `INSERT INTO txs (hash, block_height, block_hash, tx_index, at_ms, kind, sender, sponsor, cost_micro_ccd, sponsor_cost_micro_ccd, cost_eur_micro, entrypoint, transfer_to, detail)
       VALUES ($1, 5000, $2, 0, 0, 'transfer', $3, $4, 0, 5000, 2500, NULL, $5, '{}'::jsonb)`,
      [txHash('ci repair'), 'ef'.repeat(32), CI_WALLET, SPONSOR, W_NOTARY],
    );
    const cfg: MetricsConfig = { ...CFG, team: [...CFG.team, CI_SELLER_OWNER], ci: [...CFG.ci, CI_SELLER_OWNER] };
    const m = metricsSummarySchema.parse(await metricsSummary(ci.sql, cfg, null, NOW));
    expect(m.ci).toEqual({
      sellers: '1',
      // ciLine, ciOpenTab, ciSettle0, ciSettle1 and the repair.
      sponsoredTx: '5',
      sponsorSpendMicroCcd: String(10_000 + 70_000 + 900_000 + 800_000 + 5_000),
      notaryPaidRepairs: '1',
      notaryRepairs: '0',
    });
    // CI's part is inside ours: the by-account metrics count it there, the by-line ones leave it out.
    expect(m.ours.sellers).toBe('2');
    expect(m.ours.sponsoredTx).toBe(String(6 + 4));
    expect(m.ours.notaryPaidRepairs).toBe('2');
    expect([m.ours.lines, m.ours.tabs, m.ours.settledCycles]).toEqual(['1', '1', '2']);
    // The exact line counts every sponsored transfer, and says how many CI accounts sent.
    expect((await ledger(ci.sql, cfg)).exact.basis).toBe('Mean fee of 3 sponsored exact-payment transfers (1 of them sent by CI accounts); each paid call is one transaction.');
    await ci.close();
  });

  it('treats an unknown team as all external', async () => {
    const m = await metricsSummary(sql, { ...CFG, team: [] }, null, NOW);
    expect(m.ours.lines).toBe('0');
    // CI lines stay excluded whoever owns them.
    expect(m.external.lines).toBe('2');
    expect(m.external.sponsoredTx).toBe('9');
  });

  it('takes paid calls per sponsored transaction from the facilitator only, never from the restarting tab-gate counters', async () => {
    const fac = await metricsSummary(sql, CFG, { facilitatorPaidCalls: 400n, facilitatorTransactions: 3n, gatePaidCalls: 999n, scrapedAt: NOW }, NOW);
    expect(fac.ours.paidCallsPerSponsoredTx).toBe('133.33');
    expect(fac.external.paidCallsPerSponsoredTx).toBeNull();
    expect(fac.paidCallsSource).toBe('facilitator');
    const gates = await metricsSummary(sql, CFG, { facilitatorPaidCalls: null, facilitatorTransactions: null, gatePaidCalls: 600n, scrapedAt: NOW }, NOW);
    expect(gates.ours.paidCallsPerSponsoredTx).toBeNull();
    expect(gates.paidCallsSource).toBeNull();
    const zero = await metricsSummary(sql, CFG, { facilitatorPaidCalls: 5n, facilitatorTransactions: 0n, gatePaidCalls: null, scrapedAt: NOW }, NOW);
    expect(zero.ours.paidCallsPerSponsoredTx).toBeNull();
    expect(zero.paidCallsSource).toBeNull();
  });

  it('is all zero on an empty database', async () => {
    const empty = await newDb();
    const m = await metricsSummary(empty.sql, CFG, null, NOW);
    expect(Object.values(m.ours).every((v) => v === '0' || v === null)).toBe(true);
    expect(Object.values(m.ci ?? {}).every((v) => v === '0')).toBe(true);
    await empty.close();
  });
});

describe('completed Notary repairs', () => {
  const SCOUT_TOKEN = 9;
  let repair: { height: number; index: number; atMs: number };

  beforeEach(async () => {
    const row = (await sql.query<{ h: string; i: number; at: string }>(`SELECT block_height::text AS h, tx_index AS i, at_ms::text AS at FROM txs WHERE hash = $1`, [txHash('repair')]))[0];
    if (row === undefined) throw new Error('the world has no repair payment');
    repair = { height: Number(row.h), index: row.i, atMs: Number(row.at) };
  });

  async function agent(token: number, owner: string, wallet: string | null): Promise<void> {
    await sql.query(`INSERT INTO agents (token, owner, agent_wallet, status, registered_at_ms, updated_at_ms) VALUES ($1, $2, $3, 'Active', 0, 0)`, [token, owner, wallet]);
  }

  /** A CIS-8004 URIUpdated of `token` (setAgentURI) at `height`, transaction `index`. */
  async function uriUpdated(token: number, height: number, index: number | null, atMs: number): Promise<void> {
    await sql.query(
      `INSERT INTO events (source, block_height, block_hash, tx_hash, tx_index, event_index, at_ms, tag, kind, data, raw_hex, origin, token)
       VALUES ('cis8004', $1, $2, $3, $4, 0, $5, 241, 'URIUpdated', '{}'::jsonb, '', 'chain', $6)`,
      [height, 'ab'.repeat(32), txHash(`setAgentURI ${token} ${height} ${index}`), index, atMs, token],
    );
  }

  async function badge(token: number, source: 'local' | 'hosted', valid: boolean, checkedAtMs: number): Promise<void> {
    await sql.query(`INSERT INTO badges (token, source, valid, reasons, checked_at_ms) VALUES ($1, $2, $3, '[]'::jsonb, $4)`, [token, source, valid, checkedAtMs]);
  }

  const counted = async (): Promise<[string, string]> => {
    const m = await metricsSummary(sql, CFG, null, NOW);
    return [m.ours.notaryPaidRepairs, m.ours.notaryRepairs];
  };

  it('counts a paid repair once the payer’s agent is re-pinned and its badge then checks valid', async () => {
    await agent(SCOUT_TOKEN, O2, W_SCOUT);
    expect(await counted()).toEqual(['1', '0']);
    await uriUpdated(SCOUT_TOKEN, repair.height + 1, 0, repair.atMs + 1_000);
    expect(await counted()).toEqual(['1', '0']);
    await badge(SCOUT_TOKEN, 'local', true, repair.atMs + 2_000);
    expect(await counted()).toEqual(['1', '1']);
    // The external side paid no repair, and the split stays by payer.
    expect((await metricsSummary(sql, CFG, null, NOW)).external.notaryRepairs).toBe('0');
  });

  it('also links a repair paid from the agent’s owner account', async () => {
    await agent(SCOUT_TOKEN, W_SCOUT, null);
    await uriUpdated(SCOUT_TOKEN, repair.height, repair.index + 1, repair.atMs);
    await badge(SCOUT_TOKEN, 'local', true, repair.atMs);
    expect(await counted()).toEqual(['1', '1']);
  });

  it('needs the URI change after the payment, and the valid check after the latest URI change', async () => {
    await agent(SCOUT_TOKEN, O2, W_SCOUT);
    await badge(SCOUT_TOKEN, 'local', true, repair.atMs + 10_000);
    // Before the payment, or in its block without a known transaction index: not a repair's re-pin.
    await uriUpdated(SCOUT_TOKEN, repair.height - 1, 0, repair.atMs - 1_000);
    await uriUpdated(SCOUT_TOKEN, repair.height, null, repair.atMs);
    expect(await counted()).toEqual(['1', '0']);
    // After it, but the agent's URI changed again after its last badge check.
    await uriUpdated(SCOUT_TOKEN, repair.height + 1, 0, repair.atMs + 5_000);
    await uriUpdated(SCOUT_TOKEN, repair.height + 2, 0, repair.atMs + 20_000);
    expect(await counted()).toEqual(['1', '0']);
    await sql.query(`UPDATE badges SET checked_at_ms = $1 WHERE token = $2`, [repair.atMs + 20_000, SCOUT_TOKEN]);
    expect(await counted()).toEqual(['1', '1']);
  });

  it('takes the local verdict over the hosted one, and ignores agents the payer does not control', async () => {
    await agent(SCOUT_TOKEN, O2, W_SCOUT);
    await uriUpdated(SCOUT_TOKEN, repair.height + 1, 0, repair.atMs + 1_000);
    await badge(SCOUT_TOKEN, 'hosted', true, repair.atMs + 2_000);
    await badge(SCOUT_TOKEN, 'local', false, repair.atMs + 2_000);
    expect(await counted()).toEqual(['1', '0']);
    await agent(50, EXT_OWNER, addr('another wallet'));
    await uriUpdated(50, repair.height + 1, 1, repair.atMs + 1_000);
    await badge(50, 'local', true, repair.atMs + 2_000);
    expect(await counted()).toEqual(['1', '0']);
  });

  it('counts nothing without Notary’s wallet', async () => {
    await agent(SCOUT_TOKEN, O2, W_SCOUT);
    await uriUpdated(SCOUT_TOKEN, repair.height + 1, 0, repair.atMs + 1_000);
    await badge(SCOUT_TOKEN, 'local', true, repair.atMs + 2_000);
    const m = await metricsSummary(sql, { ...CFG, notaryWallet: null }, null, NOW);
    expect([m.ours.notaryPaidRepairs, m.ours.notaryRepairs]).toEqual(['0', '0']);
  });
});

describe('ledger', () => {
  it('computes the three lines from measured fees and proven calls only', async () => {
    const l = await ledger(sql, CFG);
    // Exact: mean of the two sponsored transfers (6 000 and 4 000 microCCD) at 2 CCD/EUR.
    expect(l.exact).toEqual({
      perCallEurMicro: '2500',
      basis: 'Mean fee of 2 sponsored exact-payment transfers (0 of them sent by CI accounts); each paid call is one transaction.',
      txHashes: [txHash('externalExact'), txHash('repair')],
      txCount: '2',
    });
    // Steady state: settle1 (20 000 microCCD = 10 000 microEUR) proved 3 calls.
    expect(l.steadyStateTab.perCallEurMicro).toBe(roundDiv(10_000n, 3n).toString());
    expect(l.steadyStateTab.txHashes).toEqual([txHash('settle1')]);
    expect(l.steadyStateTab.txCount).toBe('1');
    // First cycle all-in: tab 1 = openLine 40 000 + openTab 30 000 + settle0 50 000 microCCD over 3 calls;
    // tab 2 = openLine2 40 000 + openTab2 10 000 + cure 10 000 microCCD over 4 calls.
    expect(l.firstCycleAllIn.perCallEurMicro).toBe(roundDiv(60_000n + 30_000n, 7n).toString());
    expect(l.firstCycleAllIn.txHashes.sort()).toEqual(
      [txHash('settle0'), txHash('openTab'), txHash('openLine'), txHash('cure'), txHash('openTab2'), txHash('openLine2')].sort(),
    );
    expect(l.firstCycleAllIn.txCount).toBe('6');
    // Every line lists each transaction its figure is computed from.
    for (const line of [l.exact, l.steadyStateTab, l.firstCycleAllIn]) expect(String(line.txHashes.length)).toBe(line.txCount);
  });

  it('lists every transaction of a line up to the schema cap, newest first, and counts them all', async () => {
    const many = await newDb();
    await followAll(await worldFollower(many.sql, buildWorld()));
    // 18 more sponsored exact payments (past the 10 an earlier indexer listed), then 85 more (past the cap).
    const pay = async (from: number, to: number): Promise<void> => {
      for (let i = from; i < to; i++) {
        await many.sql.query(
          `INSERT INTO txs (hash, block_height, block_hash, tx_index, at_ms, kind, sender, sponsor, cost_micro_ccd, sponsor_cost_micro_ccd, cost_eur_micro, entrypoint, transfer_to, detail)
           VALUES ($1, $2, $3, 0, 0, 'transfer', $4, $5, 0, 2000, 1000, NULL, $6, '{}'::jsonb)`,
          [txHash(`exact ${i}`), String(10_000 + i), 'ef'.repeat(32), EXT_OWNER, SPONSOR, W_NOTARY],
        );
      }
    };
    await pay(0, 18);
    const l = ledgerSchema.parse(await ledger(many.sql, CFG));
    expect(l.exact.txCount).toBe('20');
    expect(l.exact.txHashes).toHaveLength(20);
    expect(l.exact.txHashes.slice(0, 2)).toEqual([txHash('exact 17'), txHash('exact 16')]);
    expect(l.exact.txHashes.slice(-2)).toEqual([txHash('externalExact'), txHash('repair')]);
    await pay(18, 103);
    const capped = ledgerSchema.parse(await ledger(many.sql, CFG));
    expect(capped.exact.txCount).toBe('105');
    expect(capped.exact.txHashes).toHaveLength(LEDGER_HASHES);
    expect(capped.exact.txHashes[0]).toBe(txHash('exact 102'));
    expect(capped.exact.txHashes).not.toContain(txHash('repair'));
    // (6 000 + 4 000 + 103 × 2 000 microCCD) at 2 CCD/EUR over 105 payments.
    expect(capped.exact.perCallEurMicro).toBe(roundDiv(5_000n + 103n * 1_000n, 105n).toString());
    await many.close();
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
    expect(m.ours.settledCalls).toBe('6');
    await ci.close();
  });

  it('reads the ledger from one snapshot, read-only', async () => {
    expect(await ledgerSnapshot(sql, CFG)).toEqual(await ledger(sql, CFG));
    const statements: string[] = [];
    const spy: Sql = {
      ...sql,
      transaction: (fn) => sql.transaction((q) => fn({ query: (text, params) => (statements.push(text), q.query(text, params)) })),
    };
    await ledgerSnapshot(spy, CFG);
    expect(statements[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    expect(statements.length).toBeGreaterThan(4);
  });

  it('is null with a reason when nothing has been measured', async () => {
    const empty = await newDb();
    const l = await ledger(empty.sql, CFG);
    for (const line of [l.exact, l.steadyStateTab, l.firstCycleAllIn]) {
      expect(line.perCallEurMicro).toBeNull();
      expect(line.txHashes).toEqual([]);
      expect(line.txCount).toBe('0');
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
