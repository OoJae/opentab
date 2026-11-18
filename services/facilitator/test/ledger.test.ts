import { beforeEach, describe, expect, it } from 'vitest';
import type { Ledger, Reservation } from '../src/ledger/ledger.js';
import { migrate } from '../src/ledger/sql.js';
import { makeHarness, type Harness } from './helpers/harness.js';

const caps = { ownerMicroEur: 10_000n, feePayerMicroEur: 25_000n };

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

describe('Ledger', () => {
  let h: Harness;
  let ledger: Ledger;
  beforeEach(async () => {
    h = await makeHarness();
    ledger = h.ledger;
  });

  it('migrations are idempotent', async () => {
    expect(await migrate(h.sql)).toEqual([]);
  });

  it('reserves, submits and settles a transaction', async () => {
    const id = await ledger.reserve(reservation(1), caps);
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
    const caps = { ownerMicroEur: 10_000n, feePayerMicroEur: 23_000n };
    await ledger.reserve(reservation(1), caps);
    await ledger.reserve(reservation(2), caps);
    await expect(ledger.reserve(reservation(3), caps)).rejects.toMatchObject({ code: 'owner_budget_exceeded', status: 429 });
    await ledger.reserve(reservation(4, { owner: 'owner-b' }), caps);
    await ledger.reserve(reservation(5, { owner: 'owner-b' }), caps);
    await ledger.reserve(reservation(6, { owner: 'owner-c' }), caps);
    await expect(ledger.reserve(reservation(7, { owner: 'owner-c' }), caps)).rejects.toMatchObject({ code: 'global_cap_exceeded' });
    // Another fee payer has its own cap.
    await ledger.reserve(reservation(8, { owner: 'owner-c', feePayer: 'relay' }), caps);
    expect(await ledger.spentToday({ feePayer: 'sponsor' })).toBe(20_000n);
    expect(await ledger.spentToday({ owner: 'owner-c' })).toBe(8_000n);
  });

  it('released reservations stop counting and can be retried', async () => {
    const id = await ledger.reserve(reservation(1), caps);
    await ledger.release(id, 'submission_failed');
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(0n);
    await ledger.reserve(reservation(1), caps);
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(4_000n);
  });

  it('refuses a second live row for one request key', async () => {
    await ledger.reserve(reservation(1), caps);
    await expect(ledger.reserve(reservation(1), caps)).rejects.toMatchObject({ code: 'duplicate_request', status: 409 });
  });

  it('a new build for the same key replaces the previous one', async () => {
    await ledger.reserve(reservation(1, { kind: 'sponsor_build' }), caps, 'built');
    await ledger.reserve(reservation(1, { kind: 'sponsor_build', costMicroEur: 6_000n }), caps, 'built');
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(6_000n);
    // The replaced build's cost is not counted twice against the cap.
    await ledger.reserve(reservation(1, { kind: 'sponsor_build', costMicroEur: 9_000n }), caps, 'built');
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(9_000n);
  });

  it('counts paid calls reported later and totals for metrics', async () => {
    const id = await ledger.reserve(reservation(1), caps);
    await ledger.submitted(id, 'c'.repeat(64));
    expect(await ledger.addPaidCalls('c'.repeat(64), 5n)).toBe(false); // not finalized yet
    await ledger.settle(id, { status: 'finalized', blockHash: 'b'.repeat(64), energyUsed: 1n, costMicroCcd: 10n, costMicroEur: 1n, errorCode: null, response: '{}' });
    expect(await ledger.addPaidCalls('c'.repeat(64), 5n)).toBe(true);
    expect(await ledger.addPaidCalls('d'.repeat(64), 5n)).toBe(false);
    expect(await ledger.totals()).toEqual({ onChain: 1n, rejected: 0n, costMicroCcd: 10n, costMicroEur: 1n, paidCalls: 8n, todayMicroEur: 1n });
  });

  it('a daily budget resets on the next UTC day', async () => {
    let now = Date.UTC(2026, 10, 18, 23, 59);
    const day = await makeHarness({ now: () => now });
    await day.ledger.reserve(reservation(1), caps);
    await day.ledger.reserve(reservation(2), caps);
    await expect(day.ledger.reserve(reservation(3), caps)).rejects.toMatchObject({ code: 'owner_budget_exceeded' });
    now = Date.UTC(2026, 10, 19, 0, 1);
    await day.ledger.reserve(reservation(3), caps);
    expect(await day.ledger.spentToday({ owner: 'owner-a' })).toBe(4_000n);
  });

  it('reservations are serialized: concurrent reserves never exceed a cap', async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => ledger.reserve(reservation(i + 10), caps)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(await ledger.spentToday({ owner: 'owner-a' })).toBe(8_000n);
  });
});
