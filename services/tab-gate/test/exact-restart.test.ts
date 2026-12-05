/**
 * A tab-gate that stops between settling an exact payment and delivering its call. The delivery
 * state of each payment is on disk (`SqliteExactDeliveryStore`, a table in the seller's SQLite
 * file), so the next process serves the paid call once and refuses every later replay, also after
 * further restarts.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PaymentRequirements } from '@x402/core/types';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELIVERY_CLAIM_MAX_MS, exactPayment, exactPaymentBinding, exactPaymentId, exactPayload, ExactPaymentLog, MemoryExactDeliveryStore, SqliteExactDeliveryStore, type ExactDeliveryStore } from '../src/index.js';
import { IdempotentFacilitator } from './exactFacilitator.js';
import { decodeB64, EXACT_PRICE, exactHeader, NETWORK, PAY_TO, SELLER_TOKEN } from './helpers.js';

const requirement: PaymentRequirements = {
  scheme: 'exact',
  network: NETWORK as PaymentRequirements['network'],
  asset: 'CCD',
  amount: EXACT_PRICE,
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { feePayer: PAY_TO, sellerToken: SELLER_TOKEN.toString() },
};

let dir: string;
const stores: SqliteExactDeliveryStore[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tabgate-exact-'));
});

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One gate process over the shared SQLite file. */
function proc(fac: IdempotentFacilitator, served: { calls: number }) {
  const store = new SqliteExactDeliveryStore(join(dir, 'tab-gate.sqlite'));
  stores.push(store);
  const app = new Hono();
  app.use(exactPayment(fac.offer, () => requirement, new ExactPaymentLog({ store })));
  app.get('/x', () => {
    served.calls++;
    return new Response(`paid body ${served.calls}`);
  });
  return { app, store, pay: (header: string) => app.request('/x', { headers: { 'PAYMENT-SIGNATURE': header } }) };
}

