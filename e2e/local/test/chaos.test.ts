/**
 * LOCAL SIMULATION, chaos: the local loop (real keyd, tab-gate, facilitator and buyer client over
 * HTTP, FakeBureau and FakeNode for the chain) with processes stopped and restarted at the worst
 * moments, and faults injected during bursts.
 *
 * - The facilitator stops in the middle of a settleTab redemption (after the node took the
 *   sponsored transaction and before the facilitator recorded it; before submission; while it
 *   waits for finalization) and a new process takes over the same ledger. Nothing is submitted
 *   twice, the settlement is not lost, the ledger converges and the buyer sees one settlement.
 * - Seller 1's tab-gate restarts mid-burst on its persisted SQLite receipt store (drained, and
 *   killed with calls in flight). Lanes resume and nothing is charged twice.
 * - The upstream answers 429 and the node answers UNAVAILABLE during a burst. Calls are refused
 *   cleanly, no lane gets stuck and every served call is charged once.
 *
 * A stopped process is simulated in-process: a chain hook (or the upstream) holds it forever, its
 * connections are cut, and nothing routes to it again, so it never runs another line.
 */
import type { Tab } from '@opentab/client';
import { decodeSettleTabParams } from '@opentab/codec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CCD, type Loop, PRICE, startLoop, type WireRecord } from '../src/loop.js';
import { burst, closuresFrom, receiptedCalls, refusedVouchers, statuses, until, verifyLanes } from './helpers.js';

const CYCLE_MS = 600_000n;
const LANES = 16;
const SETTLE_TAB = 'tab_bureau.settleTab';

/** A hook that never returns: the process holding it is, for every purpose, stopped. */
const stop = (): Promise<never> => new Promise<never>(() => {});

async function openTab(loop: Loop): Promise<Tab> {
  const { tab } = await loop.clientA.openTab({
    url: loop.gate1Url,
    sellerToken: loop.seller1.token,
    limit: 10n * CCD,
    cycleMs: CYCLE_MS,
    maxLanes: LANES,
    maxPricePerCall: PRICE,
  });
  return tab;
}

/** The settleTab transactions the node took for `tabId`. */
function settlements(loop: Loop, tabId: bigint) {
  return loop.node.sent.filter((t) => t.receiveName === SETTLE_TAB && decodeSettleTabParams(t.parameter!).close.tabId === tabId);
}

function json(record: WireRecord): { error?: string } {
  return JSON.parse(Buffer.from(record.body).toString('utf8')) as { error?: string };
}

