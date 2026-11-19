import { createClaude } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeMessage } from '@opentab/agent-kit/testing';
import { describe, expect, it } from 'vitest';
import { COMPRESSED_DRILL, DEFAULT_METER_QUERIES, MemoryStateStore, type RunOptions, runLapse, STAGED_NOTICE } from '../src/index.js';
import { AGENT_TOKEN, FakeTab, FakeTabs, memoryLogger, METER, tabView } from './fixtures.js';

function options(extra: Partial<RunOptions> = {}): RunOptions & { tabs: FakeTabs; store: MemoryStateStore } {
  return {
    agent: 'Lapse-1',
    agentToken: AGENT_TOKEN,
    meterOrigin: METER,
    menu: DEFAULT_METER_QUERIES,
    tabs: new FakeTabs(),
    store: new MemoryStateStore(),
    switchAfterCalls: 120,
    drill: COMPRESSED_DRILL,
    intervalMs: 0,
    sleep: async () => {},
    ...extra,
  } as RunOptions & { tabs: FakeTabs; store: MemoryStateStore };
}

describe('runLapse', () => {
  it('stops paying exactly at the switch and never settles', async () => {
    const o = options();
    const report = await runLapse(o);
    expect(o.tabs.tab.fetched).toHaveLength(120);
    expect(o.tabs.tab.settleCalls).toEqual([]);
    expect(report).toMatchObject({ staged: true, label: STAGED_NOTICE, agent: 'Lapse-1', calls: 120, answered: 120, refused: 0, stoppedBy: 'switch', settled: false, tabId: '9' });
    expect(report.receiptedMicroCcd).toBe('120000000');
    expect(report.outstandingMicroCcd).toBe('120000000');
    expect(await o.store.load()).toMatchObject({ tabId: '9', calls: 120, tripped: true, cureTx: null });
  });

  it('honours other limits exactly', async () => {
    for (const n of [1, 7, 21]) {
      const o = options({ switchAfterCalls: n });
      const report = await runLapse(o);
      expect(o.tabs.tab.fetched).toHaveLength(n);
      expect(report.calls).toBe(n);
    }
  });

  it('persists each call before it is made, so a crash cannot let call N + 1 through', async () => {
    const o = options({ switchAfterCalls: 5 });
    const seen: number[] = [];
    o.tabs.tab.beforeFetch = async () => void seen.push((await o.store.load()).calls);
    await runLapse(o);
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it('a restart after the switch tripped makes no call', async () => {
    const o = options({ switchAfterCalls: 3 });
    await runLapse(o);
    const again = await runLapse({ ...o, tabs: new FakeTabs(o.tabs.tab) });
    expect(o.tabs.tab.fetched).toHaveLength(3);
    expect(again).toMatchObject({ calls: 3, answered: 0, stoppedBy: 'switch' });
  });

  it('a restart mid-run re-attaches to the same tab and stops at the same total', async () => {
    const store = new MemoryStateStore({ version: 1, tabId: '9', calls: 50, tripped: false, cureTx: null });
    const o = options({ store, switchAfterCalls: 120 });
    const report = await runLapse(o);
    expect(o.tabs.attached).toEqual([9n]);
    expect(o.tabs.opened).toEqual([]);
    expect(o.tabs.tab.fetched).toHaveLength(70);
    expect(report.calls).toBe(120);
  });

  it('stops when the seller refuses credit (403 past_due after the grace period)', async () => {
    const o = options();
    o.tabs.tab.respond = (_url, n) => (n <= 30 ? new Response('{}') : Response.json({ error: 'past_due' }, { status: 403 }));
    const report = await runLapse(o);
    expect(o.tabs.tab.fetched).toHaveLength(31);
    expect(report).toMatchObject({ stoppedBy: 'seller_refused', answered: 30, refused: 1, calls: 31, settled: false });
    expect(o.tabs.tab.settleCalls).toEqual([]);
    expect((await o.store.load()).tripped).toBe(false);
  });

  it('counts other refusals and goes on until the switch', async () => {
    const o = options({ switchAfterCalls: 10 });
    o.tabs.tab.respond = (_url, n) => new Response('{}', { status: n % 2 === 0 ? 503 : 200 });
    const report = await runLapse(o);
    expect(report).toMatchObject({ answered: 5, refused: 5, stoppedBy: 'switch', calls: 10 });
  });

  it('stops on a failed call without settling', async () => {
    const o = options();
    o.tabs.tab.respond = () => Promise.reject(Object.assign(new Error('no lane'), { code: 'no_usable_lane' }));
    const { log, lines } = memoryLogger();
    const report = await runLapse({ ...o, log });
    expect(report).toMatchObject({ stoppedBy: 'error', calls: 1, refused: 1 });
    expect(lines.some((l) => l['error'] === 'no_usable_lane')).toBe(true);
  });

  it('stops when aborted', async () => {
    const stop = new AbortController();
    const o = options();
    o.tabs.tab.respond = (_url, n) => {
      if (n === 4) stop.abort();
      return new Response('{}');
    };
    const report = await runLapse({ ...o, signal: stop.signal });
    expect(report).toMatchObject({ stoppedBy: 'aborted', calls: 4 });
  });

  it('labels every log line STAGED', async () => {
    const { log, lines } = memoryLogger();
    await runLapse(options({ switchAfterCalls: 3, log }));
    expect(lines.length).toBeGreaterThan(3);
    for (const l of lines) {
      expect(l).toMatchObject({ staged: true, label: 'STAGED', agent: 'Lapse-1' });
      expect(String(l['msg'])).toMatch(/^\[STAGED\] /);
    }
    expect(lines.some((l) => String(l['msg']).includes('never settled'))).toBe(true);
  });

  it('buys only menu URLs about its own token on Meter', async () => {
    const o = options({ switchAfterCalls: 6 });
    await runLapse(o);
    expect(o.tabs.tab.fetched).toEqual([
      `${METER}/v1/agents/41`,
      `${METER}/v1/agents/41/wallet-history`,
      `${METER}/v1/agents/41/badge`,
      `${METER}/v1/agents/41`,
      `${METER}/v1/agents/41/wallet-history`,
      `${METER}/v1/agents/41/badge`,
    ]);
  });

  it('follows the model plan, re-planning every planEvery calls', async () => {
    const fake = new FakeClaudeClient({
      'lapse.plan': [
        fakeMessage.json({ steps: [{ query: 'badge', why: 'see my badge' }, { query: 'badge', why: 'again' }] }),
        fakeMessage.json({ steps: [{ query: 'wallet-history', why: 'wallets' }] }),
        fakeMessage.refusal(),
      ],
    });
    const o = options({ switchAfterCalls: 5, planEvery: 2, model: createClaude({ client: fake, sleep: async () => {} }) });
    const report = await runLapse(o);
    expect(o.tabs.tab.fetched.slice(0, 3)).toEqual([`${METER}/v1/agents/41/badge`, `${METER}/v1/agents/41/badge`, `${METER}/v1/agents/41/wallet-history`]);
    expect(o.tabs.tab.fetched).toHaveLength(5);
    expect(report.plans).toEqual({ model: 2, fallback: 1 });
    expect(fake.requestsFor('lapse.plan')).toHaveLength(3);
  });

  it('reports the drill timeline, and the timings the tab does not have', async () => {
    const report = await runLapse(options({ switchAfterCalls: 1 }));
    expect(report.timeline).toEqual({
      openedAt: '2026-11-19T12:00:00.000Z',
      cycleEndsAt: '2026-11-19T12:02:00.000Z',
      graceEndsAt: '2026-11-19T12:03:00.000Z',
      reportOpensAt: '2026-11-19T12:04:00.000Z',
    });
    expect(report.timingMismatches).toEqual([]);

    const tab = new FakeTab(9n, tabView({ graceMs: 12_000n, settleWindowMs: 600_000n }));
    const r2 = await runLapse(options({ switchAfterCalls: 1, tabs: new FakeTabs(tab) }));
    expect(r2.timingMismatches).toHaveLength(2);
    expect(r2.timeline.reportOpensAt).toBe('2026-11-19T12:12:12.000Z');
  });

  it('refuses an empty menu', async () => {
    await expect(runLapse(options({ menu: [] }))).rejects.toThrow(RangeError);
  });
});
