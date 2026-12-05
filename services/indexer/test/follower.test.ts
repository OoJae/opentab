import { encodeBureauEvent, toHex } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getKvBigint, KV } from '../src/db/kv.js';
import type { StreamItem } from '../src/db/rows.js';
import type { Sql } from '../src/db/sql.js';
import { RegistryUpgradedError } from '../src/ingest/apply.js';
import { EventDecodeError } from '../src/ingest/decode.js';
import { bureauTx, O2, SPONSOR, W_METER, W_SCOUT } from './helpers/builders.js';
import { blockHash } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { buildWorld, CUTOVER, followAll, START, SUBJECT_TEXT, type World, worldFollower } from './helpers/world.js';

let sql: Sql;
let close: () => Promise<void>;
let w: World;

beforeEach(async () => {
  ({ sql, close } = await newDb());
  w = buildWorld();
});
afterEach(async () => close());

const count = async (table: string): Promise<number> => Number((await sql.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${table}`))[0]?.n);

async function snapshot(): Promise<unknown> {
  return {
    events: await sql.query("SELECT source, block_height::text, tx_hash, event_index, kind, data FROM events ORDER BY id"),
    txs: await sql.query('SELECT hash, cost_micro_ccd::text, cost_eur_micro::text, entrypoint FROM txs ORDER BY hash'),
    settlements: await sql.query('SELECT tx_hash, calls::text, first_for_tab, amount_micro_ccd::text FROM settlements ORDER BY tx_hash'),
    lanes: await sql.query('SELECT tab_id::text, lane, seq::text FROM tab_lanes ORDER BY tab_id, lane'),
    standing: await sql.query('SELECT key, k, open_defaults, defaults_total::text, on_time_cycles::text, as_of_height::text FROM standing ORDER BY key'),
    agents: await sql.query('SELECT token::text, owner, agent_wallet, status FROM agents ORDER BY agents.token'),
  };
}

describe('Follower', () => {
  it('applies every block in order, advances the cursor and publishes new events', async () => {
    const published: StreamItem[] = [];
    const f = await worldFollower(sql, w, published);
    await followAll(f);
    expect(await getKvBigint(sql, KV.followHeight)).toBe(w.chain.tip);
    expect(f.status()).toEqual({ height: w.chain.tip, tip: w.chain.tip, halted: null, tipReadAtMs: expect.any(Number) });
    const kinds = (await sql.query<{ kind: string }>("SELECT kind FROM events WHERE source = 'bureau' ORDER BY id")).map((r) => r.kind);
    expect(kinds).toEqual([
      'SellerRegistered',
      'LineOpened',
      'TabOpened',
      'TabSettled',
      'CapStepped',
      'TabSettled',
      'LineOpened',
      'TabOpened',
      'DefaultReported',
      'TabSettled',
      'DefaultCured',
      'FlagCleared',
      'LineOpened',
    ]);
    // Bureau events, plus the registry history kinds of the CIS-8004 registration (Mint is not one).
    expect(published.filter((p) => p.event === 'bureau')).toHaveLength(13);
    expect(published.filter((p) => p.event === 'registry').map((p) => (p.event === 'registry' ? p.data.kind : ''))).toEqual(['registered', 'walletChanged']);
    expect(published.filter((p) => p.event === 'cis8').map((p) => (p.event === 'cis8' ? p.data.kind : ''))).toEqual(['registered']);
    expect(published.map((p) => BigInt(p.id))).toEqual([...published.map((p) => BigInt(p.id))].sort((a, b) => (a < b ? -1 : 1)));
  });

  it('records relevant transactions only, with measured EUR costs', async () => {
    await followAll(await worldFollower(sql, w));
    // init, registerSeller, openLine, openTab, 2 settles, 2 sponsored transfers, openLine2, openTab2,
    // report, cure, clearFlag, the CIS-8004 registration, the CIS-8 registration and the CI line;
    // not the unsponsored transfer.
    expect(await count('txs')).toBe(16);
    const settle = (await sql.query<{ cost: string; eur: string; ep: string }>(
      "SELECT cost_micro_ccd::text AS cost, cost_eur_micro::text AS eur, entrypoint AS ep FROM txs WHERE entrypoint = 'settleTab' ORDER BY block_height LIMIT 1",
    ))[0];
    // 50 000 microCCD at 2 000 000 microCCD per EUR = 25 000 microEUR.
    expect(settle).toEqual({ cost: '50000', eur: '25000', ep: 'settleTab' });
  });

  it('records rejected bureau calls with their fee and entrypoint, without events', async () => {
    const rejected = {
      ...bureauTx({ label: 'rejectedOpenTab', sender: W_SCOUT, sponsor: SPONSOR, entrypoint: 'openTab', cost: 7_000n }),
      kind: 'failed' as const,
      traces: [],
      rejected: { contract: w.relevance.watched.bureau, receiveName: 'tab_bureau.openTab', code: -7316, reason: 'RejectedReceive' },
    };
    w.chain.addBlock(w.chain.tip + 1n, [rejected]);
    await followAll(await worldFollower(sql, w));
    const row = (await sql.query<{ entrypoint: string; cost: string; kind: string }>(
      'SELECT entrypoint, cost_micro_ccd::text AS cost, kind FROM txs WHERE hash = $1',
      [rejected.hash],
    ))[0];
    expect(row).toEqual({ entrypoint: 'openTab', cost: '7000', kind: 'failed' });
    expect(await sql.query('SELECT 1 FROM events WHERE tx_hash = $1', [rejected.hash])).toEqual([]);
  });

  it('derives calls per settlement from close vouchers and the recorded lanes', async () => {
    await followAll(await worldFollower(sql, w));
    const rows = await sql.query<{ tab: string; cycle: string; calls: string; first: boolean; amount: string }>(
      'SELECT tab_id::text AS tab, cycle::text AS cycle, calls::text AS calls, first_for_tab AS first, amount_micro_ccd::text AS amount FROM settlements ORDER BY block_height',
    );
    expect(rows).toEqual([
      { tab: '1', cycle: '0', calls: '3', first: true, amount: '3000000' },
      { tab: '1', cycle: '1', calls: '3', first: false, amount: '3000000' },
      { tab: '2', cycle: '0', calls: '4', first: true, amount: '4000000' },
    ]);
  });

  it('enriches bureau events from the views and the call parameters', async () => {
    await followAll(await worldFollower(sql, w));
    const data = async (kind: string): Promise<Record<string, string | null>[]> =>
      (await sql.query<{ data: Record<string, string | null> }>("SELECT data FROM events WHERE source = 'bureau' AND kind = $1 ORDER BY id", [kind])).map((r) => r.data);
    expect((await data('LineOpened'))[0]).toMatchObject({ lineId: '1', owner: O2, tier: '0', standingKey: O2, buyerToken: '9', ci: 'false' });
    expect((await data('TabSettled'))[0]).toMatchObject({ tabId: '1', lineId: '1', amountMicroCcd: '3000000', calls: '3', onTime: 'true', owner: O2 });
    expect((await data('DefaultReported'))[0]).toMatchObject({ tabId: '2', vouchers: '2', cycle: '0', lineId: '2' });
    expect((await data('FlagCleared'))[0]).toMatchObject({ standingKey: SUBJECT_TEXT });
    expect((await data('SellerRegistered'))[0]).toMatchObject({ sellerToken: '7', wallet: W_METER });
    const keys = await sql.query<{ kind: string; keys: string[] }>("SELECT kind, standing_keys AS keys FROM events WHERE source = 'bureau' AND tab_id = 2 ORDER BY id");
    expect(keys.every((k) => k.keys.includes(SUBJECT_TEXT) && k.keys.length === 2)).toBe(true);
  });

  it('stores the latest views and standing', async () => {
    await followAll(await worldFollower(sql, w));
    const tab2 = (await sql.query<{ view: { status: string } }>('SELECT view FROM tabs WHERE tab_id = 2'))[0];
    expect(tab2?.view.status).toBe('Active');
    const s = await sql.query<{ key: string; k: number; open_defaults: number; cap: string | null; tier: number | null }>(
      'SELECT key, k, open_defaults, cap::text AS cap, tier FROM standing ORDER BY key',
    );
    expect(s.find((r) => r.key === O2)).toMatchObject({ k: 1, cap: '1000000000', tier: 0 });
    expect(s.find((r) => r.key === SUBJECT_TEXT)).toMatchObject({ open_defaults: 0, cap: '2000000000', tier: 1 });
  });

  it('builds the agent projection from a recorded CIS-8004 registration after the cut-over', async () => {
    await followAll(await worldFollower(sql, w));
    const agents = await sql.query<{ token: string; owner: string; agent_wallet: string; status: string; uri: string }>(
      'SELECT token::text AS token, owner, agent_wallet, status, uri FROM agents',
    );
    expect(agents).toEqual([
      {
        token: '1004',
        owner: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
        agent_wallet: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
        status: 'Active',
        uri: 'https://agenttrust.sabolabs.dev/.well-known/agent-card.json',
      },
    ]);
  });

  it('skips CIS-8004 events at or below the cut-over', async () => {
    const lateCutover = { ...w, relevance: { ...w.relevance, include: (s: string, h: bigint) => s !== 'cis8004' || h > CUTOVER + 100n } };
    await followAll(await worldFollower(sql, lateCutover));
    expect(await count('agents')).toBe(0);
    expect(Number((await sql.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM events WHERE source = 'cis8004'"))[0]?.n)).toBe(0);
  });

  it('is idempotent when blocks are applied again', async () => {
    const published: StreamItem[] = [];
    const f = await worldFollower(sql, w, published);
    await followAll(f);
    const before = await snapshot();
    const n = published.length;
    // Rewind the cursor: every block is fetched and applied a second time.
    const again = await worldFollower(sql, w, published);
    await followAll(again);
    expect(await snapshot()).toEqual(before);
    expect(published).toHaveLength(n);
  });

  it('resumes after a crash mid-way without losing or duplicating anything', async () => {
    const clean = await newDb();
    await followAll(await worldFollower(clean.sql, buildWorld()));
    const expected = await (async () => {
      const saved = sql;
      sql = clean.sql;
      const s = await snapshot();
      sql = saved;
      return s;
    })();
    await clean.close();

    const crashAt = START + 5n;
    w.chain.fail(`blockItems:${crashAt}`, 1, () => new Error('node went away'));
    const f = await worldFollower(sql, w);
    await expect(followAll(f)).rejects.toThrow('node went away');
    expect(await getKvBigint(sql, KV.followHeight)).toBe(crashAt - 1n);
    // A fresh follower (a restarted process) resumes from the stored cursor.
    await followAll(await worldFollower(sql, w, [], { concurrency: 2, resume: true }));
    expect(await snapshot()).toEqual(expected);
  });

  it('rolls back a block whose transaction fails, then re-applies it', async () => {
    let failNext = false;
    const flaky: Sql = {
      ...sql,
      query: (s, p) => sql.query(s, p),
      exec: (s) => sql.exec(s),
      transaction: (fn) =>
        sql.transaction(async (q) => {
          const out = await fn(q);
          if (failNext) {
            failNext = false;
            throw new Error('disk full');
          }
          return out;
        }),
    };
    const f = await worldFollower(flaky, w, [], { concurrency: 1, window: 1 });
    await f.runOnce();
    await f.runOnce();
    failNext = true;
    await expect(f.runOnce()).rejects.toThrow('disk full');
    expect(await getKvBigint(sql, KV.followHeight)).toBe(START + 1n);
    expect(Number((await sql.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM events WHERE kind = 'LineOpened'"))[0]?.n)).toBe(0);
    await followAll(f);
    expect(Number((await sql.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM events WHERE kind = 'LineOpened'"))[0]?.n)).toBe(3);
  });

  it('gives the same result whatever the fetch concurrency and window', async () => {
    await followAll(await worldFollower(sql, w, [], { concurrency: 1, window: 1 }));
    const a = await snapshot();
    const other = await newDb();
    const saved = sql;
    sql = other.sql;
    await followAll(await worldFollower(sql, buildWorld(), [], { concurrency: 8, window: 3 }));
    const b = await snapshot();
    sql = saved;
    await other.close();
    expect(b).toEqual(a);
  });

  it('halts on an undecodable bureau event and on a registry upgrade', async () => {
    const bad = bureauTx({ label: 'bad', sender: O2, entrypoint: 'openTab' });
    const t = bad.traces[0];
    if (t?.tag !== 'updated') throw new Error('expected updated');
    w.chain.addBlock(w.chain.tip + 1n, [{ ...bad, traces: [{ ...t, events: ['ff00'] }] }]);
    const f = await worldFollower(sql, w);
    await expect(followAll(f)).rejects.toThrow(EventDecodeError);
    expect(await getKvBigint(sql, KV.followHeight)).toBe(w.chain.tip - 1n);

    const w2 = buildWorld();
    const up = bureauTx({ label: 'upgrade', sender: O2, entrypoint: 'noop' });
    w2.chain.addBlock(w2.chain.tip + 1n, [{ ...up, traces: [{ tag: 'upgraded', contract: w2.relevance.watched.cis8, from: 'aa'.repeat(32), to: 'bb'.repeat(32) }] }]);
    const other = await newDb();
    await expect(followAll(await worldFollower(other.sql, w2))).rejects.toThrow(RegistryUpgradedError);
    await other.close();
  });

  it('follows a registry upgrade to its pinned module and halts on an upgrade to any other', async () => {
    // After a reviewed re-pin (docs/runbooks/registry-upgrade.md) the pins name the new module.
    const pinned = { bureau: null, cis8: 'bb'.repeat(32), cis8004: 'cc'.repeat(32) };
    const up = bureauTx({ label: 'upgrade', sender: O2, entrypoint: 'noop' });
    w.chain.addBlock(w.chain.tip + 1n, [{ ...up, traces: [{ tag: 'upgraded', contract: w.relevance.watched.cis8, from: 'aa'.repeat(32), to: pinned.cis8 }] }]);
    const logged: string[] = [];
    const f = await worldFollower(sql, w, [], { pinned, log: (_l, msg) => void logged.push(msg) });
    await followAll(f);
    expect(await getKvBigint(sql, KV.followHeight)).toBe(w.chain.tip);
    expect(f.status().halted).toBeNull();
    expect(logged).toContain('registry upgrade to its pinned module followed');

    const w2 = buildWorld();
    w2.chain.addBlock(w2.chain.tip + 1n, [{ ...up, traces: [{ tag: 'upgraded', contract: w2.relevance.watched.cis8004, from: pinned.cis8004, to: 'dd'.repeat(32) }] }]);
    const other = await newDb();
    await expect(followAll(await worldFollower(other.sql, w2, [], { pinned }))).rejects.toThrow(/cis8004 was upgraded/);
    expect(await getKvBigint(other.sql, KV.followHeight)).toBe(w2.chain.tip - 1n);
    await other.close();
  });

  it('runs as a background loop, sets halted on a fatal error and stops cleanly', async () => {
    w.chain.addBlock(w.chain.tip + 1n, [
      { ...bureauTx({ label: 'bad2', sender: W_SCOUT, sponsor: SPONSOR, entrypoint: 'openTab' }), traces: [{ tag: 'updated', contract: w.relevance.watched.bureau, receiveName: 'tab_bureau.openTab', amount: 0n, parameter: '', instigator: W_SCOUT, events: [toHex(encodeBureauEvent({ type: 'TabClosed', tabId: 1n })).slice(0, 4)] }] },
    ]);
    const f = await worldFollower(sql, w);
    f.start();
    for (let i = 0; i < 200 && f.status().halted === null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(f.status().halted).toMatch(/undecodable bureau event/);
    await f.stop();
  });

  it('stops at once mid catch-up, even with block reads that never answer', async () => {
    // Blocks after START + 2 hang, like a node in a slow spell; the window would cover all of them.
    const real = w.chain.blockItems.bind(w.chain);
    const stalled = START + 2n;
    const heightOf = (hash: string): bigint => {
      for (let h = START; h <= w.chain.tip; h++) if (blockHash(h) === hash) return h;
      throw new Error(`unknown block ${hash}`);
    };
    w.chain.blockItems = async (hash: string) => (heightOf(hash) > stalled ? new Promise<never>(() => undefined) : real(hash));
    const f = await worldFollower(sql, w, [], { concurrency: 2, window: 100 });
    f.start();
    for (let i = 0; i < 400 && f.status().height !== stalled; i++) await new Promise((r) => setTimeout(r, 5));
    expect(f.status().height).toBe(stalled);
    const t0 = Date.now();
    const outcome = await Promise.race([f.stop().then(() => 'stopped'), new Promise((r) => setTimeout(() => r('still waiting'), 2_000))]);
    expect(outcome).toBe('stopped');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await getKvBigint(sql, KV.followHeight)).toBe(stalled);
    expect(f.status().halted).toBeNull();
  });

  it('finishes the block it is writing when stopped, and starts no other', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let writing: bigint | null = null;
    let stopping: Promise<void> | null = null;
    const target = START + 3n;
    let f: Awaited<ReturnType<typeof worldFollower>> | null = null;
    const slow: Sql = {
      ...sql,
      query: (s, p) => sql.query(s, p),
      exec: (s) => sql.exec(s),
      transaction: (fn) =>
        sql.transaction(async (q) => {
          const out = await fn(q);
          const cursor = await getKvBigint(q as Sql, KV.followHeight);
          if (cursor === target && writing === null) {
            // Stop arrives while this block's transaction is still open.
            writing = cursor;
            stopping = f?.stop() ?? null;
            await gate;
          }
          return out;
        }),
    };
    f = await worldFollower(slow, w, [], { concurrency: 2, window: 100 });
    f.start();
    for (let i = 0; i < 400 && stopping === null; i++) await new Promise((r) => setTimeout(r, 5));
    expect(writing).toBe(target);
    release();
    await stopping;
    expect(await getKvBigint(sql, KV.followHeight)).toBe(target);
    expect(f.status().height).toBe(target);
  });

  it('retries a failed round in the loop', async () => {
    w.chain.fail('lastFinalizedHeight', 2, () => new Error('flaky'));
    const f = await worldFollower(sql, w);
    f.start();
    for (let i = 0; i < 400 && f.status().height !== w.chain.tip; i++) await new Promise((r) => setTimeout(r, 5));
    await f.stop();
    expect(f.status().height).toBe(w.chain.tip);
    expect(f.status().halted).toBeNull();
  });
});
