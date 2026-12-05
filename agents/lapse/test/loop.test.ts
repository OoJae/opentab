import { createClaude } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeMessage } from '@opentab/agent-kit/testing';
import { describe, expect, it } from 'vitest';
import {
  COMPRESSED_DRILL,
  cureLapse,
  DEFAULT_METER_QUERIES,
  DrillError,
  INITIAL_STATE,
  MemoryStateStore,
  parseLapseState,
  provableFrom,
  type RunOptions,
  runLapse,
  STAGED_NOTICE,
} from '../src/index.js';
import type { TabView } from '@opentab/codec';
import { AGENT_TOKEN, FakeChain, FakeTab, FakeTabs, memoryLogger, METER, OPENED_AT, tabView } from './fixtures.js';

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
    const store = new MemoryStateStore({ ...INITIAL_STATE, tabId: '9', calls: 50 });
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

/** Lapse-1's state file after the 25 Nov drill (a version 1 file): tab 31, six calls, cured by 82aeefd0…. */
const CURE_25_NOV = '82aeefd07ccf20dab3d095748f6a288c0c7019dfa85dfa1eec6d4ed6a52bb33b';
const state25Nov = () => parseLapseState({ version: 1, tabId: '31', calls: 6, tripped: true, cureTx: CURE_25_NOV });
/** Tab 31 as the indexer shows it on 26 Nov: Active again after the cure, still open on line 4. */
const tab31 = () =>
  tabView({
    lineId: 4n,
    limit: 10_000_000n,
    graceMs: 12_000n,
    settleWindowMs: 600_000n,
    lanes: [{ seq: 6n, chargedCumulative: 6_000_000n }],
    settledTotal: 6_000_000n,
    reportedTotal: 5_000_000n,
    lastSettledCycle: 7,
    curedAt: BigInt(Date.UTC(2026, 10, 25, 13, 48, 8)),
  });

