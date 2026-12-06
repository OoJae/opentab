// @vitest-environment jsdom
import { toHex } from '@opentab/codec';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TabRecord } from '../src/api/indexer.js';
import { type LiveCall, LiveRunError } from '../src/api/liveRun.js';
import { SETTLE_TX } from './bundles.js';
import { AGENT_WALLET, fakeServices, SESSION_PUB } from './fakes.js';
import { FakeLiveRun, liveCall, runEvents, SELLER_KEY } from './liveCalls.js';
import { renderAt } from './render.js';
import { tabAndLine } from './tabAndLine.js';

const settled: TabRecord['events'][number] = { kind: 'TabSettled', txHash: SETTLE_TX, blockHeight: '120', at: '2026-11-19T11:00:00Z', data: { tabId: '3' } };

/** /verify with Scout's live runs on: tab 3 (Meter's seller key), its line paying from AGENT_WALLET. */
function setup(live: FakeLiveRun, nonces: bigint[] = [12n]) {
  const s = fakeServices({ liveRun: live });
  const { tab, line } = tabAndLine(toHex(SESSION_PUB), SELLER_KEY);
  s.indexer.tabs.set('3', { ...tab, events: [settled] });
  s.indexer.lines.set('1', { ...line, view: { ...line.view, buyerWallet: AGENT_WALLET } });
  s.registry.fail = null;
  s.registry.nonces.set(AGENT_WALLET, nonces);
  renderAt('/verify', s);
  return s;
}

const press = (): void => {
  fireEvent.click(within(screen.getByTestId('watch-live')).getByRole('button', { name: 'Watch it live' }));
};

const rows = (): string[][] =>
  within(screen.getByTestId('live-calls'))
    .getAllByRole('row')
    .slice(1)
    .map((r) => within(r).getAllByRole('cell').map((c) => c.textContent ?? ''));

describe('Watch it live', () => {
  it('shows each call as it arrives, checks every receipt, and claims 0 transactions from an unchanged nonce', async () => {
    const calls = [liveCall(1), liveCall(2), liveCall(3)];
    const live = new FakeLiveRun(runEvents(calls), { gated: true });
    const s = setup(live);
    press();
    expect(await screen.findByRole('button', { name: 'Running…' })).toBeTruthy();
    await screen.findByText('Starting the run…');

    live.release(); // start
    await screen.findByText('Scout is paying: 0 of 3 calls answered…');
    live.release(); // call 1
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toEqual(['1', '0', '2', '0.005 CCD', expect.any(String), '✓ verifies']);
    expect(screen.queryByTestId('live-verdict')).toBeNull();

    live.release(3); // calls 2, 3 and the summary
    const verdict = await screen.findByTestId('live-verdict');
    expect(verdict.textContent).toBe('✓ 3 paid calls, 0 chain transactions. The wallet’s next nonce is 12 before and after the run.');
    expect(rows().map((r) => r[5])).toEqual(['✓ verifies', '✓ verifies', '✓ verifies']);
    expect(s.registry.reads.filter((r) => r === `nextAccountNonce ${AGENT_WALLET}`)).toHaveLength(2);
    expect(live.requests).toEqual(['latest', 'start', 'events 20261119T120000Z-abc123']);
    expect(screen.getByText(/0.015 CCD charged/)).toBeTruthy();

    const settlement = screen.getByTestId('live-settlement');
    expect(within(settlement).getByRole('link').getAttribute('href')).toBe(`https://ccdexplorer.io/testnet/transaction/${SETTLE_TX}`);
    expect(screen.getByRole('button', { name: 'Watch it live' })).toBeTruthy();
  });

  it('makes no zero-transaction claim when the nonce moved during the run', async () => {
    setup(new FakeLiveRun(runEvents([liveCall(1), liveCall(2)])), [12n, 13n]);
    press();
    const verdict = await screen.findByTestId('live-verdict');
    expect(verdict.textContent).toContain('moved from 12 to 13 during the run');
    expect(screen.queryByText(/0 chain transactions/)).toBeNull();
  });

  it('makes no claim when the nonce cannot be read', async () => {
    const live = new FakeLiveRun(runEvents([liveCall(1)]));
    const s = setup(live);
    s.registry.nonces.delete(AGENT_WALLET);
    press();
    expect((await screen.findByTestId('live-verdict')).textContent).toContain('could not be read');
    expect(screen.queryByText(/0 chain transactions/)).toBeNull();
  });

  it('marks a receipt whose signature does not verify, and counts only the verified ones', async () => {
    const tampered = liveCall(2);
    const failed: LiveCall = { n: 3, ok: false, status: 502, error: 'http_502', chargedMicroCcd: '0', ms: 3 };
    const sig = tampered.sellerSig.replace(/^../, tampered.sellerSig.startsWith('00') ? '01' : '00');
    setup(new FakeLiveRun(runEvents([liveCall(1), { ...tampered, sellerSig: sig }, failed])));
    press();
    const verdict = await screen.findByTestId('live-verdict');
    expect(verdict.textContent).toContain('✓ 1 paid calls, 0 chain transactions');
    expect(rows()[1]?.[5]).toBe('✗ The seller’s signature does not verify under the tab’s seller key.');
    expect(rows()[2]?.[1]).toBe('no receipt (HTTP 502, http_502)');
    expect(screen.getByText('✗ 1 receipt did not check out in this browser; see the rows marked ✗.')).toBeTruthy();
  });

  it.each([
    [new LiveRunError(429, 'too_soon', 'wait', 110), 'A live run started a moment ago, and Scout makes at most one every few minutes. Try again in about 2 minutes.'],
    [new LiveRunError(409, 'low_headroom', 'low'), 'Scout’s tab with Meter has too little credit left this cycle'],
    [new LiveRunError(409, 'settling', 'settling', 60), 'Scout is settling a tab right now.'],
  ])('explains a refused start plainly (%s)', async (error, text) => {
    const live = new FakeLiveRun([]);
    live.refuse = error;
    setup(live);
    press();
    expect((await screen.findByTestId('live-refusal')).textContent).toContain(text);
    expect(screen.getByText('No live run this time.')).toBeTruthy();
    expect(screen.queryByTestId('live-verdict')).toBeNull();
    expect(screen.queryByTestId('live-calls')).toBeNull();
    expect((screen.getByRole('button', { name: 'Watch it live' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('says plainly when live runs are off', async () => {
    const live = new FakeLiveRun([]);
    live.latestError = new LiveRunError(503, 'live_run_off', 'off');
    setup(live);
    press();
    expect((await screen.findByTestId('live-refusal')).textContent).toBe('Live runs are switched off on this deployment right now.');
    expect(live.requests).toEqual(['latest']);
  });

  it('reports a stream that breaks off before its summary as unfinished, with no verdict', async () => {
    const events = runEvents([liveCall(1)]).slice(0, 2);
    setup(new FakeLiveRun(events));
    press();
    expect(await screen.findByText('The live run could not be followed to its end.')).toBeTruthy();
    expect(screen.queryByTestId('live-verdict')).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('is not on the page unless the deployment names Scout', async () => {
    renderAt('/verify', fakeServices());
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByTestId('watch-live')).toBeNull();
  });
});
