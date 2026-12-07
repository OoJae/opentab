import { type ContractAddress, Energy, InitName, ModuleReference, ReturnValue } from '@concordium/web-sdk';
import type { BadgeResult } from '@opentab/indexer-client';
import { CIS8, CIS8004, RateLimitedError, ReadGate, type RegistryGrpcClient } from '@opentab/registry';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localBadgeReader, registryBadgePort } from '../src/badges/registryPort.js';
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

  it('skips an agent whose check failed for a while, so the others are not held up', async () => {
    const checked: string[] = [];
    const logged: string[] = [];
    const long = { ...opts, local: { ...opts.local, ttlMs: 100_000 } };
    const w = new BadgeWorker({ sql, port: port({ 'local:1': new Error('agentOf failed') }, checked), log: (_l, msg) => void logged.push(msg), now: () => now }, long);
    expect(await w.step('local')).toBe(10_000);
    // Agent 1 rests (10 s, then 20 s after a second failure, at most the TTL); agent 2 goes next.
    expect(await w.due('local')).toBe(2n);
    expect(await w.step('local')).toBe(100);
    expect(await w.due('local')).toBeNull();
    now += 10_001;
    expect(await w.due('local')).toBe(1n);
    expect(await w.step('local')).toBe(10_000);
    now += 10_001;
    expect(await w.due('local')).toBeNull();
    now += 10_000;
    expect(await w.due('local')).toBe(1n);
    expect(checked).toEqual(['local:1', 'local:2', 'local:1']);
    expect(logged).toEqual(['badge check failed', 'badge check failed']);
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

/**
 * A node client for local badge checks that rate-limits like the public node when it is busy with
 * the follower's reads: a read less than `spacingMs` after the previous one answers HTTP 429. Every
 * agent is unknown (agentOf answers None), the registries run their pinned modules.
 */
function busyNode(spacingMs: number): { client: RegistryGrpcClient; calls: () => number; refused: () => number } {
  let last = -Infinity;
  let calls = 0;
  let refused = 0;
  const read = async <T>(answer: T): Promise<T> => {
    calls += 1;
    const t = Date.now();
    const early = t - last < spacingMs;
    last = t;
    if (early) {
      refused += 1;
      throw Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' });
    }
    return answer;
  };
  const client = {
    invokeContract: () => read({ tag: 'success', usedEnergy: Energy.create(1n), returnValue: ReturnValue.fromHexString('00') }),
    getInstanceInfo: (addr: ContractAddress.Type) => {
      const c = addr.index === CIS8004.address.index ? CIS8004 : CIS8;
      return read({ sourceModule: ModuleReference.fromHexString(c.moduleRef), name: InitName.fromString(`init_${c.contractName}`) });
    },
    getAccountInfo: () => read({}),
    getConsensusStatus: () => read({}),
  } as unknown as RegistryGrpcClient;
  return { client, calls: () => calls, refused: () => refused };
}

describe('local badge checks against a node that rate-limits', () => {
  const checkAll = async (gate: ReadGate, node: ReturnType<typeof busyNode>): Promise<BadgeResult[]> => {
    const p = registryBadgePort(localBadgeReader(node.client, gate), null, () => now, { gate });
    const results: BadgeResult[] = [];
    for (const token of [1n, 2n, 3n, 4n, 5n]) results.push(await p.check('local', token));
    return results;
  };
  const retry = { attempts: 6, baseDelayMs: 50, maxDelayMs: 400, budgetMs: 10_000 };

  it('pace their reads below the node limit through the gate, so no read is refused', async () => {
    // The node refuses reads closer than 40 ms; the gate starts at most 10 per second, one at a time.
    // The gate spaces its starts, but the node stamps a read a moment after its start, and that
    // moment varies: a stall of more than the margin (60 ms here) between one start and its read
    // brings the next read too close. At 20 per second the margin was 10 ms, and a busy CI runner
    // went over it once (7 Dec 2026: 8 reads, one refused and retried).
    const node = busyNode(40);
    const results = await checkAll(new ReadGate({ concurrency: 1, ratePerSecond: 10, retry }), node);
    expect(results.map((r) => r.valid)).toEqual([false, false, false, false, false]);
    expect(results[0]?.reasons).toContain('agent not found on chain');
    // One module check (2 reads, cached for BADGE_MODULE_CHECK_TTL_MS) and one agentOf per agent.
    expect(node.calls()).toBe(7);
    expect(node.refused()).toBe(0);
  });

  it('back off on 429 and retry, so every check still gets a result when the node is stricter than the gate', async () => {
    // The node wants 100 ms between reads; the gate would start 1 000 per second.
    const node = busyNode(100);
    const gate = new ReadGate({ concurrency: 1, ratePerSecond: 1_000, burst: 10, retry: { attempts: 8, baseDelayMs: 50, maxDelayMs: 400, budgetMs: 20_000 } });
    const results = await checkAll(gate, node);
    expect(results).toHaveLength(5);
    expect(node.refused()).toBeGreaterThan(0);
    expect(node.calls() - node.refused()).toBe(7);
    expect(gate.stats().rateLimited).toBe(node.refused());
  });

  it('take a turn of the shared node budget (the chain reads’ Backoff) before every read they send', async () => {
    const node = busyNode(0);
    let turns = 0;
    // Reads already sent when each turn began and when it ended: a read waits for its turn to end.
    const sentAtTurn: [number, number][] = [];
    const gate = new ReadGate({ concurrency: 1, ratePerSecond: 1_000, burst: 10, retry });
    const p = registryBadgePort(
      localBadgeReader(node.client, gate, async () => {
        turns += 1;
        const before = node.calls();
        await new Promise((r) => setTimeout(r, 5));
        sentAtTurn.push([before, node.calls()]);
      }),
      null,
      () => now,
      { gate },
    );
    await p.check('local', 1n);
    expect(node.calls()).toBe(3);
    expect(turns).toBe(node.calls());
    expect(sentAtTurn).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
  });

  it('turns reads that stay rate limited into a backoff of the loop', async () => {
    const node = busyNode(60_000);
    const gate = new ReadGate({ concurrency: 1, ratePerSecond: 1_000, burst: 10, retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 2, budgetMs: 5_000 } });
    const p = registryBadgePort(localBadgeReader(node.client, gate), null, () => now, { gate });
    await p.check('local', 1n).catch(() => undefined);
    const e = await p.check('local', 2n).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BadgeBackoffError);
    expect((e as BadgeBackoffError).waitMs).toBeGreaterThanOrEqual(60_000);
    expect(gate.stats().rateLimited).toBeGreaterThan(0);
  });
});
