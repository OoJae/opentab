import { describe, expect, it } from 'vitest';
import { cureLapse, MemoryStateStore, probeLapse, STAGED_NOTICE } from '../src/index.js';
import { FakeTab, FakeTabs, memoryLogger, tabView } from './fixtures.js';

const defaulted = () => new FakeTab(9n, tabView({ status: 'Defaulted', reportedTotal: 90_000_000n, settledTotal: 0n }));
const storeWithTab = () => new MemoryStateStore({ version: 1, tabId: '9', calls: 120, tripped: true, cureTx: null });

describe('cureLapse', () => {
  it('cures the Defaulted tab with one settleTab through the client and records it', async () => {
    const tabs = new FakeTabs(defaulted());
    const store = storeWithTab();
    const { log, lines } = memoryLogger();
    const report = await cureLapse({ agent: 'Lapse-1', tabs, store, log });
    expect(tabs.attached).toEqual([9n]);
    expect(tabs.tab.settleCalls).toEqual([{ through: 'current' }]);
    expect(report).toEqual({
      staged: true,
      label: STAGED_NOTICE,
      agent: 'Lapse-1',
      tabId: '9',
      cured: true,
      txHash: 'cd'.repeat(32),
      amountMicroCcd: '90000000',
      cycle: 5,
      acked: false,
      statusBefore: 'Defaulted',
      statusAfter: 'Active',
      reportedMicroCcd: '90000000',
      settledMicroCcd: '90000000',
    });
    expect((await store.load()).cureTx).toBe('cd'.repeat(32));
    for (const l of lines) expect(l).toMatchObject({ staged: true, label: 'STAGED' });
  });

  it('does nothing to a tab that is not Defaulted', async () => {
    const tabs = new FakeTabs(new FakeTab(9n, tabView({ status: 'Active' })));
    const report = await cureLapse({ agent: 'Lapse-1', tabs, store: storeWithTab() });
    expect(report).toMatchObject({ staged: true, cured: false, reason: 'not_defaulted', status: 'Active' });
    expect(tabs.tab.settleCalls).toEqual([]);
  });

  it('reports when nothing is due', async () => {
    const tab = defaulted();
    tab.onSettle = () => null;
    expect(await cureLapse({ agent: 'Lapse-1', tabs: new FakeTabs(tab), store: storeWithTab() })).toMatchObject({ cured: false, reason: 'nothing_due' });
  });

  it('reports a settlement short of the reported total', async () => {
    const tab = defaulted();
    tab.onSettle = (t) => {
      t.view = { ...t.view, settledTotal: 50_000_000n };
      return { cycle: 5, amount: 50_000_000n, total: 50_000_000n, acked: false, txHash: 'ef'.repeat(32) };
    };
    const store = storeWithTab();
    const report = await cureLapse({ agent: 'Lapse-1', tabs: new FakeTabs(tab), store });
    expect(report).toMatchObject({ cured: false, reason: 'still_short', txHash: 'ef'.repeat(32), settledMicroCcd: '50000000' });
    expect((await store.load()).cureTx).toBe('ef'.repeat(32));
  });

  it('needs a tab', async () => {
    const tabs = new FakeTabs(defaulted());
    expect(await cureLapse({ agent: 'Lapse-1', tabs, store: new MemoryStateStore() })).toMatchObject({ cured: false, reason: 'no_tab', tabId: null });
    expect(tabs.attached).toEqual([]);
  });

  it('can cure a tab named explicitly', async () => {
    const tabs = new FakeTabs(defaulted());
    const store = new MemoryStateStore();
    const report = await cureLapse({ agent: 'Lapse-1', tabs, store, tabId: 9n });
    expect(report).toMatchObject({ cured: true });
    expect(store.saves).toEqual([]);
  });

  it('propagates client errors', async () => {
    const tab = defaulted();
    tab.onSettle = () => {
      throw Object.assign(new Error('redeem refused'), { code: 'dry_run_failed' });
    };
    await expect(cureLapse({ agent: 'Lapse-1', tabs: new FakeTabs(tab), store: storeWithTab() })).rejects.toThrow('redeem refused');
  });
});

describe('probeLapse', () => {
  it('records the seller refusing Lapse-2 (403 owner_defaulted)', async () => {
    const tabs = new FakeTabs();
    tabs.openError = Object.assign(new Error('seller rejected the hello'), { code: 'seller_rejected', remote: { status: 403, code: 'owner_defaulted', message: 'x' } });
    const { log, lines } = memoryLogger();
    const report = await probeLapse({ agent: 'Lapse-2', tabs, log });
    expect(report).toEqual({ staged: true, label: STAGED_NOTICE, agent: 'Lapse-2', refused: true, bySeller: true, code: 'seller_rejected', remoteStatus: 403, remoteCode: 'owner_defaulted' });
    expect(lines[0]).toMatchObject({ staged: true, agent: 'Lapse-2', remoteCode: 'owner_defaulted' });
  });

  it('does not count a refusal the buyer client raised itself as the seller refusing', async () => {
    const tabs = new FakeTabs();
    // OpenTabClient refuses before the handshake when the line has no room for the seller.
    tabs.openError = Object.assign(new Error('line 3 has room for at most 0 microCCD with seller 1494'), { code: 'no_room', status: null });
    const { log, lines } = memoryLogger();
    expect(await probeLapse({ agent: 'Lapse-3', tabs, log })).toMatchObject({ refused: true, bySeller: false, code: 'no_room', remoteStatus: null, remoteCode: null });
    expect(lines[0]).toMatchObject({ level: 'warn', msg: expect.stringMatching(/the seller did not refuse it/) });
    // A facilitator's HTTP status is not the seller's answer either.
    tabs.openError = Object.assign(new Error('submit refused'), { code: 'nonce_mismatch', status: 409 });
    expect(await probeLapse({ agent: 'Lapse-3', tabs })).toMatchObject({ refused: true, bySeller: false, remoteStatus: 409 });
  });

  it('keeps only well-formed codes from an error', async () => {
    const tabs = new FakeTabs();
    tabs.openError = Object.assign(new Error('x'), { code: 'Not A Code <script>', status: 503 });
    expect(await probeLapse({ agent: 'Lapse-2', tabs })).toMatchObject({ refused: true, bySeller: false, code: 'error', remoteStatus: 503, remoteCode: null });
  });

  it('reports an unexpected admission', async () => {
    const report = await probeLapse({ agent: 'Lapse-2', tabs: new FakeTabs() });
    expect(report).toMatchObject({ staged: true, refused: false, tabId: '9', limitMicroCcd: '200000000' });
  });
});
