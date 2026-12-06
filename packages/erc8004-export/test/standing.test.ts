/**
 * paymentReliability (src/standing.ts) and the event collection (src/collect.ts): the rules over
 * synthetic events, and a golden over the recorded testnet events of Scout (1492) at the window
 * ending 2026-12-05T00:00:00Z.
 */
import type { BureauEvent } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { collectStandingEvents } from '../src/collect.js';
import { computeStanding, percent, type StandingEvent } from '../src/standing.js';
import { AT, recordedBlock, recordedCcd, recordedLocator, recordedWindow, standardWorld } from './world.js';

const WINDOW = { fromMs: AT('2026-11-05T00:00:00Z'), toMs: AT('2026-12-05T00:00:00Z') };
let n = 0;
function ev(iso: string, event: BureauEvent, index = 0): StandingEvent {
  const t = AT(iso);
  return { event, txHash: `tx${String(n++).padStart(4, '0')}`, blockHash: 'b', blockHeight: t / 1000n, blockTime: t, index };
}
const opened = (tabId: bigint, lineId = 3n, sellerToken = 1494n) => ev('2026-11-01T00:00:00Z', { type: 'TabOpened', tabId, lineId, sellerToken });
const settled = (iso: string, tabId: bigint, cycle: number, onTime = true, acked = true) => ev(iso, { type: 'TabSettled', tabId, cycle, onTime, acked });
const LINES = new Set([3n]);
const day = (d: number) => `2026-11-${String(d).padStart(2, '0')}T12:00:00Z`;
const run = (events: StandingEvent[], extra: Partial<Parameters<typeof computeStanding>[0]> = {}) =>
  computeStanding({ events, buyerLines: LINES, sellerToken: 1494n, window: WINDOW, ...extra });

function cycles(count: number, late: number[] = []): StandingEvent[] {
  return [opened(33n), ...Array.from({ length: count }, (_, c) => settled(day(6 + (c % 20)), 33n, c, !late.includes(c)))];
}

