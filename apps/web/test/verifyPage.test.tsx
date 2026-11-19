// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { LineRecord, TabRecord, TxDetail } from '../src/api/indexer.js';
import { bundleJson, bundleWithCalls, OPEN_TAB_TX, receipt, SETTLE_TX, voucher } from './bundles.js';
import { fakeServices, OWNER, runtimeConfig, SPONSOR } from './fakes.js';
import { renderAt } from './render.js';

/** The indexer's records of tab 3 and its line 1, pinning `sessionKey` and `sellerKey` (hex). */
export function tabAndLine(sessionKey: string, sellerKey: string): { tab: TabRecord; line: LineRecord } {
  const tab: TabRecord = {
    view: {
      tabId: '3',
      lineId: '1',
      sellerToken: '7',
      sellerOwner: SPONSOR,
      sellerWallet: SPONSOR,
      sellerKey,
      limit: '1000000',
      cycleMs: '86400000',
      graceMs: '8640000',
      settleWindowMs: '3600000',
      maxLanes: 1,
      openedAt: '2026-11-19T10:00:00.000Z',
      lanes: [{ seq: '1', chargedCumulative: '40000' }],
      settledTotal: '40000',
      lastSettledCycle: '0',
      lastSettledAt: '2026-11-19T11:00:00.000Z',
      lastAcked: true,
      lastOnTime: true,
      reportedTotal: '0',
      status: 'Active',
      closeRequestedAt: null,
      curedAt: null,
      agreementHash: 'ab'.repeat(32),
    },
    events: [],
  };
  const line: LineRecord = {
    view: {
      lineId: '1',
      buyerToken: '5',
      owner: OWNER,
      buyerWallet: null,
      sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: sessionKey },
      tier: 0,
      standingKey: OWNER,
      lineLimit: '100000000',
      perSellerMax: '25000000',
      maxCycleMs: '86400000',
      validUntil: '2026-12-19T10:00:00.000Z',
      openTotal: '1000000',
      ci: false,
      status: 'Active',
      steppedBy: [],
      openTabs: ['3'],
      termsHash: 'cd'.repeat(32),
      openedAt: '2026-11-19T09:00:00.000Z',
    },
    events: [],
  };
  return { tab, line };
}

const tx = (hash: string, kind: string): TxDetail => ({
  hash,
  blockHeight: '99',
  at: '2026-11-19T11:00:00Z',
  sender: OWNER,
  sponsor: SPONSOR,
  costMicroCcd: '2500',
  costEurMicro: '50',
  events: [{ contract: '<13064,0>', kind, data: { tabId: '3' } }],
  transfers: [{ from: '<13064,0>', to: OWNER, amountMicroCcd: '40000' }],
});

function services(text = JSON.stringify(bundleJson())) {
  const s = fakeServices();
  s.evidence.set('/evidence/demo.json', text);
  s.indexer.txs.set(OPEN_TAB_TX, tx(OPEN_TAB_TX, 'TabOpened'));
  s.indexer.txs.set(SETTLE_TX, tx(SETTLE_TX, 'TabSettled'));
  const log = bundleJson().receipts[0]!;
  const { tab, line } = tabAndLine(log.buyerKey, log.sellerKey);
  s.indexer.tabs.set('3', tab);
  s.indexer.lines.set('1', line);
  return s;
}

