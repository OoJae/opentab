import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { type NewCall, SqliteSellerStore } from '../src/index.js';

const id = (n: number) => new Uint8Array(32).fill(n);
const sig = (n: number) => new Uint8Array(64).fill(n);

function call(n: number, over: Partial<NewCall> = {}): NewCall {
  return {
    commitmentId: id(n),
    tabId: 1n,
    lane: 0,
    seq: BigInt(n),
    voucherIssuedAt: 1000n * BigInt(n),
    voucher: Uint8Array.of(n),
    voucherSig: sig(n),
    reserved: 5n,
    claimedAt: 10n,
    ...over,
  };
}

function receipt(n: number, issuedAt: bigint, over: { lane?: number; tabId?: bigint } = {}) {
  return { tabId: over.tabId ?? 1n, lane: over.lane ?? 0, seq: BigInt(n), bytes: Uint8Array.of(100 + n), sig: sig(100 + n), issuedAt };
}

describe('SqliteSellerStore', () => {
  it('claims a call once by commitmentId and by (tab, lane, seq)', async () => {
    const s = new SqliteSellerStore(':memory:');
    expect(await s.claim(call(1))).toEqual({ kind: 'claimed' });
    const again = await s.claim(call(1));
    expect(again.kind).toBe('taken');
    const samePosition = await s.claim(call(9, { seq: 1n }));
    expect(samePosition.kind === 'taken' && samePosition.existing.commitmentId).toEqual(id(1));
    expect(await s.claim(call(9, { seq: 1n, lane: 1 }))).toEqual({ kind: 'claimed' });
    const found = await s.findCall(id(1));
    expect(found).toMatchObject({ tabId: 1n, lane: 0, seq: 1n, reserved: 5n, claimedAt: 10n, receipt: null, response: null });
    expect(await s.findCall(id(2))).toBeNull();
    expect((await s.pendingCalls(1n)).map((c) => c.lane)).toEqual([0, 1]);
    s.close();
  });

  it('stores the first receipt only, with the response, and reclaims only in-flight calls', async () => {
    const s = new SqliteSellerStore(':memory:');
    await s.claim(call(1));
    expect(await s.reclaim(id(1), 20n)).toBe(true);
    const response = { status: 201, contentType: 'text/plain', body: Uint8Array.of(1, 2, 3) };
    const done = await s.complete(id(1), receipt(1, 50n), response);
    expect(done.receipt).toMatchObject({ seq: 1n, issuedAt: 50n });
    expect(done.response).toEqual(response);
    expect(done.claimedAt).toBe(20n);
    const second = await s.complete(id(1), receipt(2, 60n), null);
    expect(second.receipt?.issuedAt).toBe(50n);
    expect(await s.reclaim(id(1), 30n)).toBe(false);
    expect(await s.pendingCalls(1n)).toEqual([]);
    await expect(s.complete(id(7), receipt(7, 1n), null)).rejects.toThrow();
    s.close();
  });

  it('returns the last receipt per lane with its voucher, optionally of calls whose voucher was issued before a time', async () => {
    const s = new SqliteSellerStore(':memory:');
    // [n, lane, voucher issued_at, receipt issued_at]: call 4's receipt is dated before its voucher's
    // time bound, call 2's after: only the voucher time decides the cycle of a call.
    for (const [n, lane, voucherAt, receiptAt] of [
      [1, 0, 100n, 100n],
      [2, 0, 200n, 350n],
      [3, 1, 150n, 150n],
      [4, 0, 300n, 250n],
    ] as const) {
      await s.claim(call(n, { lane, seq: BigInt(n), voucherIssuedAt: voucherAt }));
      await s.complete(id(n), receipt(n, receiptAt, { lane }), null);
    }
    const [head] = await s.lastReceipts(1n);
    expect(head).toMatchObject({ voucher: Uint8Array.of(4), voucherSig: sig(4) });
    await s.claim(call(5, { tabId: 2n }));
    await s.complete(id(5), receipt(5, 1n, { tabId: 2n }), null);
    expect((await s.lastReceipts(1n)).map((r) => [r.lane, r.seq])).toEqual([
      [0, 4n],
      [1, 3n],
    ]);
    expect((await s.lastReceipts(1n, 300n)).map((r) => [r.lane, r.seq])).toEqual([
      [0, 2n],
      [1, 3n],
    ]);
    expect(await s.lastReceipts(1n, 100n)).toEqual([]);
    s.close();
  });

  it('returns the highest voucher per lane issued in [from, to], inclusive', async () => {
    const s = new SqliteSellerStore(':memory:');
    await s.claim(call(1, { voucherIssuedAt: 100n }));
    await s.claim(call(2, { voucherIssuedAt: 200n }));
    await s.claim(call(3, { voucherIssuedAt: 300n }));
    await s.claim(call(4, { lane: 2, seq: 1n, voucherIssuedAt: 100n }));
    expect((await s.highestVouchers(1n, 100n, 200n)).map((v) => [v.lane, v.seq])).toEqual([
      [0, 2n],
      [2, 1n],
    ]);
    expect((await s.highestVouchers(1n, 101n, 299n)).map((v) => [v.lane, v.seq])).toEqual([[0, 2n]]);
    expect(await s.highestVouchers(1n, 5n, 4n)).toEqual([]);
    expect((await s.highestVouchers(1n, 0n, (1n << 64n) - 1n)).map((v) => v.seq)).toEqual([3n, 1n]);
    s.close();
  });

  it('tracks tabs until retired, and keeps reports in order', async () => {
    const s = new SqliteSellerStore(':memory:');
    await s.claim(call(1));
    await s.claim(call(2, { tabId: 3n }));
    expect(await s.trackedTabs()).toEqual([1n, 3n]);
    await s.retireTab(1n);
    await s.retireTab(1n);
    expect(await s.trackedTabs()).toEqual([3n]);
    const base = { tabId: 3n, cycle: 2, proven: 7n, vouchersHash: id(9), at: 5n };
    await s.recordReport({ ...base, status: 'failed', txHash: null, blockHash: null, error: 'boom', errorCode: 'TooEarly' });
    await s.recordReport({ ...base, status: 'submitted', txHash: 'aa', blockHash: 'bb', error: null, errorCode: null });
    expect(await s.reports(3n)).toEqual([
      { ...base, status: 'failed', txHash: null, blockHash: null, error: 'boom', errorCode: 'TooEarly' },
      { ...base, status: 'submitted', txHash: 'aa', blockHash: 'bb', error: null, errorCode: null },
    ]);
    s.close();
  });

  it('adds the error_code column to a reports table created before it existed', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'seller-store-'));
    const file = path.join(dir, 'old.sqlite');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, tab_id INTEGER NOT NULL, cycle INTEGER NOT NULL, proven TEXT NOT NULL,
      vouchers_hash BLOB NOT NULL, status TEXT NOT NULL CHECK (status IN ('submitted', 'failed')), tx_hash TEXT,
      block_hash TEXT, error TEXT, at INTEGER NOT NULL) STRICT;
      INSERT INTO reports (tab_id, cycle, proven, vouchers_hash, status, tx_hash, block_hash, error, at)
      VALUES (3, 1, '7', x'${'09'.repeat(32)}', 'failed', NULL, NULL, 'old', 4);`);
    old.close();
    const s = new SqliteSellerStore(file);
    await s.recordReport({ tabId: 3n, cycle: 2, proven: 8n, vouchersHash: id(9), at: 5n, status: 'failed', txHash: null, blockHash: null, error: 'x', errorCode: 'NoDebt' });
    expect((await s.reports(3n)).map((r) => [r.cycle, r.error, r.errorCode])).toEqual([
      [1, 'old', null],
      [2, 'x', 'NoDebt'],
    ]);
    s.close();
    // Opening it again does not try to add the column twice.
    new SqliteSellerStore(file).close();
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses values that do not fit a SQLite integer instead of wrapping them', async () => {
    const s = new SqliteSellerStore(':memory:');
    await expect(s.claim(call(1, { tabId: 1n << 63n }))).rejects.toThrow(RangeError);
    await expect(s.lastReceipts(-1n)).rejects.toThrow(RangeError);
    s.close();
  });
});