describe('computeStanding', () => {
  it('posts 100.00% for on-time acknowledged cycles', () => {
    const s = run(cycles(5));
    expect(s).toMatchObject({ settledCycles: 5, onTimeAckedCycles: 5, eligible: true, value: 10000, share: 10000, reasons: [] });
  });

  it('posts at exactly 90.00% and never below', () => {
    expect(run(cycles(20, [7])).value).toBe(9500);
    expect(run(cycles(10, [7])).value).toBe(9000);
    const below = run(cycles(11, [3, 7]));
    expect(below.share).toBe(8181);
    expect(below.eligible).toBe(false);
    expect(below.value).toBeNull();
    expect(below.reasons).toEqual(['9 of 11 cycles on time and acknowledged (81.81%), below 90.00%']);
  });

  it('counts an unacknowledged cycle as not on time', () => {
    const s = run([opened(33n), settled(day(6), 33n, 0), settled(day(7), 33n, 1, true, false), settled(day(8), 33n, 2)]);
    expect(s.onTimeAckedCycles).toBe(2);
    expect(s.value).toBeNull();
  });

  it('needs at least minCycles cycles (default 3, configurable)', () => {
    expect(run(cycles(2)).reasons).toEqual(['2 settled cycles in the window, fewer than 3']);
    expect(run(cycles(2), { minCycles: 2 }).value).toBe(10000);
    expect(run(cycles(3), { minCycles: 4 }).eligible).toBe(false);
    expect(() => run(cycles(3), { minCycles: 0 })).toThrow(/minCycles/);
    expect(run([opened(33n)]).reasons).toEqual(['0 settled cycles in the window, fewer than 3']);
  });

  it('uses the first TabSettled of a cycle, in block order', () => {
    const late = settled(day(6), 33n, 0, false);
    const again = settled(day(7), 33n, 0, true);
    const s = run([opened(33n), again, late, settled(day(8), 33n, 1), settled(day(9), 33n, 2)]);
    expect(s.settledCycles).toBe(3);
    expect(s.onTimeAckedCycles).toBe(2);
    expect(s.settlements[0]?.txHash).toBe(late.txHash);
  });

  it('takes the window as [from, to): a cycle first settled before it does not count', () => {
    const atFrom = settled('2026-11-05T00:00:00Z', 33n, 1);
    const beforeFrom = settled('2026-11-04T23:59:59Z', 33n, 0);
    const atTo = settled('2026-12-05T00:00:00Z', 33n, 9);
    const s = run([opened(33n), beforeFrom, atFrom, settled(day(10), 33n, 2), settled(day(11), 33n, 3), atTo]);
    expect(s.settlements.map((x) => x.cycle)).toEqual([1, 2, 3]);
    // A re-settlement inside the window of a cycle first settled before it still does not count.
    const resettled = run([opened(33n), beforeFrom, settled(day(6), 33n, 0), atFrom, settled(day(10), 33n, 2), settled(day(11), 33n, 3)]);
    expect(resettled.settlements.map((x) => x.cycle)).toEqual([1, 2, 3]);
  });

  it("ignores other sellers' tabs and other buyers' lines", () => {
    const s = run([...cycles(3), opened(35n, 3n, 1495n), settled(day(9), 35n, 0, false), opened(40n, 4n, 1494n), settled(day(9), 40n, 0, false)]);
    expect(s.settledCycles).toBe(3);
    expect(s.value).toBe(10000);
  });

  it('stops on an open default on any of the buyer’s tabs, with any seller', () => {
    const def = ev(day(20), { type: 'DefaultReported', tabId: 35n, evidenceHash: new Uint8Array(32) });
    const s = run([...cycles(5), opened(35n, 3n, 1495n), def]);
    expect(s.openDefaults).toBe(1);
    expect(s.defaultsInWindow).toBe(1);
    expect(s.eligible).toBe(false);
    expect(s.reasons).toEqual(['1 open default', '1 default reported in the window']);
  });

  it('stops on a cured default in the window, and allows one cured before the window', () => {
    const def = (iso: string) => ev(iso, { type: 'DefaultReported', tabId: 35n, evidenceHash: new Uint8Array(32) });
    const cure = (iso: string) => ev(iso, { type: 'DefaultCured', tabId: 35n });
    const inWindow = run([...cycles(5), opened(35n, 3n, 1495n), def(day(20)), cure(day(21))]);
    expect(inWindow.openDefaults).toBe(0);
    expect(inWindow.reasons).toEqual(['1 default reported in the window']);
    const before = run([...cycles(5), opened(35n, 3n, 1495n), def('2026-10-20T00:00:00Z'), cure('2026-10-21T00:00:00Z')]);
    expect(before.eligible).toBe(true);
    const uncuredBefore = run([...cycles(5), opened(35n, 3n, 1495n), def('2026-10-20T00:00:00Z')]);
    expect(uncuredBefore.reasons).toEqual(['1 open default']);
  });

  it('ignores events at or after the window’s end', () => {
    const def = ev('2026-12-05T00:00:00Z', { type: 'DefaultReported', tabId: 33n, evidenceHash: new Uint8Array(32) });
    expect(run([...cycles(5), def]).eligible).toBe(true);
  });

  it('stops on a standing flag', () => {
    expect(run(cycles(5), { flagged: true }).reasons).toEqual(['a standing flag is set']);
  });

  it('formats percentages with two decimals', () => {
    expect(percent(9500)).toBe('95.00%');
    expect(percent(9473)).toBe('94.73%');
    expect(percent(10000)).toBe('100.00%');
  });
});

