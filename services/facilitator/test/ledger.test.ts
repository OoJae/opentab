import { accountAddressToBase58 } from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { canonicalAccount, sameAccount } from '../src/account.js';
import { Ledger, type Limit, type Reservation } from '../src/ledger/ledger.js';
import { migrate } from '../src/ledger/sql.js';
import { accounts, ageRows, makeHarness, type Harness } from './helpers/harness.js';

const caps = { ownerMicroEur: 10_000n, feePayerMicroEur: 25_000n };

/** The owner budget and fee-payer cap of a reservation, as the pipeline used to have them. */
function limitsOf(r: Reservation, c: { ownerMicroEur: bigint; feePayerMicroEur: bigint }): Limit[] {
  return [
    { code: 'owner_budget_exceeded', message: 'owner budget', microEur: c.ownerMicroEur, scope: { owner: r.owner } },
    { code: 'global_cap_exceeded', message: 'fee payer cap', microEur: c.feePayerMicroEur, scope: { feePayer: r.feePayer } },
  ];
}

function reservation(n: number, overrides: Partial<Reservation> = {}): Reservation {
  return {
    kind: 'redeem',
    requestKey: `key-${n}`,
    requestHash: `hash-${n}`,
    owner: 'owner-a',
    sender: 'sender-a',
    feePayer: 'sponsor',
    entrypoint: 'settleTab',
    energyLimit: 3_000n,
    costMicroCcd: 200_000n,
    costMicroEur: 4_000n,
    amountMicroCcd: 5_000_000n,
    paidCalls: 3n,
    ...overrides,
  };
}

/** `address` with its last three (alias) bytes set to `n`. */
function alias(raw: Uint8Array, n: number): string {
  const bytes = Uint8Array.from(raw);
  bytes[29] = (n >> 16) & 255;
  bytes[30] = (n >> 8) & 255;
  bytes[31] = n & 255;
  return accountAddressToBase58(bytes);
}