function idOf(header: string): string {
  const payload = exactPayload(header);
  const id = payload === null ? null : exactPaymentId(payload);
  if (id === null) throw new Error('not an exact payment');
  return id;
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

describe('a tab-gate restart between settlement and delivery', () => {
  it('serves the payment once when the process stopped while waiting for /settle', async () => {
    const fac = new IdempotentFacilitator();
    const served = { calls: 0 };
    const header = exactHeader({ marker: 'stopped-in-settle' });
    const old = proc(fac, served);
    fac.settleFault = 'hang';
    // The old process never answers: it stops while the facilitator settles.
    void old.pay(header);
    await until(() => fac.transfers === 1);
    expect(old.store.get(idOf(header))).toMatchObject({ state: 'pending', transaction: null });

    const next = proc(fac, served);
    const res = await next.pay(header);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('paid body 2');
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: '01'.repeat(32) });
    expect(fac.transfers).toBe(1);
    expect(next.store.get(idOf(header))).toMatchObject({ state: 'delivered', transaction: '01'.repeat(32) });

    // Every later process refuses the replay from its own records, with the settlement, and serves nothing.
    const posted = fac.posted.length;
    const replay = await proc(fac, served).pay(header);
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ message: 'payment_already_used', transaction: '01'.repeat(32) });
    expect(decodeB64<Record<string, unknown>>(replay.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: '01'.repeat(32) });
    expect(fac.posted.length).toBe(posted);
    expect(served.calls).toBe(2);
  });

  it('serves the call once when the process stopped after recording the settlement', async () => {
    const fac = new IdempotentFacilitator();
    const served = { calls: 0 };
    const header = exactHeader({ marker: 'stopped-after-settle' });
    const tx = fac.settleDirectly(header);
    const settlement = Buffer.from(JSON.stringify({ success: true, transaction: tx, network: NETWORK, payer: 'p' })).toString('base64');
    // What the old process left on disk: the settlement recorded, with the binding of the header it
    // was sent with, and the call not delivered.
    proc(fac, served).store.settled(idOf(header), tx, settlement, Date.now(), exactPaymentBinding(exactPayload(header) ?? {}));

    const next = proc(fac, served);
    const res = await next.pay(header);
    expect(res.status).toBe(200);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBe(settlement);
    expect(await res.text()).toBe('paid body 1');
    expect(fac.posted).toEqual([]);
    expect((await next.pay(header)).status).toBe(402);
    expect(served.calls).toBe(1);
  });

  it('records a call delivered only once its answer was written: a dropped write leaves the payment settled', async () => {
    const fac = new IdempotentFacilitator();
    const served = { calls: 0 };
    const header = exactHeader({ marker: 'dropped-write' });
    const gate = proc(fac, served);
    const first = await gate.pay(header);
    expect(first.status).toBe(200);
    // Until the answer is written, its request holds the payment: a replay waits.
    expect(gate.store.get(idOf(header))).toMatchObject({ state: 'settled' });
    expect((await gate.pay(header)).status).toBe(409);
    // The client goes away (an edge in front timed out): nothing was delivered.
    await first.body?.cancel();
    expect(gate.store.get(idOf(header))).toMatchObject({ state: 'settled' });
    // The same payment is served again, from the settlement, after a restart too.
    const again = await proc(fac, served).pay(header);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe('paid body 2');
    expect(gate.store.get(idOf(header))).toMatchObject({ state: 'delivered' });
    expect(fac.transfers).toBe(1);
    expect((await gate.pay(header)).status).toBe(402);
  });

  it('cuts off an answer nothing reads within the claim time, so it is never recorded after a replay was served', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const fac = new IdempotentFacilitator();
      const served = { calls: 0 };
      const header = exactHeader({ marker: 'never-read' });
      const gate = proc(fac, served);
      const first = await gate.pay(header);
      expect(first.status).toBe(200);
      expect((await gate.pay(header)).status).toBe(409);
      // Nothing reads the first answer for the whole claim time: the write is cut off as the claim goes.
      vi.advanceTimersByTime(DELIVERY_CLAIM_MAX_MS);
      expect(gate.store.get(idOf(header))).toMatchObject({ state: 'settled' });
      const again = await gate.pay(header);
      expect(again.status).toBe(200);
      // The first answer can no longer be read in full, so it is never recorded delivered.
      await expect(first.text()).rejects.toThrow();
      expect(gate.store.get(idOf(header))).toMatchObject({ state: 'settled' });
      expect(await again.text()).toBe('paid body 2');
      expect(gate.store.get(idOf(header))).toMatchObject({ state: 'delivered' });
      expect(served.calls).toBe(2);
      expect(fac.transfers).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.each([
  ['SqliteExactDeliveryStore', (): ExactDeliveryStore => {
    const s = new SqliteExactDeliveryStore(join(dir, 'store.sqlite'));
    stores.push(s);
    return s;
  }],
  ['MemoryExactDeliveryStore', (): ExactDeliveryStore => new MemoryExactDeliveryStore()],
])('%s', (_name, open) => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const TX = 'Cd'.repeat(32);

  it('moves a payment from pending to settled to delivered, and never back', () => {
    const s = open();
    expect(s.get(A)).toBeNull();
    s.pending(A, null, 1);
    expect(s.get(A)).toEqual({ paymentId: A, state: 'pending', transaction: null, settlement: null, updatedAt: 1, binding: null });
    s.pending(A, TX, 2);
    expect(s.get(A)).toMatchObject({ state: 'pending', transaction: TX.toLowerCase() });
    expect(s.deliver(A, 3)).toBe(false);
    expect(s.deliverable(A)).toBe(false);
    s.settled(A, TX, 'settlement', 4);
    expect(s.deliverable(A)).toBe(true);
    expect(s.get(A)).toMatchObject({ state: 'settled', transaction: TX.toLowerCase(), settlement: 'settlement' });
    s.pending(A, null, 5);
    expect(s.get(A)).toMatchObject({ state: 'settled' });
    expect(s.deliver(A, 6)).toBe(true);
    expect(s.deliver(A, 7)).toBe(false);
    s.settled(A, TX, 'other', 8);
    s.forget(A);
    expect(s.get(A)).toEqual({ paymentId: A, state: 'delivered', transaction: TX.toLowerCase(), settlement: 'settlement', updatedAt: 6, binding: null });
  });

  it('keeps the binding of the header that first recorded the payment', () => {
    const s = open();
    const first = '1'.repeat(64);
    s.pending(A, null, 1, first);
    s.pending(A, TX, 2, '2'.repeat(64));
    expect(s.get(A)).toMatchObject({ state: 'pending', binding: first });
    s.settled(A, TX, 'settlement', 3, '3'.repeat(64));
    expect(s.get(A)).toMatchObject({ state: 'settled', binding: first });
    s.settled(B, TX, 'settlement', 3, '4'.repeat(64));
    expect(s.get(B)).toMatchObject({ state: 'settled', binding: '4'.repeat(64) });
    expect(() => s.pending('c'.repeat(64), null, 4, 'not hex')).toThrow();
  });

  it('delivers one call per settlement transaction, and forgets only pending payments', () => {
    const s = open();
    s.settled(A, TX, 'a', 1);
    s.settled(B, TX.toLowerCase(), 'b', 1);
    expect([s.deliverable(A), s.deliverable(B)]).toEqual([true, true]);
    expect(s.deliver(A, 2)).toBe(true);
    // Neither may deliver again: A is delivered, and B's transaction paid for A's call.
    expect([s.deliverable(A), s.deliverable(B)]).toEqual([false, false]);
    expect(s.deliver(B, 3)).toBe(false);
    expect(s.get(B)).toMatchObject({ state: 'settled' });
    s.pending('c'.repeat(64), null, 1);
    s.forget('c'.repeat(64));
    expect(s.get('c'.repeat(64))).toBeNull();
  });
});