describe('collectStandingEvents over the recorded testnet answers (golden)', () => {
  const window = recordedWindow();

  it("finds Scout's line 3, its tabs, and every located settlement on the node", async () => {
    const c = await collectStandingEvents(recordedCcd(), recordedLocator(), 1492n, recordedBlock(2));
    expect(c.problems).toEqual([]);
    expect([...c.buyerLines]).toEqual([3n]);
    expect([...c.tabs.keys()]).toEqual([32n, 33n, 35n, 46n, 48n]);
    expect(c.events.filter((e) => e.event.type === 'TabSettled')).toHaveLength(12);
  });

  it('gives Meter 9 of 10 cycles (90.00%): a post of 9000; Notary 2 cycles: no post', async () => {
    const c = await collectStandingEvents(recordedCcd(), recordedLocator(), 1492n, recordedBlock(2));
    const meter = computeStanding({ events: c.events, buyerLines: c.buyerLines, sellerToken: 1494n, window });
    expect(meter).toMatchObject({ settledCycles: 10, onTimeAckedCycles: 9, share: 9000, openDefaults: 0, defaultsInWindow: 0, eligible: true, value: 9000 });
    expect(meter.settlements.map((s) => `${s.tab}/${s.cycle}${s.onTime ? '' : ' late'}`)).toEqual([
      '32/0',
      '33/0 late',
      '33/3',
      '33/10',
      '33/17',
      '33/18',
      '33/32',
      '33/33',
      '46/0',
      '33/155',
    ]);
    const notary = computeStanding({ events: c.events, buyerLines: c.buyerLines, sellerToken: 1495n, window });
    expect(notary).toMatchObject({ settledCycles: 2, onTimeAckedCycles: 2, share: 10000, eligible: false, reasons: ['2 settled cycles in the window, fewer than 3'] });
    // With the late cycle out of the window (from 26 Nov), Meter's cycles would all be on time.
    const later = computeStanding({ events: c.events, buyerLines: c.buyerLines, sellerToken: 1494n, window: { fromMs: window.fromMs + 21n * 86_400_000n, toMs: window.toMs } });
    expect(later).toMatchObject({ settledCycles: 5, onTimeAckedCycles: 5, value: 10000 });
  });

  it('fails closed when the indexer misses a tab’s last settlement', async () => {
    const locator = { tabTxs: async (tab: bigint) => (await recordedLocator().tabTxs(tab)).filter((h) => !h.startsWith('c0b1c063')) };
    const c = await collectStandingEvents(recordedCcd(), locator, 1492n, recordedBlock(2));
    expect(c.problems).toEqual(["tab 33's last settlement (cycle 155) was not located"]);
  });
});

describe('collectStandingEvents over a synthetic world', () => {
  it('reports a located transaction the node does not have, and a failed one', async () => {
    const w = standardWorld();
    w.located.set(0n, [...(w.located.get(0n) ?? []), 'ff'.repeat(32)]);
    w.tx('2026-11-29T00:00:00Z', [{ type: 'TabSettled', tabId: 1n, cycle: 9, onTime: true, acked: true }], { ok: false });
    const end = await w.blockAtHeight((AT('2026-12-05T00:00:00Z') - AT('2026-01-01T00:00:00Z')) / 2000n - 1n);
    const c = await collectStandingEvents(w, w.locator(), 1492n, end);
    expect(c.problems).toContain(`transaction ${'ff'.repeat(32)} (tab 0) is not finalized on the node`);
    expect(c.problems.some((p) => p.includes('failed on chain'))).toBe(true);
  });

  it('reports a Defaulted tab whose default the indexer did not locate', async () => {
    const w = standardWorld();
    w.tx('2026-11-25T00:00:00Z', [{ type: 'DefaultReported', tabId: 1n, evidenceHash: new Uint8Array(32) }], { hidden: true });
    const end = await w.blockAtHeight((AT('2026-12-05T00:00:00Z') - AT('2026-01-01T00:00:00Z')) / 2000n - 1n);
    const c = await collectStandingEvents(w, w.locator(), 1492n, end);
    expect(c.problems).toEqual(['tab 1 is Defaulted on chain, but the located events say no open default']);
  });
});