describe('chaos: the facilitator restarts in the middle of a settleTab redemption', () => {
  let loop: Loop;
  beforeAll(async () => {
    loop = await startLoop();
  });
  afterAll(async () => {
    await loop.close();
  });

  /** A fresh tab with 48 receipted calls; returns it with the amount due. */
  async function tabWithCalls(): Promise<{ tab: Tab; due: bigint }> {
    const tab = await openTab(loop);
    loop.clock.advance(1_000);
    expect(statuses(await burst(tab, loop.gate1Url, 48, LANES))).toEqual({ 200: 48 });
    loop.clock.advance(1_000);
    return { tab, due: 48n * PRICE };
  }

  it('stopped after the node took the settleTab, before recording it: one settlement, recorded at restart; the same request returns it', async () => {
    const { node, buyerA, seller1 } = loop;
    const { tab, due } = await tabWithCalls();
    const nonce = node.nonceOf(buyerA.wallet.address);
    const sellerBefore = node.balanceOf(seller1.wallet.address);

    let held = false;
    node.afterSend = async (sent) => {
      if (sent.receiveName !== SETTLE_TAB || held) return;
      held = true;
      await stop();
    };
    const settling = tab.settle();
    await until('the settleTab on chain', () => held);
    const report = await loop.restartFacilitator();
    node.afterSend = null;
    await expect(settling).rejects.toMatchObject({ code: 'facilitator_unreachable' });
    // The new process found the transaction on chain and recorded its outcome without any retry.
    expect(report).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });

    // On chain once: one settleTab, one nonce, the seller wallet paid exactly the amount due.
    const txs = settlements(loop, tab.tabId);
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ sender: buyerA.wallet.address, amount: due, ok: true });
    expect(txs[0]!.events).toContainEqual({ type: 'TabSettled', tabId: tab.tabId, cycle: 0, onTime: true, acked: true });
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonce + 1n);
    expect(node.balanceOf(seller1.wallet.address) - sellerBefore).toBe(due);
    // The ledger converged: nothing unfinished, one finalized redemption with its paid calls.
    expect(await loop.ledger.unfinished(['redeem', 'sponsor_submit', 'relay'])).toEqual([]);
    expect(await loop.ledger.findByTxHash(txs[0]!.hash)).toMatchObject({ kind: 'redeem', status: 'finalized', paidCalls: 48n, amountMicroCcd: due });

    // The buyer sees one settlement: resending the request it never got an answer to returns that
    // transaction, the tab reads settled, and a new settle finds nothing due.
    const unanswered = loop.facilitatorWire.filter((r) => r.path === '/redeem').at(-1)!;
    expect(unanswered.status).toBeNull();
    const resent = await fetch(`${loop.facilitatorUrl}/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: unanswered.body! });
    expect(resent.status).toBe(200);
    expect(await resent.json()).toMatchObject({ txHash: txs[0]!.hash, amount: due.toString() });
    expect(await tab.settle()).toBeNull();
    expect(tab.status()).toMatchObject({ settledTotal: due, outstanding: 0n });
    expect(settlements(loop, tab.tabId)).toHaveLength(1);
  });

  it('stopped before submission: nothing reached the chain, the reservation is released at restart, and the buyer settles once', async () => {
    const { node, buyerA, seller1 } = loop;
    const { tab, due } = await tabWithCalls();
    const nonce = node.nonceOf(buyerA.wallet.address);
    const sellerBefore = node.balanceOf(seller1.wallet.address);

    let held = false;
    node.beforeSend = async (tx) => {
      if (tx.receiveName !== SETTLE_TAB || held) return;
      held = true;
      await stop();
    };
    const settling = tab.settle();
    await until('the settleTab at the node', () => held);
    const report = await loop.restartFacilitator();
    node.beforeSend = null;
    await expect(settling).rejects.toMatchObject({ code: 'facilitator_unreachable' });
    expect(report).toEqual({ finalized: 0, rejected: 0, released: 1, pending: 0 });
    expect(settlements(loop, tab.tabId)).toHaveLength(0);
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonce);

    // The buyer settles again a little later: one settleTab pays exactly the amount due.
    loop.clock.advance(2_000);
    const s = await tab.settle();
    expect(s).toMatchObject({ cycle: 0, amount: due, total: due, acked: true });
    const txs = settlements(loop, tab.tabId);
    expect(txs).toHaveLength(1);
    expect(txs[0]!.hash).toBe(s!.txHash);
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonce + 1n);
    expect(node.balanceOf(seller1.wallet.address) - sellerBefore).toBe(due);
    expect(await loop.ledger.unfinished(['redeem', 'sponsor_submit', 'relay'])).toEqual([]);
    expect(await loop.ledger.findByTxHash(s!.txHash)).toMatchObject({ status: 'finalized', paidCalls: 48n });
    expect(tab.status()).toMatchObject({ settledTotal: due, outstanding: 0n });
  });

  it('stopped while waiting for finalization: the outcome is recorded at restart, and the settlement is not repeated', async () => {
    const { node, buyerA } = loop;
    const { tab, due } = await tabWithCalls();
    const nonce = node.nonceOf(buyerA.wallet.address);

    let held = false;
    node.beforeFinalization = async () => {
      if (held) return;
      held = true;
      await stop();
    };
    const settling = tab.settle();
    await until('the finalization wait', () => held);
    node.beforeFinalization = null;
    const report = await loop.restartFacilitator();
    await expect(settling).rejects.toMatchObject({ code: 'facilitator_unreachable' });
    expect(report).toEqual({ finalized: 1, rejected: 0, released: 0, pending: 0 });
    const txs = settlements(loop, tab.tabId);
    expect(txs).toHaveLength(1);
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonce + 1n);
    expect(await loop.ledger.findByTxHash(txs[0]!.hash)).toMatchObject({ status: 'finalized', paidCalls: 48n, amountMicroCcd: due });
    expect(await tab.settle()).toBeNull();
    expect(tab.status()).toMatchObject({ settledTotal: due, outstanding: 0n });
  });
});

describe('chaos: the tab-gate restarts mid-burst on its persisted receipt store', () => {
  let loop: Loop;
  beforeAll(async () => {
    loop = await startLoop();
  });
  afterAll(async () => {
    await loop.close();
  });

  /** Settles the tab and checks it paid exactly `due`, the seller's books and the buyer's agreeing. */
  async function settlesExactly(tab: Tab, due: bigint): Promise<void> {
    const snapshot = await loop.gate1.engine.laneSnapshot(tab.tabId);
    expect(snapshot.reduce((sum, r) => sum + r.receipt.chargedCumulative, 0n)).toBe(due);
    expect(tab.status()).toMatchObject({ receiptedTotal: due });
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
    loop.clock.advance(1_000);
    const before = loop.node.balanceOf(loop.seller1.wallet.address);
    const s = await tab.settle();
    expect(s).toMatchObject({ amount: due, total: due, acked: true });
    expect(settlements(loop, tab.tabId)).toHaveLength(1);
    expect(loop.node.balanceOf(loop.seller1.wallet.address) - before).toBe(due);
  }

  it('drained restart: calls in flight finish, the next ones reach the new process, no voucher is refused and nothing is charged twice', async () => {
    const tab = await openTab(loop);
    loop.clock.advance(1_000);
    const wireBefore = loop.wire.length;
    const servedBefore = loop.upstream.served();
    const CALLS = 480;
    const running = burst(tab, loop.gate1Url, CALLS, LANES);
    await until('a third of the burst', () => loop.upstream.served() - servedBefore >= CALLS / 3);
    await loop.restartGate1();
    const restartedAt = loop.wire.length;
    const responses = await running;

    expect(statuses(responses)).toEqual({ 200: CALLS });
    const records = loop.wire.slice(wireBefore);
    expect(refusedVouchers(records).size).toBe(0);
    const calls = receiptedCalls(records);
    const summary = verifyLanes(calls, { tabId: tab.tabId, buyerKey: loop.buyerA.publicKey, sellerKey: loop.seller1.publicKey, charge: () => PRICE });
    expect(summary.receipts).toBe(CALLS);
    expect(summary.total).toBe(BigInt(CALLS) * PRICE);
    // Both processes served: lanes went on across the restart from the receipts in the store.
    expect(restartedAt - wireBefore).toBeGreaterThan(0);
    expect(loop.wire.length - restartedAt).toBeGreaterThan(0);
    await settlesExactly(tab, BigInt(CALLS) * PRICE);
  }, 120_000);

  it('killed with a call in flight on every lane, back after the pending timeout: the replayed vouchers are served once and every lane resumes', async () => {
    const tab = await openTab(loop);
    loop.clock.advance(1_000);
    const wireBefore = loop.wire.length;
    expect(statuses(await burst(tab, loop.gate1Url, 160, LANES))).toEqual({ 200: 160 });

    // Sixteen calls reach the upstream and hang there: the gate has claimed them, with no receipt.
    let hung = 0;
    loop.upstream.fault = () => {
      hung++;
      return stop();
    };
    const inFlight = burst(tab, loop.gate1Url, LANES, LANES, { start: 160 });
    await until('a call in flight on every lane', () => hung === LANES);
    loop.upstream.fault = null;
    // The gate is down longer than the seller's pending timeout, so the dead process's claims are
    // stale when the new one starts (a quick restart is the next test).
    loop.clock.advance(Number(loop.gate1.engine.config.pendingTimeoutMs) + 1_000);
    await loop.restartGate1({ crash: true });

    // The buyer resends each unanswered voucher; the new process serves it once.
    expect(statuses(await inFlight)).toEqual({ 200: LANES });
    expect(statuses(await burst(tab, loop.gate1Url, 64, LANES, { start: 176 }))).toEqual({ 200: 64 });
    const records = loop.wire.slice(wireBefore);
    const summary = verifyLanes(receiptedCalls(records), { tabId: tab.tabId, buyerKey: loop.buyerA.publicKey, sellerKey: loop.seller1.publicKey, charge: () => PRICE });
    expect(summary.receipts).toBe(160 + LANES + 64);
    expect(summary.total).toBe(BigInt(160 + LANES + 64) * PRICE);
    await settlesExactly(tab, BigInt(160 + LANES + 64) * PRICE);
  }, 120_000);

  it('killed with a call in flight on every lane and back at once: nothing is charged twice, and every lane serves again once the dead calls are stale', async () => {
    const tab = await openTab(loop);
    loop.clock.advance(1_000);
    const wireBefore = loop.wire.length;
    expect(statuses(await burst(tab, loop.gate1Url, 160, LANES))).toEqual({ 200: 160 });

    let hung = 0;
    loop.upstream.fault = () => {
      hung++;
      return stop();
    };
    const inFlight = burst(tab, loop.gate1Url, LANES, LANES, { start: 160 });
    await until('a call in flight on every lane', () => hung === LANES);
    loop.upstream.fault = null;
    await loop.restartGate1({ crash: true });

    // Each unanswered voucher is resent to the new process. While the dead process's claim is
    // fresh, the new process answers 409 without a receipt (see e2e/local/README.md, open issue).
    const first = await inFlight;
    for (const r of first) expect([200, 409]).toContain(r.status);
    const refusedRecords = loop.wire.slice(wireBefore).filter((r) => r.paymentSignature !== null && r.paymentResponse === null);
    for (const r of refusedRecords) {
      expect(r.status).toBe(409);
      expect(['voucher_in_flight', 'lane_busy']).toContain(json(r).error);
    }

    // Time passes on the seller's clock beyond the pending timeout; the buyer resyncs its lanes from
    // the seller's snapshot and calls on. Every lane serves again.
    loop.clock.advance(Number(loop.gate1.engine.config.pendingTimeoutMs) + 1_000);
    await tab.resync();
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
    const after = await burst(tab, loop.gate1Url, 64, LANES, { start: 176 });
    expect(statuses(after)).toEqual({ 200: 64 });

    // Nothing was charged twice: one receipt per lane position, zero-charge receipts closing the
    // calls the dead process never answered, and the books add up to the served calls.
    const records = loop.wire.slice(wireBefore);
    const served = 160 + first.filter((r) => r.status === 200).length + 64;
    const summary = verifyLanes(
      receiptedCalls(records),
      { tabId: tab.tabId, buyerKey: loop.buyerA.publicKey, sellerKey: loop.seller1.publicKey, charge: () => PRICE },
      closuresFrom(records),
    );
    expect(summary.total).toBe(BigInt(served) * PRICE);
    await settlesExactly(tab, BigInt(served) * PRICE);
  }, 120_000);
});

describe('chaos: upstream 429s and node UNAVAILABLE during a burst', () => {
  let loop: Loop;
  beforeAll(async () => {
    loop = await startLoop();
  });
  afterAll(async () => {
    await loop.close();
  });

  it('refuses cleanly: 429 answers carry a zero-charge receipt, 503 chain_unavailable carries none, no lane gets stuck, every served call is charged once', async () => {
    const { node, upstream, gate1Url } = loop;
    const tab = await openTab(loop);
    loop.clock.advance(1_000);
    const wireBefore = loop.wire.length;
    // Every lane holds a receipt before the faults start.
    expect(statuses(await burst(tab, gate1Url, 32, LANES))).toEqual({ 200: 32 });

    const servedBefore = upstream.served();
    let upstreamCalls = 0;
    let rateLimited = 0;
    upstream.fault = () => {
      upstreamCalls++;
      // Every 10th call also drops the gate's check_spend cache, so the next calls read the node.
      if (upstreamCalls % 10 === 0) loop.gate1.gate.invalidateAll();
      if (upstreamCalls % 7 !== 0) return null;
      rateLimited++;
      return new Response(JSON.stringify({ error: 'rate_limited', message: 'slow down' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '1' },
      });
    };
    // One node read in three fails the way the public node's HTTP 429 reaches a gRPC client.
    let reads = 0;
    let unavailable = 0;
    node.sellerReadFault = () => {
      if (++reads % 3 !== 0) return null;
      unavailable++;
      return Object.assign(new Error('14 UNAVAILABLE: Received HTTP status code 429'), { code: 'UNAVAILABLE' });
    };
    const CALLS = 600;
    const responses = await burst(tab, gate1Url, CALLS, LANES, { start: 32 });
    upstream.fault = null;
    node.sellerReadFault = null;

    const count = statuses(responses);
    expect(Object.keys(count).sort()).toEqual(['200', '429', '503']);
    expect(count[429]).toBe(rateLimited);
    expect(unavailable).toBeGreaterThan(0);
    // The API served exactly the 200s; nothing else reached it.
    expect(upstream.served() - servedBefore).toBe(count[200]);

    const records = loop.wire.slice(wireBefore);
    // Refused before the books: 503 chain_unavailable, no receipt.
    const refused = records.filter((r) => r.paymentSignature !== null && r.paymentResponse === null);
    expect(refused.length).toBe(count[503]);
    for (const r of refused) expect({ status: r.status, error: json(r).error }).toEqual({ status: 503, error: 'chain_unavailable' });
    // Served: 200 charged the price, 429 charged 0; one receipt per lane position.
    const summary = verifyLanes(receiptedCalls(records), {
      tabId: tab.tabId,
      buyerKey: loop.buyerA.publicKey,
      sellerKey: loop.seller1.publicKey,
      charge: (status) => (status === 200 ? PRICE : 0n),
    });
    expect(summary.receipts).toBe(32 + count[200]! + count[429]!);
    const due = BigInt(32 + count[200]!) * PRICE;
    expect(summary.total).toBe(due);
    expect(tab.status()).toMatchObject({ receiptedTotal: due });

    // No lane is stuck: every lane serves again at once.
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
    expect(statuses(await burst(tab, gate1Url, 64, LANES, { start: 632 }))).toEqual({ 200: 64 });
    const total = due + 64n * PRICE;
    const snapshot = await loop.gate1.engine.laneSnapshot(tab.tabId);
    expect(snapshot.reduce((sum, r) => sum + r.receipt.chargedCumulative, 0n)).toBe(total);
    loop.clock.advance(1_000);
    expect(await tab.settle()).toMatchObject({ amount: total, total, acked: true });
    expect(settlements(loop, tab.tabId)).toHaveLength(1);
  }, 120_000);
});
