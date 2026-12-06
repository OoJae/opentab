/**
 * LOCAL SIMULATION, load: 2,000 paid calls on 16 lanes of one tab, through the real keyd daemons,
 * tab-gate, facilitator and buyer client over HTTP, around FakeBureau and FakeNode.
 *
 * During the burst there is no chain transaction and the buyer wallet's nonce does not move; every
 * voucher, receipt and lane chain is checked from the wire. Then one sponsored settleTab pays
 * exactly the total. The test prints calls per second and peak memory (`[load] LOCAL SIMULATION`
 * line, and the same JSON, with its `label`, to the file named by LOAD_REPORT when set); the figures
 * depend on the machine, and every service shares one event loop here.
 */
import { writeFile } from 'node:fs/promises';
import { CloseVoucherV1Codec, decodeSettleTabParams } from '@opentab/codec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CCD, type Loop, PRICE, startLoop } from '../src/loop.js';
import { burst, receiptedCalls, STRICT, verifyLanes } from './helpers.js';

const CALLS = 2_000;
const LANES = 16;
const CYCLE_MS = 600_000n;
/** What the figures are: one process on one machine, with a fake chain. */
const LOAD_LABEL = 'LOCAL SIMULATION: every service in one process on one event loop, fake chain (FakeBureau); the figures vary with the machine and say little about a deployment';

let loop: Loop;

beforeAll(async () => {
  loop = await startLoop();
});

afterAll(async () => {
  await loop.close();
});

describe('load: 2,000 calls on one tab', () => {
  it('pays 2,000 calls on 16 lanes with zero chain transactions, then settles the exact total once', async () => {
    const { clientA, node, bureau, buyerA, seller1, sponsor, gate1Url, upstream } = loop;
    const { tab } = await clientA.openTab({ url: gate1Url, sellerToken: seller1.token, limit: 50n * CCD, cycleMs: CYCLE_MS, maxLanes: LANES, maxPricePerCall: PRICE });
    loop.clock.advance(1_000);
    const sentBefore = node.sent.length;
    const nonceBefore = node.nonceOf(buyerA.wallet.address);
    const servedBefore = upstream.served();
    const wireBefore = loop.wire.length;

    const base = process.memoryUsage();
    const peak = { rss: base.rss, heapUsed: base.heapUsed };
    const sample = (): void => {
      const m = process.memoryUsage();
      peak.rss = Math.max(peak.rss, m.rss);
      peak.heapUsed = Math.max(peak.heapUsed, m.heapUsed);
    };
    const sampler = setInterval(sample, 20);
    const started = performance.now();
    const responses = await burst(tab, gate1Url, CALLS, LANES);
    const seconds = (performance.now() - started) / 1_000;
    clearInterval(sampler);
    sample();

    expect(responses.filter((r) => r.status !== 200)).toEqual([]);
    expect(responses).toHaveLength(CALLS);
    // Zero chain transactions, the buyer wallet's nonce unchanged, every call served once upstream.
    expect(node.sent.length).toBe(sentBefore);
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonceBefore);
    expect(upstream.served() - servedBefore).toBe(CALLS);

    const records = loop.wire.slice(wireBefore);
    const calls = receiptedCalls(records);
    expect(calls).toHaveLength(CALLS);
    const summary = verifyLanes(calls, { tabId: tab.tabId, buyerKey: buyerA.publicKey, sellerKey: seller1.publicKey, charge: () => PRICE });
    expect(summary.receipts).toBe(CALLS);
    expect([...summary.lanes.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: LANES }, (_, i) => i));
    const due = BigInt(CALLS) * PRICE;
    expect(summary.total).toBe(due);
    expect(tab.status()).toMatchObject({ receiptedTotal: due, settledTotal: 0n, calls: CALLS });
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
    const sellerSide = await loop.gate1.engine.laneSnapshot(tab.tabId);
    expect(sellerSide.reduce((sum, r) => sum + r.receipt.chargedCumulative, 0n)).toBe(due);

    // One sponsored settleTab pays exactly the total.
    const sellerBefore = node.balanceOf(seller1.wallet.address);
    const walletBefore = node.balanceOf(buyerA.wallet.address);
    loop.clock.advance(1_000);
    const settleStarted = performance.now();
    const s = await tab.settle();
    const settleMs = performance.now() - settleStarted;
    expect(s).toMatchObject({ cycle: 0, total: due, amount: due, acked: true });
    expect(CloseVoucherV1Codec.verify(s!.close, s!.closeSig, buyerA.publicKey, STRICT)).toBe(true);
    expect(node.sent.length).toBe(sentBefore + 1);
    const tx = node.sent.at(-1)!;
    expect(tx).toMatchObject({ hash: s!.txHash, receiveName: 'tab_bureau.settleTab', sender: buyerA.wallet.address, sponsor: sponsor.address, amount: due, ok: true });
    expect(decodeSettleTabParams(tx.parameter!).close.total).toBe(due);
    expect(tx.events).toContainEqual({ type: 'TabSettled', tabId: tab.tabId, cycle: 0, onTime: true, acked: true });
    expect(node.balanceOf(seller1.wallet.address) - sellerBefore).toBe(due);
    expect(walletBefore - node.balanceOf(buyerA.wallet.address)).toBe(due);
    expect(bureau.state.balance).toBe(0n);
    expect(bureau.tabOf(tab.tabId)).toMatchObject({ settledTotal: due, lastSettledCycle: 0, status: 'Active' });
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonceBefore + 1n);
    // The facilitator's ledger: one redemption for 2,000 paid calls.
    expect(await loop.ledger.findByTxHash(tx.hash)).toMatchObject({ kind: 'redeem', status: 'finalized', paidCalls: BigInt(CALLS), amountMicroCcd: due });
    expect(await tab.settle()).toBeNull();

    const mib = (bytes: number): number => Math.round((bytes / 2 ** 20) * 10) / 10;
    const report = {
      label: LOAD_LABEL,
      calls: CALLS,
      lanes: LANES,
      seconds: Math.round(seconds * 100) / 100,
      callsPerSecond: Math.round(CALLS / seconds),
      settleMs: Math.round(settleMs),
      rssMiB: { before: mib(base.rss), peak: mib(peak.rss) },
      heapUsedMiB: { before: mib(base.heapUsed), peak: mib(peak.heapUsed) },
      maxRssMiB: mib(process.resourceUsage().maxRSS * 1024),
    };
    // Every figure the test prints or writes carries the label, so none is quoted as a deployment's.
    expect(report.label.startsWith('LOCAL SIMULATION')).toBe(true);
    console.log(`[load] LOCAL SIMULATION ${JSON.stringify(report)}`);
    const out = process.env['LOAD_REPORT'];
    if (out !== undefined && out !== '') await writeFile(out, `${JSON.stringify({ ...report, at: new Date().toISOString(), node: process.version }, null, 2)}\n`);
  }, 240_000);
});