describe('/verify', () => {
  it('re-verifies every signature and checks every transaction against the indexer', async () => {
    renderAt('/verify', services());
    await screen.findByText('✓ All 2 signatures verify in this browser.');
    expect(screen.getAllByTestId(/^sig-status-/).map((e) => e.textContent)).toEqual(['✓ valid', '✓ valid']);
    await waitFor(() => expect(screen.getByTestId(`tx-status-${SETTLE_TX}`).textContent).toBe('✓ on chain, expected events present'));
    expect(screen.getByTestId(`tx-status-${OPEN_TAB_TX}`).textContent).toBe('✓ on chain, expected events present');
    const links = screen.getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(links).toContain(`https://ccdexplorer.io/testnet/transaction/${SETTLE_TX}`);
    expect(screen.getByText('STAGED: Lapse is a team-owned defaulter')).toBeTruthy();
    expect(screen.getAllByText(/Transfer 0.04 CCD/).length).toBe(2);
  });

  it('marks a tampered signature as failed', async () => {
    const bundle = bundleJson();
    const call = bundle.receipts[0]!.calls[0]!;
    const sig = call.receiptSig;
    bundle.receipts[0]!.calls[0] = { ...call, receiptSig: `${sig.slice(0, 20)}${sig[20] === 'f' ? '0' : 'f'}${sig.slice(21)}` };
    renderAt('/verify', services(JSON.stringify(bundle)));
    await screen.findByText('✗ 1 of 2 signed messages fail verification.');
    expect(screen.getByTestId('sig-status-0').textContent).toBe('✓ valid');
    expect(screen.getByTestId('sig-status-1').textContent).toBe('✗ failed');
    expect(screen.getByText(/the bytes, the signature or the key were changed/)).toBeTruthy();
  });

  it('marks a transaction whose expected event is missing, or that the indexer does not know', async () => {
    const s = services();
    s.indexer.txs.set(SETTLE_TX, tx(SETTLE_TX, 'DefaultReported'));
    s.indexer.txs.delete(OPEN_TAB_TX);
    renderAt('/verify', s);
    await waitFor(() => expect(screen.getByTestId(`tx-status-${SETTLE_TX}`).textContent).toBe('✗ missing <13064,0> TabSettled'));
    await waitFor(() => expect(screen.getByTestId(`tx-status-${OPEN_TAB_TX}`).textContent).toBe('✗ not found by the indexer'));
  });

  it('checks each receipt log against the rules and the tab and line keys the indexer reports', async () => {
    renderAt('/verify', services());
    await waitFor(() => expect(screen.getByTestId('receipts-tab-3').textContent).toBe('✓ 1 calls follow the voucher and receipt rules; both keys match tab 3 and line 1'));
    expect(screen.getByTestId('receipts-summary').textContent).toBe('✓ Every receipt log follows the rules.');
  });

  it('fails a validly signed receipt that charges more than the voucher allows', async () => {
    const over = { ...receipt, charged: voucher.maxPrice + 1n, chargedCumulative: voucher.maxPrice + 1n };
    renderAt('/verify', services(JSON.stringify(bundleWithCalls([[voucher, over]]))));
    // The signatures are genuine: a signature-only check would pass this bundle.
    await screen.findByText('✓ All 2 signatures verify in this browser.');
    expect(screen.getByTestId('receipts-summary').textContent).toBe('✗ 1 of 1 receipt logs break the rules.');
    expect(screen.getByTestId('receipts-tab-3').textContent).toMatch(/charged 50001 over max_price 50000/);
  });

  it('fails a receipt log signed by keys that are not the tab’s on chain', async () => {
    const s = services();
    const { tab, line } = tabAndLine('11'.repeat(32), '22'.repeat(32));
    s.indexer.tabs.set('3', tab);
    s.indexer.lines.set('1', line);
    renderAt('/verify', s);
    await waitFor(() =>
      expect(screen.getByTestId('receipts-tab-3').textContent).toBe('✗ the buyer key is not line 1’s session key; the seller key is not tab 3’s seller key'),
    );
    expect(screen.getByTestId('receipts-summary').textContent).toBe('✗ 1 of 1 receipt logs break the rules.');
  });

  it('fails a transaction whose expected amount, sender or tab differs from the chain', async () => {
    const b = bundleJson();
    const bundle = { ...b, transactions: [{ hash: SETTLE_TX, kind: 'settleTab' as const, label: 'Scout pays Meter 27 CCD', expect: { amountMicroCcd: '27000000', tabId: '9', sender: OWNER } }] };
    renderAt('/verify', services(JSON.stringify(bundle)));
    await waitFor(() => expect(screen.getByTestId(`tx-status-${SETTLE_TX}`).textContent).toBe('✗ missing amount 27000000 microCCD (moved 40000), tab 9'));
  });

  it('refuses a published bundle that does not match the schema', async () => {
    renderAt('/verify', services(JSON.stringify({ ...bundleJson(), network: 'mainnet' })));
    await screen.findByText(/does not match opentab-evidence\/v1/);
  });

  it('says so when no bundle is published', async () => {
    renderAt('/verify', fakeServices({ config: { ...runtimeConfig, evidenceUrl: null } }));
    await screen.findByText(/No evidence bundle is published/);
  });

  it('checks a bundle file chosen by the visitor', async () => {
    renderAt('/verify', fakeServices({ config: { ...runtimeConfig, evidenceUrl: null } }));
    const input = (await screen.findByLabelText(/Check another evidence bundle/)) as HTMLInputElement;
    const file = new File([JSON.stringify(bundleJson())], 'run.json', { type: 'application/json' });
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByText('✓ All 2 signatures verify in this browser.');
    expect(screen.getByText('Showing run.json.')).toBeTruthy();

    fireEvent.change(input, { target: { files: [new File(['{'], 'bad.json')] } });
    await screen.findByText('The evidence bundle is not JSON.');
  });
});