describe('runLapse: drills', () => {
  function drillOptions(store: MemoryStateStore, extra: Partial<RunOptions> = {}) {
    const chain = new FakeChain();
    chain.tabs.set(31n, tab31());
    const tabs = new FakeTabs(new FakeTab(40n));
    return { ...options({ store, tabs, chain, switchAfterCalls: 6, now: () => OPENED_AT, ...extra }), chain } as RunOptions & { tabs: FakeTabs; store: MemoryStateStore; chain: FakeChain };
  }

  it("without DRILL_ID, the 25 Nov state re-attaches to cured tab 31 and makes no call (today's deployed behaviour)", async () => {
    const o = drillOptions(new MemoryStateStore(state25Nov()));
    const { log, lines } = memoryLogger();
    const report = await runLapse({ ...o, log });
    expect(o.tabs.attached).toEqual([31n]);
    expect(o.tabs.opened).toEqual([]);
    expect(o.tabs.tab.fetched).toEqual([]);
    expect(report).toMatchObject({ drillId: null, start: 'attached', retired: null, calls: 6, answered: 0, stoppedBy: 'switch', evidence: null });
    expect(lines.some((l) => String(l['msg']).includes('set a new DRILL_ID'))).toBe(true);
  });

  it('a new DRILL_ID retires the cured drill and opens a fresh tab', async () => {
    const store = new MemoryStateStore(state25Nov());
    const o = drillOptions(store, { drillId: '2026-11-27' });
    const report = await runLapse(o);
    expect(o.chain.read).toEqual([31n]);
    expect(o.tabs.attached).toEqual([]);
    expect(o.tabs.opened).toHaveLength(1);
    expect(o.tabs.tab.fetched).toHaveLength(6);
    const retired = { drillId: null, tabId: '31', calls: 6, cureTx: CURE_25_NOV, tabStatus: 'Active', retiredAt: '2026-11-19T12:00:00.000Z' };
    expect(report).toMatchObject({ drillId: '2026-11-27', start: 'renewed', retired, tabId: '40', calls: 6, answered: 6, stoppedBy: 'switch', settled: false });
    expect(await store.load()).toEqual({ ...INITIAL_STATE, drillId: '2026-11-27', tabId: '40', calls: 6, tripped: true, past: [retired] });
  });

  it('a restart with the same DRILL_ID re-attaches and never opens a second tab', async () => {
    const store = new MemoryStateStore(state25Nov());
    await runLapse(drillOptions(store, { drillId: '2026-11-27' }));
    const again = drillOptions(store, { drillId: '2026-11-27' });
    const report = await runLapse(again);
    expect(again.tabs.opened).toEqual([]);
    expect(again.tabs.attached).toEqual([40n]);
    expect(again.chain.read).toEqual([]);
    expect(again.tabs.tab.fetched).toEqual([]);
    expect(report).toMatchObject({ start: 'attached', calls: 6, answered: 0 });
  });

  it('the first DRILL_ID on a fresh state just opens a tab', async () => {
    const store = new MemoryStateStore();
    const o = drillOptions(store, { drillId: 'first' });
    expect(await runLapse(o)).toMatchObject({ drillId: 'first', start: 'opened', retired: null });
    expect(o.chain.read).toEqual([]);
    expect((await store.load()).past).toEqual([]);
  });

  it('refuses a new drill while the previous tab is Defaulted, and changes nothing', async () => {
    const state = { ...INITIAL_STATE, drillId: 'a', tabId: '31', calls: 6, tripped: true };
    const store = new MemoryStateStore(state);
    const o = drillOptions(store, { drillId: 'b' });
    o.chain.tabs.set(31n, { ...tab31(), status: 'Defaulted', curedAt: null, settledTotal: 0n });
    const { log, lines } = memoryLogger();
    const err = await runLapse({ ...o, log }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DrillError);
    expect(err).toMatchObject({ code: 'previous_drill_defaulted' });
    expect(o.tabs.opened).toEqual([]);
    expect(store.saves).toEqual([]);
    expect(lines.find((l) => l['level'] === 'error')).toMatchObject({ code: 'previous_drill_defaulted', staged: true });
  });

  it('refuses a new drill while the previous one is waiting for its default', async () => {
    const store = new MemoryStateStore({ ...INITIAL_STATE, drillId: 'a', tabId: '31', calls: 6, tripped: true });
    const o = drillOptions(store, { drillId: 'b' });
    o.chain.tabs.set(31n, tabView({ lineId: 4n }));
    await expect(runLapse(o)).rejects.toMatchObject({ code: 'previous_drill_unfinished' });
    expect(o.tabs.opened).toEqual([]);
  });

  it('persists the new drill before opening its tab, so a failed open is retried by the next start', async () => {
    const store = new MemoryStateStore(state25Nov());
    const o = drillOptions(store, { drillId: 'b' });
    o.tabs.openError = Object.assign(new Error('no room'), { code: 'no_room' });
    await expect(runLapse(o)).rejects.toThrow('no room');
    expect(await store.load()).toMatchObject({ drillId: 'b', tabId: null, calls: 0, tripped: false, past: [{ tabId: '31' }] });
    const retry = drillOptions(store, { drillId: 'b' });
    expect(await runLapse(retry)).toMatchObject({ start: 'opened', retired: null, tabId: '40', calls: 6 });
    expect((await store.load()).past).toHaveLength(1);
  });

  it('a drill cured before its switch tripped pays nothing again under the same DRILL_ID', async () => {
    const store = new MemoryStateStore({ ...INITIAL_STATE, drillId: 'd1', tabId: '9', calls: 3, tripped: false, cureTx: 'cd'.repeat(32) });
    const o = drillOptions(store, { drillId: 'd1' });
    const { log, lines } = memoryLogger();
    const report = await runLapse({ ...o, log });
    expect(o.tabs.attached).toEqual([9n]);
    expect(o.tabs.tab.fetched).toEqual([]);
    expect(report).toMatchObject({ start: 'attached', calls: 3, answered: 0, stoppedBy: 'switch', evidence: null });
    expect((await store.load()).tripped).toBe(true);
    expect(lines.some((l) => String(l['msg']).includes('this drill is finished (cured)'))).toBe(true);
  });

  it('refused at 3 of 6 calls, defaulted and cured: a later run under the same DRILL_ID makes no call', async () => {
    const store = new MemoryStateStore();
    const first = drillOptions(store, { drillId: 'd1' });
    first.tabs.tab.respond = (_url, n) => (n <= 3 ? new Response('{}') : Response.json({ error: 'past_due' }, { status: 403 }));
    expect(await runLapse(first)).toMatchObject({ stoppedBy: 'seller_refused', calls: 4, answered: 3 });
    expect((await store.load()).tripped).toBe(false);
    // The seller reports the default; Lapse cures it.
    first.tabs.tab.view = { ...first.tabs.tab.view, status: 'Defaulted', reportedTotal: 2_000_000n };
    expect(await cureLapse({ agent: 'Lapse-1', tabs: first.tabs, store })).toMatchObject({ cured: true });
    expect(await store.load()).toMatchObject({ drillId: 'd1', tabId: '40', calls: 4, tripped: true, cureTx: 'cd'.repeat(32) });
    // RUN_ON_START=run left in place (or set again by mistake) with the same DRILL_ID.
    const again = drillOptions(store, { drillId: 'd1' });
    again.tabs.tab.respond = () => new Response('{}');
    expect(await runLapse(again)).toMatchObject({ start: 'attached', answered: 0, calls: 4 });
    expect(again.tabs.tab.fetched).toEqual([]);
  });

  it('refuses a DRILL_ID an earlier drill used, without reading the chain or saving anything', async () => {
    const used = { drillId: 'a', tabId: '31', calls: 6, cureTx: CURE_25_NOV, tabStatus: 'Active' as const, retiredAt: '2026-11-27T10:00:00.000Z' };
    const store = new MemoryStateStore({ ...INITIAL_STATE, drillId: 'b', tabId: '40', calls: 6, tripped: true, cureTx: 'cd'.repeat(32), past: [used] });
    const o = drillOptions(store, { drillId: 'a' });
    const err = await runLapse(o).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DrillError);
    expect(err).toMatchObject({ code: 'drill_id_used', message: expect.stringMatching(/drill a already ran \(tab 31/) });
    expect(o.chain.read).toEqual([]);
    expect(o.tabs.opened).toEqual([]);
    expect(store.saves).toEqual([]);
  });

  it('refuses to run as Lapse-3, the probe agent, before it touches the state or a tab', async () => {
    const store = new MemoryStateStore();
    const o = drillOptions(store, { agent: 'Lapse-3', drillId: 'd1' });
    const { log, lines } = memoryLogger();
    const err = await runLapse({ ...o, log }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DrillError);
    expect(err).toMatchObject({ code: 'probe_agent' });
    expect(o.tabs.opened).toEqual([]);
    expect(o.tabs.attached).toEqual([]);
    expect(store.saves).toEqual([]);
    expect(lines).toEqual([expect.objectContaining({ level: 'error', code: 'probe_agent', staged: true, agent: 'Lapse-3' })]);
  });

  it('needs the chain to read the previous drill', async () => {
    const o = drillOptions(new MemoryStateStore(state25Nov()), { drillId: 'b' });
    await expect(runLapse({ ...o, chain: undefined } as unknown as RunOptions)).rejects.toThrow(/chain port/);
  });
});