describe('Ledger', () => {
  let h: Harness;
  let ledger: Ledger;
  const reserve = (r: Reservation, c = caps, status?: 'reserved' | 'built') => ledger.reserve(r, limitsOf(r, c), status);
  beforeEach(async () => {
    h = await makeHarness();
    ledger = h.ledger;
  });

  it('migrations are idempotent', async () => {
    expect(await migrate(h.sql)).toEqual([]);
  });

  it('reserves, submits and settles a transaction', async () => {
    const id = await reserve(reservation(1));
    expect((await ledger.find('key-1'))?.status).toBe('reserved');
    await ledger.submitted(id, 'a'.repeat(64));
    await ledger.settle(id, {
      status: 'finalized',
      blockHash: 'b'.repeat(64),
      energyUsed: 2_900n,
      costMicroCcd: 145_000n,
      costMicroEur: 2_900n,
      errorCode: null,
      response: '{"status":200,"body":{}}',
    });
    const row = await ledger.findByTxHash('a'.repeat(64));
    expect(row).toMatchObject({ id, status: 'finalized', energyUsed: 2_900n, costMicroEur: 2_900n, paidCalls: 3n, blockHash: 'b'.repeat(64) });
    expect(row?.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('enforces the owner budget and the fee-payer cap', async () => {
    const c = { ownerMicroEur: 10_000n, feePayerMicroEur: 23_000n };
    await reserve(reservation(1), c);
    await reserve(reservation(2), c);
    await expect(reserve(reservation(3), c)).rejects.toMatchObject({ code: 'owner_budget_exceeded', status: 429, message: 'owner budget' });
    await reserve(reservation(4, { owner: 'owner-b' }), c);
    await reserve(reservation(5, { owner: 'owner-b' }), c);
    await reserve(reservation(6, { owner: 'owner-c' }), c);
    await expect(reserve(reservation(7, { owner: 'owner-c' }), c)).rejects.toMatchObject({ code: 'global_cap_exceeded', message: 'fee payer cap' });
    // Another fee payer has its own cap.
    await reserve(reservation(8, { owner: 'owner-c', feePayer: 'relay' }), c);
    expect(await ledger.spentToday({ feePayer: 'sponsor' })).toBe(20_000n);
    expect(await ledger.spentToday({ owner: 'owner-c' })).toBe(8_000n);
  });

  it('counts every alias of an account against one owner budget', async () => {
    const a1 = alias(accounts.owner.raw, 1);
    const a2 = alias(accounts.owner.raw, 0xabcdef);
    expect(sameAccount(a1, accounts.owner.address)).toBe(true);
    expect(canonicalAccount(a1)).toBe(canonicalAccount(a2));
    expect(canonicalAccount(accounts.buyer.address)).not.toBe(canonicalAccount(a1));
    await reserve(reservation(1, { owner: a1 }));
    await reserve(reservation(2, { owner: a2 }));
    // A third alias is still the same account: its budget is used up.
    await expect(reserve(reservation(3, { owner: alias(accounts.owner.raw, 3) }))).rejects.toMatchObject({ code: 'owner_budget_exceeded' });
    expect(await ledger.spentToday({ owner: accounts.owner.address })).toBe(8_000n);
    // Another account is not affected.
    await reserve(reservation(4, { owner: accounts.buyer.address }));
  });

  it('counts a limit over the kinds and entrypoints of its scope only', async () => {
    await reserve(reservation(1, { kind: 'exact', entrypoint: null }));
    await reserve(reservation(2, { kind: 'relay', entrypoint: 'pruneExpired', feePayer: 'relay' }));
    await reserve(reservation(3, { kind: 'relay', entrypoint: 'reportDefault', feePayer: 'relay', owner: 'owner-b' }));
    expect(await ledger.spentToday({ kinds: ['redeem'] })).toBe(0n);
    expect(await ledger.spentToday({ kinds: ['exact', 'redeem'] })).toBe(4_000n);
    expect(await ledger.spentToday({ feePayer: 'relay', entrypoints: ['pruneExpired'] })).toBe(4_000n);
    expect(await ledger.spentToday({ owner: 'owner-a', kinds: ['relay'] })).toBe(4_000n);
    expect(await ledger.spentToday({ kinds: [] })).toBe(0n);
    const prune: Limit = { code: 'global_cap_exceeded', message: 'prunes', microEur: 6_000n, scope: { entrypoints: ['pruneExpired'] } };
    await expect(ledger.checkLimits([prune], 4_000n)).rejects.toMatchObject({ code: 'global_cap_exceeded', message: 'prunes' });
    await ledger.checkLimits([prune], 2_000n);
  });

  it('released reservations stop counting and can be retried', async () => {
    const id = await reserve(reservation(1));
    await ledger.release(id, 'submission_failed');
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(0n);
    await reserve(reservation(1));
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(4_000n);
  });

  it('refuses a second live row for one request key', async () => {
    await reserve(reservation(1));
    await expect(reserve(reservation(1))).rejects.toMatchObject({ code: 'duplicate_request', status: 409 });
  });

  it('a new build for the same key replaces the previous one', async () => {
    await reserve(reservation(1, { kind: 'sponsor_build' }), caps, 'built');
    await reserve(reservation(1, { kind: 'sponsor_build', costMicroEur: 6_000n }), caps, 'built');
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(6_000n);
    // The replaced build's cost is not counted twice against the cap.
    await reserve(reservation(1, { kind: 'sponsor_build', costMicroEur: 9_000n }), caps, 'built');
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(9_000n);
  });

  it('totals for metrics, with built rows apart from the on-chain counts', async () => {
    const id = await reserve(reservation(1));
    await ledger.submitted(id, 'c'.repeat(64));
    await ledger.settle(id, { status: 'finalized', blockHash: 'b'.repeat(64), energyUsed: 1n, costMicroCcd: 10n, costMicroEur: 1n, errorCode: null, response: '{}' });
    await reserve(reservation(2, { kind: 'sponsor_build', costMicroEur: 700n, owner: 'owner-b' }), caps, 'built');
    expect(await ledger.totals()).toEqual({
      onChain: 1n,
      rejected: 0n,
      costMicroCcd: 10n,
      costMicroEur: 1n,
      paidCalls: 3n,
      todayMicroEur: 701n,
      built: 1n,
      builtTodayMicroEur: 700n,
    });
  });

  it('a daily budget resets on the next UTC day', async () => {
    let now = Date.UTC(2026, 10, 18, 23, 59);
    const day = await makeHarness({ now: () => now });
    const reserveDay = (r: Reservation) => day.ledger.reserve(r, limitsOf(r, caps));
    await reserveDay(reservation(1));
    await reserveDay(reservation(2));
    await expect(reserveDay(reservation(3))).rejects.toMatchObject({ code: 'owner_budget_exceeded' });
    now = Date.UTC(2026, 10, 19, 0, 1);
    await reserveDay(reservation(3));
    expect(await day.ledger.spentToday({ owner: 'owner-a' })).toBe(4_000n);
  });

  it('reservations are serialized: concurrent reserves never exceed a cap', async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => reserve(reservation(i + 10))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(8_000n);
  });

  it('knows which reservations this process holds, and how long a row has been untouched', async () => {
    const id = await reserve(reservation(1));
    expect(ledger.isMine(id)).toBe(true);
    // Another process (another Ledger over the same database) did not reserve it.
    const other = new Ledger(h.sql);
    expect(other.isMine(id)).toBe(false);
    expect((await other.find('key-1'))?.ageMs).toBeLessThan(60_000);
    await ageRows(h.sql);
    expect((await other.find('key-1'))?.ageMs).toBeGreaterThanOrEqual(3_600_000);
    await ledger.release(id, 'abandoned');
    expect(ledger.isMine(id)).toBe(false);
  });

  it('sending() refuses a reservation that is no longer reserved', async () => {
    const id = await reserve(reservation(1));
    // Another process's recovery released it while this one was preparing.
    await new Ledger(h.sql).release(id, 'abandoned');
    expect(await ledger.sending(id, 'e'.repeat(64))).toBe(false);
    expect(ledger.isMine(id)).toBe(false);
    expect(await ledger.find('key-1')).toMatchObject({ status: 'released', txHash: null });
    const next = await reserve(reservation(2));
    expect(await ledger.sending(next, 'f'.repeat(64))).toBe(true);
  });

  it('release() with the hash it read leaves a row whose owner recorded a hash since', async () => {
    const id = await reserve(reservation(1));
    const recovery = new Ledger(h.sql);
    // Recovery read the row without a hash; the owner records one just before sending it.
    expect(await ledger.sending(id, 'e'.repeat(64))).toBe(true);
    expect(await recovery.release(id, 'abandoned', null)).toBe(false);
    expect(await ledger.find('key-1')).toMatchObject({ status: 'reserved', txHash: 'e'.repeat(64) });
    expect(await recovery.release(id, 'abandoned', 'f'.repeat(64))).toBe(false);
    // Read again, the row is released only while it is still as read.
    expect(await recovery.release(id, 'abandoned', 'e'.repeat(64))).toBe(true);
    expect(await ledger.find('key-1')).toMatchObject({ status: 'released', errorCode: 'abandoned' });
    expect(await recovery.release(id, 'abandoned')).toBe(false);
  });

  it('rows an older process wrote without owner_key count under their raw owner', async () => {
    await h.sql.query(
      `INSERT INTO sponsored_tx (kind, request_key, request_hash, owner, sender, fee_payer, entrypoint, status, energy_limit,
         cost_micro_ccd, cost_micro_eur, amount_micro_ccd, paid_calls, day)
       VALUES ('redeem', 'old-1', 'h', $1, $1, 'sponsor', 'settleTab', 'reserved', 1, 1, 4000, 0, 0, $2::date)`,
      [accounts.owner.address, new Date().toISOString().slice(0, 10)],
    );
    expect(await ledger.spentToday({ owner: accounts.owner.address })).toBe(4_000n);
  });
});
