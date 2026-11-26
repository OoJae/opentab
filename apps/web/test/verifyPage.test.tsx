// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { BureauModule, LineRecord, TabRecord, TxDetail } from '../src/api/indexer.js';
import { VERIFIABLE_BUILD } from '../src/lib/verifiableBuild.js';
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
    await screen.findByText('✓ All 2 voucher and receipt signatures verify in this browser.');
    expect(screen.getAllByTestId(/^sig-status-/).map((e) => e.textContent)).toEqual(['✓ valid', '✓ valid']);
    await waitFor(() => expect(screen.getByTestId(`tx-status-${SETTLE_TX}`).textContent).toBe('✓ on chain, expected events present'));
    expect(screen.getByTestId(`tx-status-${OPEN_TAB_TX}`).textContent).toBe('✓ on chain, expected events present');
    const links = screen.getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(links).toContain(`https://ccdexplorer.io/testnet/transaction/${SETTLE_TX}`);
    expect(screen.getByText('STAGED: Lapse is a team-owned defaulter')).toBeTruthy();
    expect(screen.getAllByText(/Transfer 0.04 CCD/).length).toBe(2);
    expect(screen.queryByTestId('partial-summary')).toBeNull();
  });

  it('fails a partial record as a whole, while still checking each item', async () => {
    const b = { ...bundleJson(), run: { id: 'ops', label: 'CI contract operations', partial: { stoppedIn: 'raise-limit', reason: 'raiseLimit dry run rejected' } } };
    renderAt('/verify', services(JSON.stringify(b)));
    await screen.findByText('✓ All 2 voucher and receipt signatures verify in this browser.');
    expect(screen.getByTestId('partial-summary').textContent).toBe(
      '✗ A partial record: its run stopped in raise-limit before it finished. Each item below is checked, but the record does not pass as a run.',
    );
    expect(screen.getByText(/^PARTIAL record: the run stopped in raise-limit/)).toBeTruthy();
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
    await screen.findByText('✓ All 2 voucher and receipt signatures verify in this browser.');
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
    await screen.findByText('✓ All 2 voucher and receipt signatures verify in this browser.');
    expect(screen.getByText('Showing run.json.')).toBeTruthy();

    fireEvent.change(input, { target: { files: [new File(['{'], 'bad.json')] } });
    await screen.findByText('The evidence bundle is not JSON.');
  });
});

/** The verifiable build's module ref and the module the bureau was created from (docs/deployments). */
const VERIFIABLE = '1d75944dfd9882a0b8f3b6106f1718529b6ad5164ad5c53c5d883f7fe2730ab0';
/** The same build before its build info named a source link (upgrade of 20 Nov 2026). */
const VERIFIABLE_NO_LINK = '0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229';
const LINK_UPGRADE_TX = '0bb87cb34bc5b068ad46a05d187b23ec33e23b1ebdf0a9a20583c23e11deaa85';
const FIRST = 'cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d';
const INIT_TX = 'd20ff69f5a62869770c43a6a2c4372e9412a1ae179702bd44b17103e29371cd6';
const UPGRADE_TX = 'e2ddc3854bb3fe2f8385f375a74de1afbe21ff188215e760b8bced65cf9bf1c9';

function moduleRecord(live: string | null, over: Partial<BureauModule> = {}): BureauModule {
  return {
    contract: '<13064,0>',
    expected: VERIFIABLE,
    live: live === null ? null : { moduleRef: live, height: '51041801', checkedAt: '2026-11-21T11:05:00.000Z' },
    matches: live === null ? null : live === VERIFIABLE,
    error: null,
    history: [
      { kind: 'init', moduleRef: FIRST, previous: null, blockHeight: '50981655', txHash: INIT_TX, at: '2026-11-18T17:11:03.000Z' },
      { kind: 'upgrade', moduleRef: VERIFIABLE_NO_LINK, previous: FIRST, blockHeight: '51037877', txHash: UPGRADE_TX, at: '2026-11-20T00:25:29.000Z' },
      { kind: 'upgrade', moduleRef: VERIFIABLE, previous: VERIFIABLE_NO_LINK, blockHeight: '51333300', txHash: LINK_UPGRADE_TX, at: '2026-11-26T20:31:36.000Z' },
    ],
    historyThrough: '51041800',
    ...over,
  };
}

describe('/verify: the bureau module', () => {
  it('compares against docs/deployments/verifiable-build.json', () => {
    expect(VERIFIABLE_BUILD.moduleRef).toBe(VERIFIABLE);
  });

  it('shows the live module, that it is the verifiable build, and the upgrade history', async () => {
    const s = services();
    s.indexer.module = moduleRecord(VERIFIABLE);
    renderAt('/verify', s);
    await waitFor(() => expect(screen.getByTestId('module-verdict').textContent).toBe('✓ tab_bureau <13064,0> runs the verifiable build.'));
    expect(screen.getByTestId('module-live').textContent).toBe(VERIFIABLE);
    expect(screen.getByTestId('module-expected').textContent).toBe('✓ the indexer expects this module');
    const rows = screen.getAllByTestId(/^module-history-\d/).map((r) => r.textContent ?? '');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/^50981655Created from cca64e76…c421a93d, 2026-11-18 17:11 UTC/);
    expect(rows[1]).toMatch(/^51037877Upgraded from cca64e76…c421a93d to 0e9c4127…c6671229 \(the same verifiable build, before its source link\), 2026-11-20 00:25 UTC/);
    expect(rows[2]).toMatch(/^51333300Upgraded from 0e9c4127…c6671229 \(the same verifiable build, before its source link\) to 1d75944d…e2730ab0 \(the verifiable build\), 2026-11-26 20:31 UTC/);
    const links = screen.getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(links).toContain(`https://ccdexplorer.io/testnet/transaction/${UPGRADE_TX}`);
    expect(links).toContain(`https://ccdexplorer.io/testnet/transaction/${INIT_TX}`);
    expect(screen.getByTestId('module-history-note').textContent).toBe('Complete through block 51041800.');
  });

  it('says plainly when the live module is not the verifiable build', async () => {
    const other = 'ab'.repeat(32);
    const s = services();
    s.indexer.module = moduleRecord(other, {
      history: [...moduleRecord(null).history, { kind: 'upgrade', moduleRef: other, previous: VERIFIABLE, blockHeight: '51041700', txHash: 'cd'.repeat(32), at: '2026-11-21T10:00:00.000Z' }],
    });
    renderAt('/verify', s);
    await waitFor(() => expect(screen.getByTestId('module-verdict').textContent).toBe(`✗ tab_bureau <13064,0> runs module ${other}, not the verifiable build ${VERIFIABLE}.`));
    expect(screen.getByTestId('module-verdict').className).toBe('status-bad');
    expect(screen.getByTestId('module-expected').textContent).toBe(`✗ the indexer expects ${VERIFIABLE}`);
    expect(screen.getAllByTestId(/^module-history-\d/)).toHaveLength(4);
  });

  it('says so when the live module is not known yet or the indexer does not report it', async () => {
    const s = services();
    s.indexer.module = moduleRecord(null, { error: 'Received HTTP status code 429', historyThrough: null });
    renderAt('/verify', s);
    await waitFor(() => expect(screen.getByTestId('module-verdict').textContent).toBe('! The indexer has not read the live module yet (Received HTTP status code 429).'));
    expect(screen.getByTestId('module-history-note').textContent).toBe('The indexer is still reading older blocks, so earlier changes may be missing.');

    renderAt('/verify', services());
    await screen.findByText('The indexer does not report the bureau module.');
  });
});
