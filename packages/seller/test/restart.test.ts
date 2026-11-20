/**
 * A seller process restarts over the same store while calls are in flight (a crash, then a new
 * process at once). Every claim carries the epoch of the process that made it; a later epoch treats
 * the claims of an earlier one as dead, so:
 * - the buyer's resent voucher is served by the new process, once, and charged once;
 * - a voucher the buyer re-signed at the same position gets the zero-charge corrective, not 409;
 * - the dead calls no longer reserve part of the limit;
 * - an older process never takes over a newer one's claims;
 * - two concurrent replays of a dead or stale claim are never both served.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeReceiptV1, sha256, toHex, utf8 } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CallTicket, SellerEngine, SellerError, SqliteSellerStore, type TabPayment } from '../src/index.js';
import { CCD, type Fixture, serve, setup } from './helpers.js';

const REQ = { method: 'GET', pathAndQuery: '/data', body: new Uint8Array() };
const OK = { status: 200, contentType: 'application/json', body: utf8('{"ok":true}') };

async function refusal(p: Promise<unknown>): Promise<SellerError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SellerError) return e;
    throw e;
  }
  throw new Error('expected a SellerError');
}

let dir: string;
const stores: SqliteSellerStore[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'opentab-seller-restart-'));
});

afterEach(() => {
  for (const s of stores.splice(0)) {
    try {
      s.close();
    } catch {
      // already closed by the test
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A seller process: its own engine and store connection over the shared SQLite file. */
function proc(f: Fixture): { engine: SellerEngine; store: SqliteSellerStore } {
  const store = new SqliteSellerStore(join(dir, 'seller.db'));
  stores.push(store);
  return { engine: new SellerEngine({ config: f.config, gate: f.gate, store, signer: f.signer, clock: f.clock.fn }), store };
}

async function begin(engine: SellerEngine, payment: TabPayment, req = REQ, price = CCD): Promise<CallTicket> {
  const begun = await engine.begin(payment, req, price);
  if (begun.kind !== 'serve') throw new Error('expected a call to serve');
  return begun.ticket;
}

async function laneTotal(engine: SellerEngine, tabId: bigint): Promise<bigint> {
  return (await engine.laneSnapshot(tabId)).reduce((s, r) => s + r.receipt.chargedCumulative, 0n);
}