describe('runLapse: default evidence', () => {
  it('six charged calls on one lane: the last voucher acknowledges five', async () => {
    const report = await runLapse(options({ switchAfterCalls: 6 }));
    expect(report.evidence).toEqual({ provableMicroCcd: '5000000', defaultProvable: true });
  });

  it('one call proves nothing, and says so', async () => {
    const { log, lines } = memoryLogger();
    const report = await runLapse(options({ switchAfterCalls: 1, log }));
    expect(report.evidence).toEqual({ provableMicroCcd: '0', defaultProvable: false });
    expect(lines.find((l) => l['level'] === 'error')?.['msg']).toMatch(/cannot prove a default/);
  });

  it('free answers (charge 0) prove nothing either', async () => {
    const o = options({ switchAfterCalls: 4 });
    o.tabs.tab.priceOf = () => 0n;
    expect((await runLapse(o)).evidence).toEqual({ provableMicroCcd: '0', defaultProvable: false });
  });

  it('sums the last acknowledged cumulative of each lane', async () => {
    const o = options({ switchAfterCalls: 5 });
    o.tabs.tab.laneOf = (n) => (n % 2 === 1 ? 0 : 1);
    // lane 0: calls 1, 3, 5 (call 5 acknowledges 2 CCD); lane 1: calls 2, 4 (call 4 acknowledges 1 CCD).
    expect((await runLapse(o)).evidence).toEqual({ provableMicroCcd: '3000000', defaultProvable: true });
  });

  it('a refused call is not evidence', async () => {
    const o = options();
    o.tabs.tab.respond = (_url, n) => (n <= 3 ? new Response('{}') : Response.json({ error: 'past_due' }, { status: 403 }));
    expect((await runLapse(o)).evidence).toEqual({ provableMicroCcd: '2000000', defaultProvable: true });
  });

  it('provableFrom counts as the contract does: recorded or acknowledged per lane, every lane, capped, less what is settled', () => {
    const lanes = (...cumulative: bigint[]) => cumulative.map((c) => ({ seq: 0n, chargedCumulative: c }));
    const view = (over: Partial<TabView>) => tabView({ lanes: lanes(0n, 0n, 0n, 0n), ...over });
    expect(provableFrom(view({ settledTotal: 6n }), new Map([[0, 5n], [1, 3n]]))).toBe(2n);
    expect(provableFrom(view({ settledTotal: 9n }), new Map([[0, 5n]]))).toBe(0n);
    expect(provableFrom(view({}), new Map())).toBe(0n);
    // A lane this run did not move still counts what is recorded on chain for it (a settled earlier cycle).
    expect(provableFrom(view({ lanes: lanes(5n, 3n, 0n, 0n), settledTotal: 8n }), new Map([[0, 7n]]))).toBe(2n);
    // A voucher below what is recorded proves nothing more; a lane past maxLanes is not the tab's.
    expect(provableFrom(view({ lanes: lanes(5n, 0n, 0n, 0n), settledTotal: 5n }), new Map([[0, 4n], [9, 50n]]))).toBe(0n);
    // At most settled + limit.
    expect(provableFrom(view({ limit: 10n, settledTotal: 4n }), new Map([[0, 30n]]))).toBe(10n);
  });

  it("counts an earlier settlement on another lane, as the contract does (a run's own vouchers alone would prove nothing)", async () => {
    // Lane 1 was settled at 3 CCD in an earlier cycle; this run pays on lane 0 only.
    const settled = tabView({ lanes: [{ seq: 0n, chargedCumulative: 0n }, { seq: 3n, chargedCumulative: 3_000_000n }, { seq: 0n, chargedCumulative: 0n }, { seq: 0n, chargedCumulative: 0n }], settledTotal: 3_000_000n });
    const o = options({ switchAfterCalls: 3, tabs: new FakeTabs(new FakeTab(9n, settled)) });
    // Call 3 acknowledges 2 CCD on lane 0; with lane 1's 3 CCD the proven total is 5 CCD, 2 CCD above what is settled.
    expect((await runLapse(o)).evidence).toEqual({ provableMicroCcd: '2000000', defaultProvable: true });
  });

  it('reads the tab again for the proof, and uses its view at open when that read fails', async () => {
    const o = options({ switchAfterCalls: 3 });
    let reads = 0;
    o.tabs.tab.refresh = async () => {
      reads++;
      return tabView({ limit: 1_500_000n });
    };
    // The tab read at the end caps the proof at its limit (1.5 CCD).
    expect((await runLapse(o)).evidence).toEqual({ provableMicroCcd: '1500000', defaultProvable: true });
    expect(reads).toBe(1);
    const { log, lines } = memoryLogger();
    const down = options({ switchAfterCalls: 3, log });
    down.tabs.tab.refresh = async () => Promise.reject(Object.assign(new Error('UNAVAILABLE'), { code: 'unavailable' }));
    expect((await runLapse(down)).evidence).toEqual({ provableMicroCcd: '2000000', defaultProvable: true });
    expect(lines.find((l) => l['level'] === 'warn')?.['msg']).toMatch(/could not be read again/);
  });
});
