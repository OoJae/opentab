/**
 * The standing counters and the explanation count what tab_bureau counts: one cycle per (tab,
 * block-time cycle), by its first settlement; an owner account's own (T0) lines only, with its
 * T1/T2 lines named apart; and a `resolveDefault` (DefaultCured then FlagCleared in one
 * transaction) as a resolution, not a cure.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db/sql.js';
import { standingFacts, standingRecord } from '../src/http/queries.js';
import { explainFacts } from '../src/standing/explain.js';
import { O2 } from './helpers/builders.js';
import { newDb } from './helpers/db.js';

const OWNER = O2;
const SUBJECT = 'cd'.repeat(32);
const OPENED = Date.parse('2026-11-01T00:00:00.000Z');
const HOUR = 3_600_000;
const MIN = 60_000;
const hash = (n: number): string => n.toString(16).padStart(64, '0');

let sql: Sql;
let close: () => Promise<void>;
let height = 100;

async function standing(key: string, kind: 'account' | 'subject', tier: number): Promise<void> {
  await sql.query(
    `INSERT INTO standing (key, kind, tier, k, open_limits, open_defaults, flag_until_ms, defaults_total, on_time_cycles, cap, as_of_height, updated_at_ms)
     VALUES ($1, $2, $3, 0, 0, 0, 0, 2, 1, NULL, 200, 0)`,
    [key, kind, tier],
  );
}

async function line(id: number, tier: number, key: string): Promise<void> {
  await sql.query(`INSERT INTO lines (line_id, owner, buyer_token, tier, standing_key, ci, view, as_of_height) VALUES ($1, $2, 9, $3, $4, false, $5, 1)`, [
    id,
    OWNER,
    tier,
    key,
    JSON.stringify({ status: 'Active' }),
  ]);
}

async function tab(id: number, lineId: number): Promise<void> {
  await sql.query(`INSERT INTO tabs (tab_id, line_id, seller_token, view, as_of_height) VALUES ($1, $2, 7, $3, 1)`, [
    id,
    lineId,
    JSON.stringify({ openedAt: new Date(OPENED).toISOString(), cycleMs: String(HOUR), status: 'Active' }),
  ]);
}

async function tx(n: number, atMs: number, entrypoint: string): Promise<{ hash: string; height: number }> {
  height += 1;
  await sql.query(
    `INSERT INTO txs (hash, block_height, block_hash, tx_index, at_ms, kind, sender, cost_micro_ccd, sponsor_cost_micro_ccd, entrypoint, detail)
     VALUES ($1, $2, $3, 0, $4, 'update', $5, 1, 0, $6, '{"events":[],"transfers":[]}')`,
    [hash(n), height, hash(10_000 + height), atMs, OWNER, entrypoint],
  );
  return { hash: hash(n), height };
}

/** A settleTab at `atMs` naming `cycle`. */
async function settle(n: number, tabId: number, atMs: number, cycle: number, onTime: boolean, acked: boolean): Promise<string> {
  const t = await tx(n, atMs, 'settleTab');
  await sql.query(
    `INSERT INTO settlements (tx_hash, tab_id, cycle, on_time, acked, amount_micro_ccd, calls, first_for_tab, block_height) VALUES ($1, $2, $3, $4, $5, 1, 1, false, $6)`,
    [t.hash, tabId, cycle, onTime, acked, t.height],
  );
  await event(t.hash, t.height, atMs, 0, 'TabSettled', tabId, { tabId: String(tabId), cycle: String(cycle), onTime: String(onTime), acked: String(acked) });
  return t.hash;
}

async function event(txHash: string, blockHeight: number, atMs: number, index: number, kind: string, tabId: number, data: Record<string, string>): Promise<void> {
  await sql.query(
    `INSERT INTO events (source, block_height, block_hash, tx_hash, tx_index, event_index, at_ms, tag, kind, data, raw_hex, origin, tab_id, standing_keys)
     VALUES ('bureau', $1, $2, $3, 0, $4, $5, 0, $6, $7, '00', 'chain', $8, $9)`,
    [blockHeight, hash(10_000 + blockHeight), txHash, index, atMs, kind, JSON.stringify(data), tabId, [SUBJECT, OWNER]],
  );
}