describe('SellerEngine: a restart over the same store', () => {
  it('serves the resent voucher of a call the dead process claimed, at once, and charges it once', async () => {
    const f = setup();
    const old = proc(f);
    expect(await old.engine.recover()).toMatchObject({ released: 0 });
    const { payment } = f.buyer.voucher();
    const zombie = await begin(old.engine, payment);
    // The process dies with the call in flight; a new one starts at once (no time passes).
    const next = proc(f);
    expect(await next.engine.recover()).toMatchObject({ released: 1 });
    const ticket = await begin(next.engine, payment);
    const done = await next.engine.complete(ticket, { charge: CCD, response: OK, retain: true });
    expect(done.fresh).toBe(true);
    expect(done.receipt.receipt).toMatchObject({ seq: 1n, charged: CCD, chargedCumulative: CCD });
    // A replay now gets the stored answer.
    expect((await next.engine.begin(payment, REQ, CCD)).kind).toBe('replay');
    // Had the old process survived after all, its late completion gets the stored receipt: one charge.
    const late = await old.engine.complete(zombie, { charge: CCD, response: { ...OK, body: utf8('{"late":true}') }, retain: true });
    expect(late.fresh).toBe(false);
    expect(toHex(late.receipt.bytes)).toBe(toHex(done.receipt.bytes));
    expect(await laneTotal(next.engine, f.tabId)).toBe(CCD);
  });

  it('opens its epoch at the first call when recover() was not run', async () => {
    const f = setup();
    const old = proc(f);
    const { payment } = f.buyer.voucher();
    await begin(old.engine, payment);
    const next = proc(f);
    expect((await next.engine.begin(payment, REQ, CCD)).kind).toBe('serve');
  });

  it('answers a voucher re-signed at the dead call position with the zero-charge corrective, not lane_busy', async () => {
    const f = setup();
    const old = proc(f);
    const first = f.buyer.voucher({ path: '/a' });
    await begin(old.engine, first.payment, { ...REQ, pathAndQuery: '/a' });
    const next = proc(f);
    await next.engine.recover();
    // The buyer rewound past the unanswered voucher and signed the same seq for another request.
    const resigned = f.buyer.voucher({ path: '/b' });
    expect(resigned.voucher.seq).toBe(first.voucher.seq);
    const err = await refusal(next.engine.begin(resigned.payment, { ...REQ, pathAndQuery: '/b' }, CCD));
    expect(err.code).toBe('lane_out_of_sync');
    const lanes = err.details['lanes'] as { receipt: string; sig: string }[];
    const zero = decodeReceiptV1(Buffer.from(lanes[0]!.receipt, 'hex'));
    expect(zero).toMatchObject({ seq: 1n, charged: 0n, chargedCumulative: 0n });
    expect(toHex(zero.voucherHash)).toBe(toHex(sha256(first.payment.voucherBytes)));
    f.buyer.accept(Buffer.from(lanes[0]!.receipt, 'hex'), Buffer.from(lanes[0]!.sig, 'hex'));
    const nextVoucher = f.buyer.voucher({ path: '/b' });
    expect((await next.engine.begin(nextVoucher.payment, { ...REQ, pathAndQuery: '/b' }, CCD)).kind).toBe('serve');
  });

  it('stops counting the dead calls against the limit', async () => {
    const f = setup({ tab: { limit: 2n * CCD, maxLanes: 4 } });
    const old = proc(f);
    await begin(old.engine, f.buyer.voucher({ lane: 0 }).payment);
    await begin(old.engine, f.buyer.voucher({ lane: 1 }).payment);
    expect((await refusal(old.engine.begin(f.buyer.voucher({ lane: 2 }).payment, REQ, CCD))).code).toBe('over_limit');
    const next = proc(f);
    await next.engine.recover();
    expect((await next.engine.begin(f.buyer.voucher({ lane: 2 }).payment, REQ, CCD)).kind).toBe('serve');
  });

  it("never takes over a newer process's claims (an older epoch sees them as live)", async () => {
    const f = setup();
    const old = proc(f);
    await old.engine.recover();
    const next = proc(f);
    await next.engine.recover();
    const { payment } = f.buyer.voucher();
    await begin(next.engine, payment);
    const err = await refusal(old.engine.begin(payment, REQ, CCD));
    expect([err.status, err.code]).toEqual([409, 'voucher_in_flight']);
    const other = f.buyer.voucher({ path: '/b' });
    expect((await refusal(old.engine.begin(other.payment, { ...REQ, pathAndQuery: '/b' }, CCD))).code).toBe('lane_busy');
  });

  it('serves only one of two concurrent replays of a dead call', async () => {
    const f = setup();
    const old = proc(f);
    const { payment } = f.buyer.voucher();
    await begin(old.engine, payment);
    const next = proc(f);
    await next.engine.recover();
    const results = await Promise.allSettled([next.engine.begin(payment, REQ, CCD), next.engine.begin(payment, REQ, CCD)]);
    const served = results.filter((r) => r.status === 'fulfilled' && r.value.kind === 'serve');
    expect(served).toHaveLength(1);
    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused.map((r) => (r.reason as SellerError).code)).toEqual(['voucher_in_flight']);
  });

  it('serves only one of two concurrent replays of a stale call in one process', async () => {
    const f = setup();
    await serve(f);
    const { payment } = f.buyer.voucher();
    await begin(f.engine, payment);
    f.clock.advance(f.config.pendingTimeoutMs + 1n);
    const results = await Promise.allSettled([f.engine.begin(payment, REQ, CCD), f.engine.begin(payment, REQ, CCD)]);
    expect(results.filter((r) => r.status === 'fulfilled' && r.value.kind === 'serve')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r.reason as SellerError).code)).toEqual(['voucher_in_flight']);
  });

  it('keeps a live claim of its own process in flight until the pending timeout', async () => {
    const f = setup();
    const only = proc(f);
    await only.engine.recover();
    const { payment } = f.buyer.voucher();
    await begin(only.engine, payment);
    expect((await refusal(only.engine.begin(payment, REQ, CCD))).code).toBe('voucher_in_flight');
    // The same process re-opens nothing: recover() is idempotent within a process.
    expect(await only.engine.recover()).toMatchObject({ released: 0 });
    expect((await refusal(only.engine.begin(payment, REQ, CCD))).code).toBe('voucher_in_flight');
  });
});
