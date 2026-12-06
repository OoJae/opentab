// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CiShare, Metrics, MetricsLedger, MetricsSummary } from '../src/api/indexer.js';
import { ApiError } from '../src/lib/http.js';
import { LEDGER_ROWS, measuredRatio, paidCallsLabel, paidCallsNote, ROWS } from '../src/pages/DashboardPage.js';
import { fakeServices } from './fakes.js';
import { renderAt } from './render.js';

const empty: Metrics = {
  sellers: '0',
  buyers: '0',
  lines: '0',
  tabs: '0',
  settledCycles: '0',
  settledMicroCcd: '0',
  settledCalls: '0',
  defaults: '0',
  cures: '0',
  vouchersReported: '0',
  notaryPaidRepairs: '0',
  notaryRepairs: '0',
  sponsoredTx: '0',
  sponsorSpendMicroCcd: '0',
  paidCallsPerSponsoredTx: null,
};

const noCi: CiShare = { sellers: '0', sponsoredTx: '0', sponsorSpendMicroCcd: '0', notaryPaidRepairs: '0', notaryRepairs: '0' };

const unmeasured: MetricsLedger = {
  exact: { perCallEurMicro: null, basis: '', txHashes: [] },
  steadyStateTab: { perCallEurMicro: null, basis: '', txHashes: [] },
  firstCycleAllIn: { perCallEurMicro: null, basis: '', txHashes: [] },
};

function services(ours: Metrics, external: Metrics, ledger: MetricsLedger, extra: Pick<MetricsSummary, 'ci' | 'paidCallsSource'> = { ci: noCi, paidCallsSource: null }) {
  const s = fakeServices();
  s.indexer.summary = { ours, external, ...extra, generatedAt: '2026-11-19T12:00:00Z' };
  s.indexer.ledger = ledger;
  return s;
}

/** The live figures of 26 Nov 2026 (index.useopentab.com), with a CI share the indexer will report. */
const live: Metrics = {
  ...empty,
  sellers: '5',
  buyers: '2',
  lines: '2',
  tabs: '4',
  settledCycles: '10',
  settledMicroCcd: '60865000',
  settledCalls: '6201',
  defaults: '1',
  cures: '1',
  vouchersReported: '1',
  notaryPaidRepairs: '1',
  notaryRepairs: '1',
  sponsoredTx: '142',
  sponsorSpendMicroCcd: '4234186046',
  paidCallsPerSponsoredTx: '364.82',
};
const liveLedger: MetricsLedger = {
  exact: { perCallEurMicro: '12700', basis: 'Mean fee of 16 sponsored exact-payment transfers (16 of them sent by CI accounts); each paid call is one transaction.', txHashes: ['ab'.repeat(32)] },
  steadyStateTab: { perCallEurMicro: '104', basis: 'one settleTab over 4875 calls', txHashes: ['cd'.repeat(32)] },
  firstCycleAllIn: { perCallEurMicro: null, basis: '', txHashes: [] },
};

