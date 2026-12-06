// @vitest-environment jsdom
import { encodeCloseLineParams, toHex } from '@opentab/codec';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { LineRecord, TabRecord } from '../src/api/indexer.js';
import { ApiError } from '../src/lib/http.js';
import { BUREAU_INDEX, type FakeServices, fakeServices, OPEN_TX, OTHER, OWNER, SPONSOR, WalletError } from './fakes.js';
import { renderAt } from './render.js';
import { tabAndLine } from './tabAndLine.js';

const PATH = '/close/1';

function setup(change: { line?: (l: LineRecord['view']) => LineRecord['view']; tab?: (t: TabRecord['view']) => TabRecord['view'] } = {}): FakeServices {
  const services = fakeServices();
  const { tab, line } = tabAndLine('11'.repeat(32), '22'.repeat(32));
  services.indexer.lines.set('1', { ...line, view: change.line === undefined ? line.view : change.line(line.view) });
  services.indexer.tabs.set('3', { ...tab, view: change.tab === undefined ? tab.view : change.tab(tab.view) });
  services.indexer.txs.set(OPEN_TX, {
    hash: OPEN_TX,
    blockHeight: '124',
    at: '2026-11-19T12:01:00Z',
    sender: OWNER,
    sponsor: SPONSOR,
    costMicroCcd: '1000',
    costEurMicro: null,
    events: [{ contract: 'tab_bureau', kind: 'LineClosed', data: { lineId: '1', owner: OWNER } }],
    transfers: [],
  });
  return services;
}

const button = (name: RegExp): HTMLButtonElement => screen.getByRole('button', { name }) as HTMLButtonElement;

async function connect(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
  await screen.findByText(/^Connected:/);
}

describe('/close/:lineId', () => {
  it('shows the line, its open tabs and what closing does before any prompt', async () => {
    const services = setup();
    renderAt(PATH, services);
    await screen.findByRole('heading', { level: 1, name: 'Freeze this agent: close line #1' });
    expect((await screen.findByTestId('line-status')).textContent).toBe('Active');
    expect(screen.getByText(OWNER)).toBeTruthy();
    const tabs = screen.getByTestId('open-tabs');
    expect(tabs.textContent).toContain('#3');
    expect(tabs.textContent).toContain('agent #7');
    // Settled 0.04 CCD so far; the chain bounds what is still owed by the tab's limit, 1 CCD.
    expect(tabs.textContent).toContain('0.04 CCD');
    expect(tabs.textContent).toContain('1 CCD');
    const effects = screen.getByTestId('close-effects').textContent ?? '';
    expect(effects).toMatch(/stops at once/);
    expect(effects).toMatch(/refuse new calls on this line within a block/);
    expect(effects).toMatch(/Open tabs still settle what was already used/);
    expect(effects).toMatch(/new line, with a new consent/);
    expect(button(/close line #1/i).disabled).toBe(true);
    expect(services.wallet.calls).toEqual([]);
    expect(services.facilitator.requests).toEqual([]);
  });

  it('closes the line: a sponsored closeLine from the owner, then LineClosed', async () => {
    const services = setup();
    renderAt(PATH, services);
    await connect();
    fireEvent.click(button(/close line #1/i));
    await screen.findByText('Transaction sent.');
    await screen.findByText(/Line #1 is closed\. Spending on it has stopped/);

    expect(services.facilitator.requests).toEqual([
      {
        sender: OWNER,
        contract: { index: BUREAU_INDEX.toString(), subindex: '0' },
        entrypoint: 'closeLine',
        parameter: toHex(encodeCloseLineParams(1n)),
      },
    ]);
    expect(services.wallet.calls).toEqual(['connect', 'selectedChain', 'sendSponsored']);
    expect(services.wallet.sponsored[0]?.sender).toBe(OWNER);
    for (const link of screen.getAllByRole('link', { name: new RegExp(`^${OPEN_TX}`) })) {
      expect(link.getAttribute('href')).toBe(`https://ccdexplorer.io/testnet/transaction/${OPEN_TX}`);
    }
    expect(button(/close line #1/i).disabled).toBe(true);
  });

  it('refuses an account that is not the line’s owner, before any build', async () => {
    const services = setup();
    services.wallet.accounts = [OTHER];
    renderAt(PATH, services);
    fireEvent.click(await screen.findByRole('button', { name: /connect browser wallet/i }));
    await screen.findByText(new RegExp(`Connect the account that owns line #1: ${OWNER}`));
    expect(button(/close line #1/i).disabled).toBe(true);
    expect(services.facilitator.requests).toEqual([]);
  });

  it('shows the status of a line that is not Active, with no button', async () => {
    const services = setup({ line: (l) => ({ ...l, status: 'Closed', openTabs: [] }) });
    renderAt(PATH, services);
    await screen.findByText('This line is Closed.');
    expect(screen.getByTestId('line-status').textContent).toBe('Closed');
    expect(screen.getByText('No open tabs.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /close line/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /connect browser wallet/i })).toBeNull();
  });

  it('marks a tab that is closing or in default', async () => {
    renderAt(PATH, setup({ tab: (t) => ({ ...t, status: 'Defaulted', reportedTotal: '250000', closeRequestedAt: '2026-11-19T11:30:00.000Z' }) }));
    expect((await screen.findByTestId('open-tabs')).textContent).toContain('Defaulted, 0.25 CCD reported, closing');
  });

  it('still offers the close when a tab cannot be read', async () => {
    const services = setup();
    services.indexer.tabs.clear();
    renderAt(PATH, services);
    await screen.findByText('The indexer could not read this tab.');
    await connect();
    expect(button(/close line #1/i).disabled).toBe(false);
  });

  it.each(['/close/x', '/close/-1', '/close/01', '/close/18446744073709551616'])('refuses %s without reading the indexer', async (path) => {
    const services = setup();
    renderAt(path, services);
    await screen.findByText('This link does not name a valid line id.');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Freeze this agent');
  });

  it('reports a line the indexer does not know', async () => {
    renderAt('/close/9', setup());
    await screen.findByText('Not found.');
  });

  it('never shows the wallet a sponsored transaction that differs from the request', async () => {
    const services = setup();
    services.facilitator.tamper = (j) => ({ ...j, payload: { ...(j['payload'] as object), receiveName: 'tab_bureau.openLine' } });
    renderAt(PATH, services);
    await connect();
    fireEvent.click(button(/close line #1/i));
    await screen.findByText(/differs from your request, so nothing was sent/);
    expect(services.wallet.calls).not.toContain('sendSponsored');
  });

  it('explains a facilitator refusal', async () => {
    const services = setup();
    services.facilitator.fail = new ApiError(403, 'sender_not_owner', 'sender does not own line 1');
    renderAt(PATH, services);
    await connect();
    fireEvent.click(button(/close line #1/i));
    await screen.findByText('Only the owner can send this transaction: connect the owner’s account.');
    expect(services.wallet.calls).not.toContain('sendSponsored');
  });

  it('recovers after the owner declines in the wallet', async () => {
    const services = setup();
    services.wallet.failSponsored = new WalletError('rejected', 'You declined the request in the wallet.');
    renderAt(PATH, services);
    await connect();
    fireEvent.click(button(/close line #1/i));
    await screen.findByText('You declined the request in the wallet.');
    services.wallet.failSponsored = null;
    fireEvent.click(button(/try again/i));
    await screen.findByText(/Line #1 is closed/);
    await waitFor(() => expect(services.facilitator.requests).toHaveLength(2));
  });
});
