import type { BadgeResult } from '@opentab/indexer-client';
import { RateLimitedError } from '@opentab/registry';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registryBadgePort } from '../src/badges/registryPort.js';
import { BadgeBackoffError, type BadgePort, type BadgeSource, BadgeWorker } from '../src/badges/worker.js';
import type { Sql } from '../src/db/sql.js';
import { silentLogger } from '../src/log.js';
import { newDb } from './helpers/db.js';

let sql: Sql;
let close: () => Promise<void>;
let now = 1_000_000;

async function agent(token: number, status: 'Active' | 'Revoked', updatedAt = 0): Promise<void> {
  await sql.query(
    `INSERT INTO agents (token, owner, status, registered_at_ms, updated_at_ms) VALUES ($1, '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG', $2, 0, $3)`,
    [token, status, updatedAt],
  );
}

beforeEach(async () => {
  ({ sql, close } = await newDb());
  now = 1_000_000;
  await agent(1, 'Active');
  await agent(2, 'Active');
  await agent(3, 'Revoked');
});
afterEach(async () => close());

const opts = { local: { enabled: true, ttlMs: 10_000, intervalMs: 100 }, hosted: { enabled: true, ttlMs: 50_000, intervalMs: 500 } };

function port(results: Partial<Record<string, BadgeResult | Error>> = {}, checked: string[] = []): BadgePort {
  return {
    async check(source: BadgeSource, token: bigint): Promise<BadgeResult> {
      checked.push(`${source}:${token}`);
      const r = results[`${source}:${token}`];
      if (r instanceof Error) throw r;
      return r ?? { valid: token !== 2n, source, checkedAt: new Date(now).toISOString(), reasons: token === 2n ? ['hash_matches_on_chain'] : [] };
    },
  };
}

describe('BadgeWorker', () => {
  it('checks active agents without a result first, then the oldest, and skips fresh ones', async () => {
    const checked: string[] = [];
    const w = new BadgeWorker({ sql, port: port({}, checked), log: silentLogger, now: () => now }, opts);
    expect(await w.step('local')).toBe(100);
    expect(await w.step('local')).toBe(100);
    expect(checked).toEqual(['local:1', 'local:2']);
    // Nothing is due: the revoked agent never had a result, and both active ones are fresh.
    expect(await w.due('local')).toBeNull();
    expect(await w.step('local')).toBe(30_000);
    now += 10_001;
    expect(await w.due('local')).toBe(1n);
    const rows = await sql.query<{ token: string; valid: boolean; reasons: string[] }>("SELECT token::text AS token, valid, reasons FROM badges WHERE source = 'local' ORDER BY badges.token");
    expect(rows).toEqual([
      { token: '1', valid: true, reasons: [] },
      { token: '2', valid: false, reasons: ['hash_matches_on_chain'] },
    ]);
  });

  it('re-checks an agent whose record changed after its last check, even when revoked', async () => {
    const w = new BadgeWorker({ sql, port: port(), log: silentLogger, now: () => now }, opts);
    await sql.query(`INSERT INTO badges (token, source, valid, reasons, checked_at_ms) VALUES (3, 'local', true, '[]', $1), (1, 'local', true, '[]', $1), (2, 'local', true, '[]', $1)`, [now]);
    expect(await w.due('local')).toBeNull();
    await sql.query('UPDATE agents SET updated_at_ms = $1 WHERE token = 3', [now + 1]);
    expect(await w.due('local')).toBe(3n);
  });

  it('honours the hosted Retry-After and backs off after failures', async () => {
    const w = new BadgeWorker(
      { sql, port: port({ 'hosted:1': new BadgeBackoffError(120_000, 'rate limited'), 'local:1': new Error('card fetch failed') }), log: silentLogger, now: () => now },
      opts,
    );
    expect(await w.step('hosted')).toBe(120_000);
    expect(await w.step('local')).toBe(10_000);
    expect(await sql.query('SELECT 1 FROM badges')).toEqual([]);
  });

  it('runs and stops its loops', async () => {
    const checked: string[] = [];
    const w = new BadgeWorker({ sql, port: port({}, checked), log: silentLogger, now: () => now }, { local: { enabled: true, ttlMs: 10_000, intervalMs: 1 }, hosted: { enabled: false, ttlMs: 1, intervalMs: 1 } });
    w.start();
    for (let i = 0; i < 100 && checked.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    await w.stop();
    expect(checked).toEqual(['local:1', 'local:2']);
  });

  it('stops without waiting for a check that never answers, and records nothing for it', async () => {
    const hung: BadgePort = { check: () => new Promise<BadgeResult>(() => undefined) };
    const logged: string[] = [];
    const w = new BadgeWorker({ sql, port: hung, log: (_l, msg) => void logged.push(msg), now: () => now }, opts);
    w.start();
    await new Promise((r) => setTimeout(r, 50));
    const outcome = await Promise.race([w.stop().then(() => 'stopped'), new Promise((r) => setTimeout(() => r('still waiting'), 1_000))]);
    expect(outcome).toBe('stopped');
    expect(await sql.query('SELECT 1 FROM badges')).toEqual([]);
    expect(logged).toEqual([]);
  });
});

describe('registryBadgePort', () => {
  it('maps hosted rate limits to a backoff and requires a hosted client', async () => {
    const hosted = { checkBadge: async () => Promise.reject(new RateLimitedError(7_000)) } as never;
    const p = registryBadgePort({} as never, hosted, () => 0);
    const e = await p.check('hosted', 5n).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BadgeBackoffError);
    expect((e as BadgeBackoffError).waitMs).toBe(7_000);
    await expect(registryBadgePort({} as never, null).check('hosted', 5n)).rejects.toThrow(/not configured/);
    const ok = registryBadgePort({} as never, { checkBadge: async () => ({ badgeValid: true, issues: ['a', { b: 1 }] }) } as never, () => 0);
    expect(await ok.check('hosted', 5n)).toEqual({ valid: true, source: 'hosted', checkedAt: '1970-01-01T00:00:00.000Z', reasons: ['a', '{"b":1}'] });
  });

  it('recomputes locally from agentOf and the card', async () => {
    const reader = { agentOf: async () => null };
    const p = registryBadgePort(reader as never, null, () => 0);
    const r = await p.check('local', 5n);
    expect(r.valid).toBe(false);
    expect(r.source).toBe('local');
    expect(r.reasons.length).toBeGreaterThan(0);
  });
});
