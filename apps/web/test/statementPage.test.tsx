// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/lib/http.js';
import { type FakeServices, fakeServices, OWNER } from './fakes.js';
import { renderAt } from './render.js';
import { statementLine, statementTabs, tx } from './statementWorld.js';

function services(): FakeServices {
  const s = fakeServices();
  s.indexer.lines.set('3', statementLine());
  for (const [id, record] of Object.entries(statementTabs())) s.indexer.tabs.set(id, record);
  return s;
}

const tabSection = (id: string): HTMLElement => screen.getByRole('region', { name: new RegExp(`^Tab ${id}\\b`) });
const explorer = (hash: string): string => `https://ccdexplorer.io/testnet/transaction/${hash}`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('/statement/:lineId', () => {
  it('shows the line: owner, buyer agent, limits, status, opening and expiry', async () => {
    renderAt('/statement/3', services());
    const line = await screen.findByRole('region', { name: 'Line 3' });
    expect(document.title).toBe('Statement of line 3 · OpenTab');
    const facts = within(line);
    expect(line.querySelector(`a[href="https://ccdexplorer.io/testnet/account/${OWNER}"]`)?.textContent).toContain(OWNER);
    expect(facts.getByText('Scout (agent 1492)')).toBeTruthy();
    expect(facts.getByText('100 CCD')).toBeTruthy();
    expect(facts.getByText('Active')).toBeTruthy();
    expect(facts.getByText(/^2026-11-25 13:08 UTC/).querySelector('a')?.getAttribute('href')).toBe(explorer(tx(0x10)));
    expect(facts.getByText('2026-12-25 05:23 UTC')).toBeTruthy();
    expect(line.querySelector(`a[href="/standing/${OWNER}"]`)?.textContent).toBe(OWNER);
  });

  it('shows each tab: seller, limit, cycle length, status, and every settlement with its transaction', async () => {
    renderAt('/statement/3', services());
    await screen.findByRole('region', { name: 'Line 3' });
    const tab33 = tabSection('33');
    expect(within(tab33).getByRole('heading', { level: 2 }).textContent).toBe('Tab 33 with Meter (agent 1494)');
    expect(within(tab33).getByText('20 CCD')).toBeTruthy();
    expect(within(tab33).getByText('30 minutes')).toBeTruthy();
    const rows = within(tab33).getAllByRole('row').slice(1, -1);
    expect(rows.map((r) => [...r.querySelectorAll('td')].slice(0, 5).map((c) => c.textContent))).toEqual([
      ['2026-11-25 15:30 UTC', 'Settled (1298 calls)', '0', '6.49 CCD', 'late'],
      ['2026-11-25 16:57 UTC', 'Settled (1299 calls)', '3', '6.495 CCD', 'on time'],
    ]);
    expect(rows[0]?.querySelector('a')?.getAttribute('href')).toBe(explorer(tx(0x31)));
    expect(within(tab33).getByText('12.985 CCD', { selector: 'tfoot td' })).toBeTruthy();
    expect(screen.getByTestId('tab-check-33').textContent).toBe('✓ The settlements listed add up to the bureau’s settled total for this tab, 12.985 CCD.');

    const tab32 = tabSection('32');
    expect(within(tab32).getByText('Closed', { selector: 'dd' })).toBeTruthy();
    expect(within(tab32).getByText('Closed', { selector: 'td' })).toBeTruthy();
  });

  it('shows defaults, a cure by payment and a resolution after review', async () => {
    renderAt('/statement/3', services());
    await screen.findByRole('region', { name: 'Line 3' });
    const tab35 = tabSection('35');
    expect(within(tab35).getByRole('heading', { level: 2 }).textContent).toBe('Tab 35 with Notary (agent 1495)');
    const events = within(tab35)
      .getAllByRole('row')
      .slice(1, -1)
      .map((r) => r.querySelectorAll('td')[1]?.textContent);
    expect(events).toEqual([
      'Default reported (4 vouchers)',
      'Settled (2 calls)',
      'Default cured by the settlement above',
      'Default reported (3 vouchers)',
      'Default resolved without payment after a human review (resolveDefault)',
    ]);
  });

  it('shows the check only when every tab’s settlements add up to the bureau’s settled total', async () => {
    renderAt('/statement/3', services());
    const check = await screen.findByTestId('reconciliation');
    expect(check.className).toBe('status-ok');
    expect(check.textContent).toBe(
      '✓ Totals match the bureau’s settled totals: 4 settlements listed, 32.993 CCD in all, the sum of the settled totals tab_bureau reports for the line’s 3 tabs.',
    );
    expect(screen.getByText('4 (2 on time, 2 late)')).toBeTruthy();
  });

  it('counts an on-time settlement the seller did not acknowledge apart, as the standing record does', async () => {
    const s = services();
    const tab = statementTabs()['32'];
    s.indexer.tabs.set('32', { ...tab, events: tab.events.map((e) => (e.kind === 'TabSettled' ? { ...e, data: { ...e.data, acked: 'false' } } : e)) });
    renderAt('/statement/3', s);
    await screen.findByTestId('reconciliation');
    expect(screen.getByText('4 (1 on time, 1 on time without the seller’s acknowledgement, 2 late)')).toBeTruthy();
    expect(within(tabSection('32')).getByText('on time, not acknowledged by the seller')).toBeTruthy();
  });

  it('says where the totals do not match, and shows no check', async () => {
    const s = services();
    const tab = statementTabs()['33'];
    s.indexer.tabs.set('33', { ...tab, view: { ...tab.view, settledTotal: '13000000' } });
    renderAt('/statement/3', s);
    const check = await screen.findByTestId('reconciliation');
    expect(check.className).toBe('status-bad');
    expect(check.textContent).toContain('✗ Totals do not match the bureau’s settled totals:');
    expect(check.textContent).toContain('the settlements listed for tab 33 add up to 12.985 CCD; the bureau’s settled total is 13 CCD');
    expect(screen.queryByText(/^✓ Totals match/)).toBeNull();
    expect(screen.getByTestId('tab-check-33').textContent).toBe('✗ The settlements listed add up to 12.985 CCD; the bureau’s settled total for this tab is 13 CCD.');
  });

  it('does not claim the totals when a tab cannot be read or the line’s events are cut short', async () => {
    const s = services();
    s.indexer.tabs.delete('35');
    const line = statementLine();
    s.indexer.lines.set('3', { ...line, events: line.events.slice(1) });
    renderAt('/statement/3', s);
    const check = await screen.findByTestId('reconciliation');
    expect(check.className).toBe('status-warn');
    expect([...check.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'the indexer returned only the line’s latest events, so tabs opened before them are not listed',
      'tab 35 could not be read',
    ]);
    expect(within(tabSection('35')).getByText('Not found.')).toBeTruthy();
  });

  it('reads the tabs that failed again, on request', async () => {
    const s = services();
    s.indexer.tabs.delete('35');
    renderAt('/statement/3', s);
    expect((await screen.findByTestId('reconciliation')).className).toBe('status-warn');
    s.indexer.tabs.set('35', statementTabs()['35']);
    fireEvent.click(screen.getByRole('button', { name: 'Read tab 35 again' }));
    await waitFor(() => expect(screen.getByTestId('reconciliation').className).toBe('status-ok'));
    expect(screen.queryByRole('button', { name: /again$/ })).toBeNull();
    expect(screen.getByTestId('tab-check-35').className).toBe('status-ok');
  });

  it('gives each tab the verify kit command, and the same check without the indexer', async () => {
    renderAt('/statement/3', services());
    await screen.findByRole('region', { name: 'Line 3' });
    expect(screen.getByLabelText('Command to check tab 33').textContent).toBe(
      'OPENTAB_INDEXER_URL=https://indexer.opentab.example npx @useopentab/cli verify tab 33',
    );
    expect(screen.getByLabelText('Command to check tab 33 without the indexer').textContent).toBe(
      `npx @useopentab/cli verify tab 33 --tx ${tx(0x30)} \\\n  --settlement ${tx(0x31)} \\\n  --settlement ${tx(0x32)}`,
    );
  });

  it('downloads the settlements as CSV, made in the browser', async () => {
    const blobs: Blob[] = [];
    const created = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      blobs.push(b as Blob);
      return 'blob:statement';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(`${this.download} ${this.href}`);
    });
    const s = services();
    renderAt('/statement/3', s);
    fireEvent.click(await screen.findByRole('button', { name: 'Download CSV' }));
    expect(created).toHaveBeenCalledTimes(1);
    expect(names).toEqual(['opentab-line-3-statement.csv blob:statement']);
    expect(blobs[0]?.type).toBe('text/csv;charset=utf-8');
    const text = await blobs[0]?.text();
    expect(text?.split('\r\n')).toEqual([
      'line,tab,seller,cycle,amount_ccd,on_time,tx_hash,block_time,acked,calls',
      `3,32,1494,0,20,true,${tx(0x21)},2026-11-25T14:03:22.000Z,true,20`,
      `3,33,1494,0,6.49,false,${tx(0x31)},2026-11-25T15:30:10.000Z,true,1298`,
      `3,33,1494,3,6.495,true,${tx(0x32)},2026-11-25T16:57:26.000Z,true,1299`,
      `3,35,1495,3,0.008,false,${tx(0x52)},2026-11-26T09:10:00.000Z,true,2`,
      '',
    ]);
  });

  it('says so for a line without tabs, and a line id that is not one', async () => {
    const s = services();
    const line = statementLine();
    s.indexer.lines.set('4', { view: { ...line.view, lineId: '4', openTabs: [] }, events: line.events.slice(0, 1) });
    renderAt('/statement/4', s);
    await screen.findByText('No tab has been opened on this line.');
    expect((screen.getByRole('button', { name: 'Download CSV' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('reconciliation')).toBeNull();

    renderAt('/statement/abc', services());
    await screen.findByText('That is not a line id: a line id is a whole number.');
  });

  it('shows an indexer error with a retry', async () => {
    const s = services();
    s.indexer.failAll = new ApiError(503, 'chain_unavailable', 'down');
    renderAt('/statement/3', s);
    await screen.findByRole('button', { name: 'Try again' });
    s.indexer.failAll = null;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByTestId('reconciliation')).toBeTruthy());
  });
});