describe('SqliteExactDeliveryStore', () => {
  it('keeps its records across reopening, beside the seller store tables of the same file', () => {
    const path = join(dir, 'shared.sqlite');
    const first = new SqliteExactDeliveryStore(path);
    first.settled('a'.repeat(64), 'ab'.repeat(32), 'x', 1);
    expect(first.deliver('a'.repeat(64), 2)).toBe(true);
    first.close();
    const again = new SqliteExactDeliveryStore(path);
    stores.push(again);
    expect(again.get('a'.repeat(64))).toMatchObject({ state: 'delivered', settlement: 'x' });
  });

  it('adds the binding to a table written without it; its records have none', () => {
    const path = join(dir, 'old.sqlite');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE tabgate_exact_payments (
      payment_id TEXT PRIMARY KEY CHECK (length(payment_id) = 64),
      state TEXT NOT NULL CHECK (state IN ('pending', 'settled', 'delivered')),
      tx_hash TEXT, settlement TEXT, updated_at INTEGER NOT NULL) STRICT`);
    old.prepare(`INSERT INTO tabgate_exact_payments VALUES (?, 'settled', ?, 'x', 1)`).run('a'.repeat(64), 'ab'.repeat(32));
    old.close();
    const s = new SqliteExactDeliveryStore(path);
    stores.push(s);
    expect(s.get('a'.repeat(64))).toMatchObject({ state: 'settled', binding: null });
    s.pending('b'.repeat(64), null, 2, 'f'.repeat(64));
    expect(s.get('b'.repeat(64))).toMatchObject({ binding: 'f'.repeat(64) });
  });

  it('refuses a payment id that is not a SHA-256 hex digest', () => {
    const s = new SqliteExactDeliveryStore(join(dir, 'ids.sqlite'));
    stores.push(s);
    expect(() => s.pending('short', null, 1)).toThrow();
  });
});