describe('/dashboard', () => {
  it('says "not measured yet" for every null and never invents a number', async () => {
    renderAt('/dashboard', services(empty, empty, unmeasured));
    await screen.findByText('Measured € ledger, per paid call');
    for (const id of ['kpi-per-settlement-ours', 'kpi-per-settlement-external', 'kpi-calls-ours']) {
      expect(screen.getByTestId(id).textContent, id).toBe('not measured yet');
    }
    // The indexer does not publish registry checks per call, so there is no tile for it.
    expect(screen.queryByTestId('kpi-registry-ours')).toBeNull();
    expect(screen.queryByText(/Registry checks per paid call/)).toBeNull();
    expect(screen.getByTestId('kpi-summary').textContent).toBe('Paid calls per settlement: not measured yet. Fee per paid call against exact payments: not measured yet.');
    expect(screen.getByTestId('kpi-summary').textContent).not.toMatch(/\d+×/);
    expect(screen.queryAllByText(/^€\d/)).toHaveLength(0);
  });

  it('says one settlement per paid calls from the settlement figures, and labels the facilitator’s ratio as per transaction it put on chain', async () => {
    const ci: CiShare = { sellers: '3', sponsoredTx: '120', sponsorSpendMicroCcd: '3500000000', notaryPaidRepairs: '1', notaryRepairs: '1' };
    renderAt('/dashboard', services(live, empty, liveLedger, { ci, paidCallsSource: 'facilitator' }));
    await screen.findByText('Measured € ledger, per paid call');
    // 6,201 calls proven by close vouchers over 10 settlements: not the facilitator's 364.82.
    expect(screen.getByTestId('kpi-per-settlement-ours').textContent).toBe('620.1');
    expect(screen.getByText('Paid calls per settlement (ours, CI lines left out)')).toBeTruthy();
    expect(screen.getByTestId('kpi-calls-ours').textContent).toBe('364.82');
    expect(screen.getByText('Paid calls per transaction the facilitator put on chain (all buyers)')).toBeTruthy();
    expect(screen.getByTestId('kpi-summary').textContent).toBe(
      'One settlement per 620.1 paid calls on our tabs (CI lines left out). 364.82 paid calls per transaction the facilitator put on chain, which counts tab opens, closes and every other transaction it sponsored, not only settlements. Fee per paid call 122.1× lower on a steady-state tab than by exact payment (measured).',
    );
    expect(screen.getByTestId('kpi-summary').textContent).not.toMatch(/One settlement per 364/);
    expect(screen.getByTestId('kpi-note').textContent).toMatch(/^The facilitator’s ratio is the paid calls the hosted facilitator recorded .* It is not paid calls per settlement\./);
    // No external tile for a ratio the counters cannot split.
    expect(screen.queryByText(/per sponsored transaction \(external\)/)).toBeNull();
  });

  it('says what every row counts, which leave CI lines out, and CI’s part of the rest', async () => {
    const ci: CiShare = { sellers: '3', sponsoredTx: '120', sponsorSpendMicroCcd: '3500000000', notaryPaidRepairs: '1', notaryRepairs: '1' };
    renderAt('/dashboard', services(live, { ...empty, sellers: '1234' }, liveLedger, { ci, paidCallsSource: 'facilitator' }));
    await screen.findByText('Measured € ledger, per paid call');
    expect(screen.getByTestId('ours-sellers').textContent).toBe('5');
    expect(screen.getByTestId('ci-sellers').textContent).toBe('3');
    expect(screen.getByTestId('external-sellers').textContent).toBe('1,234');
    expect(screen.getByTestId('ours-sponsoredTx').textContent).toBe('142');
    expect(screen.getByTestId('ci-sponsoredTx').textContent).toBe('120');
    expect(screen.getByTestId('ci-sponsorSpendMicroCcd').textContent).toBe('3,500 CCD');
    expect(screen.getByTestId('ci-notaryPaidRepairs').textContent).toBe('1');
    expect(screen.getByTestId('ci-notaryRepairs').textContent).toBe('1');
    for (const key of ['buyers', 'lines', 'tabs', 'settledCycles', 'settledMicroCcd', 'settledCalls', 'defaults', 'cures', 'vouchersReported']) {
      expect(screen.getByTestId(`ci-${key}`).textContent, key).toBe('left out');
    }
    expect(screen.getByTestId('counts-sponsoredTx').textContent).toBe('every finalized transaction a team sponsor paid the fee of, of any kind, by sender');
    expect(screen.getByTestId('counts-sellers').textContent).toBe('tab_bureau sellers, by the seller’s owner account');
    expect(screen.getByTestId('counts-settledCalls').textContent).toBe('calls the settlements’ close vouchers proved, by line owner');
    expect(screen.getByTestId('ours-settledMicroCcd').textContent).toBe('60.865 CCD');
    expect(screen.getByTestId('ours-settledCalls').textContent).toBe('6,201');
    // The facilitator's ratio is not a split figure: it has no row in the split table.
    expect(screen.queryByTestId('ours-paidCallsPerSponsoredTx')).toBeNull();
    expect(screen.getByTestId('repairs-note').textContent).toContain('setAgentURI');
    // The lead says what is not from the chain, that CI is ours, and which figures leave it out.
    const lead = document.querySelector('.lead')?.textContent ?? '';
    expect(lead).toContain('except the paid calls per facilitator transaction, which come from the hosted facilitator’s own ledger');
    expect(lead).toContain('the hosted agents, the staged defaulter STAGED and the nightly CI run’s accounts');
    expect(lead).toContain('the line, tab, settlement and default figures leave those lines out');
    // "Of which CI" is by CI's own accounts: it does not claim every transaction of a CI run.
    expect(lead).toContain(
      'That part is what the accounts labelled CI_ in the provenance notes own, send or pay for; a transaction of a CI run sent by another team account counts as plain ours.',
    );
    expect(lead).not.toMatch(/Every figure comes from finalized testnet transactions/);
    expect(screen.getByRole('table', { name: /“Of which CI” is the part of ours the nightly CI run’s accounts account for/ })).toBeTruthy();
    expect(screen.getByRole('table', { name: /^Fee per paid call: the whole fee of each measured transaction/ })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Newest transactions' })).toBeTruthy();
  });

  it('shows the staged defaulter inside ours, labelled, with "of which STAGED" not reported by this indexer yet', async () => {
    renderAt('/dashboard', services(live, empty, liveLedger));
    await screen.findByText('Measured € ledger, per paid call');
    expect(screen.getByRole('columnheader', { name: 'Of which STAGED' })).toBeTruthy();
    for (const row of ROWS) expect(screen.getByTestId(`staged-${row.key}`).textContent, row.key).toBe('included, not reported');
    const note = screen.getByTestId('staged-note').textContent ?? '';
    expect(note).toContain('Ours includes the staged defaulter and its owner’s other agents: Lapse-1 (agent 1497), Lapse-2 (agent 1498), Lapse-3 (agent 1513)');
    expect(note).toContain('read every default and cure in ours as possibly staged');
    expect(screen.getByRole('table', { name: /“Of which STAGED” is the part the staged defaulter’s accounts account for/ })).toBeTruthy();
  });

  it('shows the STAGED share once the indexer reports it', async () => {
    const summary = { ci: noCi, paidCallsSource: null, staged: { defaults: '1', cures: '1', lines: '1', settledMicroCcd: '2000000' } } as Pick<MetricsSummary, 'ci' | 'paidCallsSource'>;
    renderAt('/dashboard', services(live, empty, liveLedger, summary));
    await screen.findByText('Measured € ledger, per paid call');
    expect(screen.getByTestId('staged-defaults').textContent).toBe('1');
    expect(screen.getByTestId('staged-cures').textContent).toBe('1');
    expect(screen.getByTestId('staged-settledMicroCcd').textContent).toBe('2 CCD');
    expect(screen.getByTestId('staged-sellers').textContent).toBe('included, not reported');
    expect(screen.getByTestId('staged-note').textContent).toContain('“Of which STAGED” is their share.');
  });

  it('says the exact-payment line counts CI’s transfers and the tab lines leave CI lines out', async () => {
    renderAt('/dashboard', services(live, empty, liveLedger, { ci: noCi, paidCallsSource: 'facilitator' }));
    await screen.findByText('Measured € ledger, per paid call');
    expect(screen.getByText('Every CCD transfer a team sponsor paid for, whoever sent it, so CI’s exact payments are included.')).toBeTruthy();
    expect(screen.getByText('Settlements after each tab’s first cycle; CI lines left out.')).toBeTruthy();
    // The first-cycle figure is openLine, openTab and the first settleTab only: the title must not claim the proof anchors.
    expect(screen.getByRole('rowheader', { name: /^First cycle: line, tab and the first settlement/ })).toBeTruthy();
    expect(
      screen.getByText('Each tab’s first settlement with its openTab, and its line’s openLine once. Not the identity proof’s CCDVRA and CCDVAA anchors the verifier sends before each line. CI lines left out.'),
    ).toBeTruthy();
    expect(screen.queryByText(/all-in|proof anchors and/)).toBeNull();
    expect(screen.getByText(/\(16 of them sent by CI accounts\)/)).toBeTruthy();
    expect(screen.getByText('€0.0127')).toBeTruthy();
    expect(screen.getByText('€0.000104')).toBeTruthy();
    const link = screen.getAllByRole('link').find((a) => a.getAttribute('href')?.endsWith('ab'.repeat(32)));
    expect(link?.getAttribute('href')).toBe(`https://ccdexplorer.io/testnet/transaction/${'ab'.repeat(32)}`);
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('labels a tab-gate ratio as such, and names both sources when an older indexer does not say which', async () => {
    renderAt('/dashboard', services({ ...live, paidCallsPerSponsoredTx: '43.67' }, empty, unmeasured, { ci: noCi, paidCallsSource: 'tabGates' }));
    await screen.findByText('Tab-gate paid calls per sponsored transaction (all buyers)');
    expect(screen.getByTestId('kpi-summary').textContent).toContain('43.67 tab-gate paid calls per sponsored transaction of any kind.');
    expect(screen.getByTestId('kpi-note').textContent).toMatch(/^The facilitator did not answer/);
  });

  it('reads an indexer deployed before the CI share, paid-calls source, settledCalls and notaryPaidRepairs', async () => {
    const { settledCalls: _calls, notaryPaidRepairs: _paid, ...older } = { ...empty, notaryRepairs: '1', paidCallsPerSponsoredTx: '364.82' };
    renderAt('/dashboard', services(older, older, unmeasured, {}));
    await screen.findByText('Measured € ledger, per paid call');
    for (const id of ['ours-settledCalls', 'external-settledCalls', 'ours-notaryPaidRepairs', 'external-notaryPaidRepairs', 'kpi-per-settlement-ours']) {
      expect(screen.getByTestId(id).textContent, id).toBe('not measured yet');
    }
    expect(screen.getByTestId('ours-notaryRepairs').textContent).toBe('1');
    // CI is in these figures, but this indexer does not report its part: never a zero.
    for (const key of ['sellers', 'sponsoredTx', 'sponsorSpendMicroCcd', 'notaryPaidRepairs', 'notaryRepairs']) {
      expect(screen.getByTestId(`ci-${key}`).textContent, key).toBe('included, not reported');
    }
    expect(screen.getByText('Paid calls per facilitator or sponsored transaction (all buyers)')).toBeTruthy();
    expect(screen.getByTestId('kpi-note').textContent).toContain('This indexer does not say which.');
  });

  it('shows indexer failures with a retry', async () => {
    const s = services(empty, empty, unmeasured);
    s.indexer.failAll = new ApiError(0, 'network_error', 'down');
    renderAt('/dashboard', s);
    await screen.findByText(/could not be reached/);
    s.indexer.failAll = null;
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    await screen.findByText('Measured € ledger, per paid call');
  });
});

describe('the dashboard’s labels', () => {
  it('give every split row what it counts, and CI’s treatment: by-account rows include CI, by-line rows leave it out', () => {
    const included = ROWS.filter((r) => r.ci.ci === 'included').map((r) => r.key);
    expect(included).toEqual(['sellers', 'notaryPaidRepairs', 'notaryRepairs', 'sponsoredTx', 'sponsorSpendMicroCcd']);
    for (const r of ROWS) {
      expect(r.counts.length, r.key).toBeGreaterThan(5);
      // A by-line figure says it is by line owner; a by-account one names the account it splits by.
      expect(r.counts, r.key).toMatch(r.ci.ci === 'excluded' ? /line owner|tab’s line/ : /owner account|by payer|by sender/);
    }
  });

  it('name in each ledger title only what the indexer’s figure sums', () => {
    const [, title = '', scope = ''] = LEDGER_ROWS.find(([key]) => key === 'firstCycleAllIn') ?? [];
    expect(title).toBe('First cycle: line, tab and the first settlement');
    // services/indexer firstCycleAllIn: openLine, openTab and the first settleTab fees, no anchor.
    expect(title).not.toMatch(/anchor|all-in/i);
    expect(scope).toContain('Not the identity proof’s CCDVRA and CCDVAA anchors');
  });

  it('never call the facilitator’s ratio paid calls per settlement', () => {
    for (const source of ['facilitator', 'tabGates', null, undefined] as const) {
      expect(paidCallsLabel(source)).not.toMatch(/settlement/i);
      expect(paidCallsNote(source)).toContain('It is not paid calls per settlement.');
    }
  });
});

describe('measuredRatio', () => {
  it('divides only measured, non-zero values', () => {
    expect(measuredRatio('40000', '100')).toBe('400.0');
    expect(measuredRatio('6201', '10')).toBe('620.1');
    expect(measuredRatio(null, '100')).toBeNull();
    expect(measuredRatio(undefined, '100')).toBeNull();
    expect(measuredRatio('1', '0')).toBeNull();
    expect(measuredRatio('1', null)).toBeNull();
  });
});
