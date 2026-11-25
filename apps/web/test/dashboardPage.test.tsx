// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Metrics, MetricsLedger } from '../src/api/indexer.js';
import { ApiError } from '../src/lib/http.js';
import { measuredRatio } from '../src/pages/DashboardPage.js';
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

const unmeasured: MetricsLedger = {
  exact: { perCallEurMicro: null, basis: '', txHashes: [] },
  steadyStateTab: { perCallEurMicro: null, basis: '', txHashes: [] },
  firstCycleAllIn: { perCallEurMicro: null, basis: '', txHashes: [] },
};

function services(ours: Metrics, external: Metrics, ledger: MetricsLedger) {
  const s = fakeServices();
  s.indexer.summary = { ours, external, generatedAt: '2026-11-19T12:00:00Z' };
  s.indexer.ledger = ledger;
  return s;
}

describe('/dashboard', () => {
  it('says "not measured yet" for every null and never invents a number', async () => {
    renderAt('/dashboard', services(empty, empty, unmeasured));
    await screen.findByText('Measured € ledger, per paid call');
    for (const id of ['kpi-calls-ours', 'kpi-calls-external', 'kpi-registry-ours', 'kpi-registry-external']) {
      expect(screen.getByTestId(id).textContent).toBe('not measured yet');
    }
    expect(screen.getByTestId('ours-paidCallsPerSponsoredTx').textContent).toBe('not measured yet');
    expect(screen.getByTestId('kpi-summary').textContent).toContain('not measured yet');
    expect(screen.getByTestId('kpi-summary').textContent).not.toMatch(/\d+×/);
    expect(screen.getAllByText('not measured yet').length).toBeGreaterThanOrEqual(4 + 2 + 1 + 9);
    expect(screen.queryAllByText(/^€\d/)).toHaveLength(0);
  });

  it('shows measured values, the ledger and the derived ratio', async () => {
    const ours: Metrics = {
      ...empty,
      sellers: '2',
      settledMicroCcd: '12500000',
      settledCalls: '3573',
      notaryPaidRepairs: '2',
      notaryRepairs: '1',
      paidCallsPerSponsoredTx: '400',
      registryChecksPerCall: '0.5',
    };
    const external: Metrics = { ...empty, sellers: '1234' };
    const ledger: MetricsLedger = {
      exact: { perCallEurMicro: '40000', basis: 'median fee of 12 sponsored transfers', txHashes: ['ab'.repeat(32)] },
      steadyStateTab: { perCallEurMicro: '100', basis: 'one settleTab over 400 calls', txHashes: ['cd'.repeat(32)] },
      firstCycleAllIn: { perCallEurMicro: null, basis: '', txHashes: [] },
    };
    renderAt('/dashboard', services(ours, external, ledger));
    await screen.findByText('Measured € ledger, per paid call');
    expect(screen.getByTestId('ours-sellers').textContent).toBe('2');
    expect(screen.getByTestId('external-sellers').textContent).toBe('1,234');
    expect(screen.getByTestId('ours-settledMicroCcd').textContent).toBe('12.5 CCD');
    expect(screen.getByTestId('ours-settledCalls').textContent).toBe('3,573');
    expect(screen.getByTestId('ours-notaryPaidRepairs').textContent).toBe('2');
    expect(screen.getByTestId('ours-notaryRepairs').textContent).toBe('1');
    expect(screen.getByText('Badge repairs paid to Notary')).toBeTruthy();
    expect(screen.getByText('Badge repairs completed (re-pinned, badge valid)')).toBeTruthy();
    expect(screen.getByTestId('repairs-note').textContent).toContain('setAgentURI');
    expect(screen.getByTestId('kpi-calls-ours').textContent).toBe('400');
    expect(screen.getByTestId('kpi-registry-ours').textContent).toBe('0.5');
    expect(screen.getByText('€0.04')).toBeTruthy();
    expect(screen.getByText('€0.0001')).toBeTruthy();
    expect(screen.getByText('median fee of 12 sponsored transfers')).toBeTruthy();
    expect(screen.getByTestId('kpi-summary').textContent).toBe(
      'One settlement per 400 paid calls; sponsor € per call down 400.0× against exact payments (measured).',
    );
    const link = screen.getAllByRole('link').find((a) => a.getAttribute('href')?.endsWith('ab'.repeat(32)));
    expect(link?.getAttribute('href')).toBe(`https://ccdexplorer.io/testnet/transaction/${'ab'.repeat(32)}`);
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('reads an indexer deployed before settledCalls and notaryPaidRepairs: "not measured yet", never zero', async () => {
    const { settledCalls: _calls, notaryPaidRepairs: _paid, ...older } = empty;
    renderAt('/dashboard', services(older, older, unmeasured));
    await screen.findByText('Measured € ledger, per paid call');
    for (const id of ['ours-settledCalls', 'external-settledCalls', 'ours-notaryPaidRepairs', 'external-notaryPaidRepairs']) {
      expect(screen.getByTestId(id).textContent, id).toBe('not measured yet');
    }
    expect(screen.getByTestId('ours-notaryRepairs').textContent).toBe('0');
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

describe('measuredRatio', () => {
  it('divides only measured, non-zero values', () => {
    expect(measuredRatio('40000', '100')).toBe('400.0');
    expect(measuredRatio(null, '100')).toBeNull();
    expect(measuredRatio('1', '0')).toBeNull();
    expect(measuredRatio('1', null)).toBeNull();
  });
});