beforeEach(async () => {
  ({ sql, close } = await newDb());
  height = 100;
  await standing(SUBJECT, 'subject', 1);
  await standing(OWNER, 'account', 0);
  await line(10, 1, SUBJECT); // the owner's T1 line, under its subject key
  await line(11, 0, OWNER); // the owner's T0 line, under the owner account
  await tab(20, 10);
  await tab(21, 11);
  // Tab 20, cycle 0 by block time: three late settlements, which are one late cycle.
  await settle(1, 20, OPENED + 10 * MIN, 0, false, false);
  await settle(2, 20, OPENED + 20 * MIN, 0, false, false);
  await settle(3, 20, OPENED + 30 * MIN, 0, false, false);
  // Cycle 1: on time without the seller's acknowledgement (the bureau does not count it as on time).
  await settle(4, 20, OPENED + HOUR + 10 * MIN, 1, true, false);
  // Cycle 2: on time and acknowledged, then a later settlement in the same cycle that does not count.
  await settle(5, 20, OPENED + 2 * HOUR + 5 * MIN, 2, true, true);
  const cure = await settle(6, 20, OPENED + 2 * HOUR + 30 * MIN, 1, false, false);
  // Tab 21, the T0 line: one settlement on time and acknowledged.
  await settle(7, 21, OPENED + 5 * MIN, 0, true, true);
  // A cure by payment (TabSettled, DefaultCured) and a resolveDefault (DefaultCured, FlagCleared).
  await event(cure, height, OPENED + 2 * HOUR + 30 * MIN, 1, 'DefaultCured', 20, { tabId: '20' });
  const resolve = await tx(8, OPENED + 3 * HOUR, 'resolveDefault');
  await event(resolve.hash, resolve.height, OPENED + 3 * HOUR, 0, 'DefaultCured', 20, { tabId: '20' });
  await event(resolve.hash, resolve.height, OPENED + 3 * HOUR, 1, 'FlagCleared', 20, { evidenceHash: 'ee'.repeat(32) });
});
afterEach(async () => {
  await close();
});

describe('standing counters', () => {
  it('count each (tab, block-time cycle) once, by its first settlement', async () => {
    const f = await standingFacts(sql, SUBJECT, '<13064,0>');
    if (f === null) throw new Error('no facts');
    expect(f).toMatchObject({ lines: 1n, tabs: 1n, settlements: 6n, settledCycles: 3n, lateCycles: 1n, onTimeUnackedCycles: 1n, linkedLines: null });
    const r = await standingRecord(sql, f);
    expect(r.counters).toMatchObject({ settlements: '6', settledCycles: '3', lateCycles: '1', onTimeUnackedCycles: '1', onTimeCycles: '1' });
    expect(r.counters).not.toHaveProperty('linkedLines');
  });

  it('label an admin resolution as a resolution, not a cure', async () => {
    const f = await standingFacts(sql, SUBJECT, '<13064,0>');
    expect(f).toMatchObject({ cures: 1n, resolutions: 1n });
    expect(explainFacts(f as NonNullable<typeof f>, OPENED + 4 * HOUR)).toContain(
      "Defaults reported: 2 in total, 0 still open; 1 cured by payment; 1 resolved by the bureau's admin after a human review, without payment.",
    );
  });

  it('count an owner account key over its T0 lines only, and name its T1/T2 lines apart', async () => {
    const f = await standingFacts(sql, OWNER, '<13064,0>');
    if (f === null) throw new Error('no facts');
    expect(f).toMatchObject({ lines: 1n, linkedLines: 1n, tabs: 1n, settlements: 1n, settledCycles: 1n, lateCycles: 0n, onTimeUnackedCycles: 0n });
    expect(f.lastSettlement).toMatchObject({ tabId: '21' });
    const r = await standingRecord(sql, f);
    expect(r.counters).toMatchObject({ lines: '1', linkedLines: '1', tabs: '1', settledCycles: '1', lateCycles: '0' });
    const facts = explainFacts(f, OPENED + 4 * HOUR);
    expect(facts).toContain("The owner's T0 lines under this key: 1 opened, 1 still open; 1 tab opened with sellers.");
    expect(facts.join(' ')).toContain('The owner also has 1 T1 or T2 line: their tabs, settlements and on-time cycles count under their verified-subject keys');
  });
});
