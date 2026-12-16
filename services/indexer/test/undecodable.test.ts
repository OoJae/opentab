/**
 * The CIS-8 `Upgraded` event (tag 234) of the recorded upgrade blocks of <12801,0>, and what the
 * indexer does with an event it cannot decode: fail closed when it may come from the module the
 * indexer pins for its contract, record it and go on when it is history before that module, and
 * never read the same transaction again and again.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ed25519KeyId, encodeBureauEvent, encodeCis8Event, type Registration, TESTNET_CIS8, TESTNET_CIS8_MODULE_HEX, toHex } from '@opentab/codec';
import { healthSchema } from '@opentab/indexer-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BureauReader, Cis8Reader } from '../src/bureau/reader.js';
import { type RawTx, rawTxFromJson } from '../src/chain/types.js';
import { getKv, getKvBigint, KV, setKv } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { Cis8Backfill } from '../src/ingest/cis8Backfill.js';
import { decodeTx } from '../src/ingest/decode.js';
import { Follower, isFatal } from '../src/ingest/follower.js';
import { countUndecodable, pinnedModules, UndecodableEventError, UndecodablePolicy } from '../src/ingest/undecodable.js';
import { type Logger, silentLogger } from '../src/log.js';
import { untilDone } from '../src/server.js';
import { accountBytes, addr, bureauTx, bytes, O1 } from './helpers/builders.js';
import { FakeChain, txHash, WATCHED } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { buildWorld, followAll, INIT_MODULE, START, type World } from './helpers/world.js';

interface RecordedUpgrade {
  height: string;
  hash: string;
  at: number;
  from: string;
  to: string;
  txs: unknown[];
}

const UPGRADES = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'testnet-cis8-upgrades.json'), 'utf8')) as {
  createdAt: string;
  bureauInitHeight: string;
  moduleBeforeBureauInit: string;
  upgrades: RecordedUpgrade[];
};
const STUCK_TX = 'fe8958103e0b4348217089de478c3479c0e9a7fdff3ac00e36b86b566eb90b4d';

let sql: Sql;
let close: () => Promise<void>;
beforeEach(async () => ({ sql, close } = await newDb()));
afterEach(async () => close());

const count = async (table: string, where = 'TRUE'): Promise<number> => Number((await sql.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${table} WHERE ${where}`))[0]?.n);

function cis8Tx(label: string, sender: string, events: readonly string[], index = 0): RawTx {
  return {
    hash: txHash(label),
    index,
    kind: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 1n,
    sponsorCostMicroCcd: 0n,
    traces: [{ tag: 'updated', contract: TESTNET_CIS8, receiveName: 'CIS-8.registerExternalKey', amount: 0n, parameter: '', instigator: sender, events: [...events] }],
    transfer: null,
    data: null,
    init: null,
    rejected: null,
  };
}

const OWNER = addr('cis8 owner');
const KEY = ed25519KeyId(bytes('key upgraded'));
const registered = (owner = OWNER, key = KEY): string =>
  toHex(encodeCis8Event({ type: 'ExternalKeyRegistered', owner: accountBytes(owner), externalKey: key, proofScheme: 'solana-ed25519', metadata: [] }));
const reg = (lastUpdated: number, owner = OWNER, key = KEY): Registration => ({
  owner: accountBytes(owner),
  externalKey: key,
  proofScheme: 'solana-ed25519',
  metadata: [],
  status: 'Active',
  lastUpdated: BigInt(lastUpdated),
});

describe('the recorded CIS-8 upgrades of <12801,0> (tag 234)', () => {
  const stuck = UPGRADES.upgrades.find((u) => u.height === '46650578') as RecordedUpgrade;

  it('decodes every upgrade transaction: one Upgraded event naming the module the node upgraded to', () => {
    expect(UPGRADES.upgrades.map((u) => u.height)).toEqual(['44622628', '46433205', '46650578', '48939093']);
    // The module CIS-8 ran when tab_bureau was initialised. The pin moved off it when CIS-8 was
    // upgraded again on 16 Dec 2026 (block 52174204, docs/runbooks/registry-upgrade.md).
    expect(UPGRADES.moduleBeforeBureauInit).toBe('3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd');
    for (const u of UPGRADES.upgrades) {
      const decoded = u.txs.map(rawTxFromJson).map((tx) => decodeTx(tx, WATCHED, (s) => s === 'cis8'));
      const events = decoded.flatMap((d) => d.events);
      expect(events.map((e) => e.event.type)).toEqual(['Upgraded']);
      const e = events[0]?.event;
      if (e?.type !== 'Upgraded') throw new Error('expected Upgraded');
      expect(toHex(e.newModule)).toBe(u.to);
      expect(e.upgradedAt).toBe(BigInt(u.at));
      expect(decoded.flatMap((d) => d.upgrades)).toEqual([{ source: 'cis8', from: u.from, to: u.to }]);
    }
    expect(stuck.txs.map(rawTxFromJson).map((t) => t.hash)).toEqual([STUCK_TX]);
  });

  it('the CIS-8 backfill passes block 46,650,578 and finishes', async () => {
    const H = BigInt(stuck.height);
    const R = H - 1_000n;
    const followStart = BigInt(UPGRADES.bureauInitHeight);
    const chain = new FakeChain();
    // Slot times through the recorded block's, so the locator lands on it.
    chain.timeOf = (h) => stuck.at + Number(h - H) * 2_000;
    chain.addBlock(H, stuck.txs.map(rawTxFromJson), stuck.at);
    chain.addBlock(R, [cis8Tx('register', OWNER, [registered()])]);
    chain.tip = followStart + 10n;
    // Its last_updated points at the upgrade block, so the backfill reads it before the search finds R.
    chain.cis8.push({ from: R, reg: reg(stuck.at) });
    chain.modules.push({ contract: TESTNET_CIS8, from: 0n, moduleRef: stuck.from }, { contract: TESTNET_CIS8, from: H, moduleRef: TESTNET_CIS8_MODULE_HEX });
    const policy = new UndecodablePolicy({ chain, watched: WATCHED, pinned: pinnedModules(null), log: silentLogger });
    const b = new Cis8Backfill({ sql, chain, cis8: new Cis8Reader(chain, TESTNET_CIS8), watched: WATCHED, log: silentLogger, cis8Start: 1n, followStart, undecodable: policy });
    await b.run();
    expect(b.status()).toBe('done');
    expect(await getKv(sql, KV.cis8Backfill)).toBe('done');
    const rows = await sql.query<{ kind: string; tx_hash: string; data: Record<string, string>; key_hex: string | null; origin: string }>(
      'SELECT kind, tx_hash, data, key_hex, origin FROM events ORDER BY block_height',
    );
    expect(rows.map((r) => r.kind)).toEqual(['ExternalKeyRegistered', 'Upgraded']);
    expect(rows[1]).toMatchObject({ tx_hash: STUCK_TX, key_hex: null, origin: 'backfill', data: { newModule: stuck.to, upgradedAt: new Date(stuck.at).toISOString() } });
    expect(await sql.query('SELECT status FROM cis8_keys')).toEqual([{ status: 'Active' }]);
    expect(await countUndecodable(sql)).toBe(0);
  });
});

describe('UndecodablePolicy in the CIS-8 backfill', () => {
  const OLD = 'aa'.repeat(32);
  const P = 1_500n;
  const FOLLOW = 2_000n;

  /** A key registered at `at` whose block also logs an event no codec knows. */
  function setup(at: bigint, modules: readonly { from: bigint; moduleRef: string }[] = [{ from: 0n, moduleRef: OLD }, { from: P, moduleRef: TESTNET_CIS8_MODULE_HEX }]): FakeChain {
    const chain = new FakeChain();
    chain.tip = 3_000n;
    chain.addBlock(at, [cis8Tx('mixed', OWNER, [registered(), 'fe0102'])]);
    chain.cis8.push({ from: at, reg: reg(chain.timeOf(at)) });
    for (const m of modules) chain.modules.push({ contract: TESTNET_CIS8, ...m });
    return chain;
  }

  const backfill = (chain: FakeChain, policy: UndecodablePolicy | undefined): Cis8Backfill =>
    new Cis8Backfill({
      sql,
      chain,
      cis8: new Cis8Reader(chain, TESTNET_CIS8),
      watched: WATCHED,
      log: silentLogger,
      cis8Start: 1_000n,
      followStart: FOLLOW,
      ...(policy === undefined ? {} : { undecodable: policy }),
    });
  const policyFor = (chain: FakeChain, log: Logger = silentLogger): UndecodablePolicy => new UndecodablePolicy({ chain, watched: WATCHED, pinned: pinnedModules(null), log });

  it('records an undecodable event from a module before the pinned one and finishes', async () => {
    const chain = setup(1_200n);
    const logged: string[] = [];
    const b = backfill(chain, policyFor(chain, (_l, msg) => logged.push(msg)));
    await b.run();
    expect(b.status()).toBe('done');
    expect(await sql.query('SELECT kind, event_index FROM events')).toEqual([{ kind: 'ExternalKeyRegistered', event_index: 0 }]);
    expect(await sql.query('SELECT source, block_height::text AS h, tx_hash, event_index, module_ref, raw_hex, origin FROM undecodable_events')).toEqual([
      { source: 'cis8', h: '1200', tx_hash: txHash('mixed'), event_index: 1, module_ref: OLD, raw_hex: 'fe0102', origin: 'backfill' },
    ]);
    expect(await countUndecodable(sql)).toBe(1);
    expect(logged).toContain('undecodable event recorded');
    // Again: nothing is recorded twice.
    await sql.query('DELETE FROM kv');
    await sql.query('DELETE FROM backfill_cis8');
    await backfill(chain, policyFor(chain)).run();
    expect(await countUndecodable(sql)).toBe(1);
  });

  it('halts, without a retry, on an undecodable event from the pinned module', async () => {
    const chain = setup(1_700n);
    const b = backfill(chain, policyFor(chain));
    const err = await b.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UndecodableEventError);
    expect(isFatal(err)).toBe(true);
    expect(b.status()).toMatch(/^halted: tx [0-9a-f]{64}: undecodable cis8 event #1: unknown CIS-8 event tag 254 \(fail closed: cis8 ran the pinned module 4b9feb00…\)/);
    expect(await getKv(sql, KV.cis8Backfill)).toBeNull();
    expect(await count('events')).toBe(0);
    expect(await countUndecodable(sql)).toBe(0);

    // The job runner reads it once, then stops for good.
    let runs = 0;
    const logged: string[] = [];
    await untilDone('cis8 backfill', async () => {
      runs += 1;
      await backfill(chain, policyFor(chain)).run();
    }, (_l, msg) => logged.push(msg), new AbortController().signal, 1);
    expect(runs).toBe(1);
    expect(logged).toEqual(['cis8 backfill halted']);
  });

  it('fails closed when the registry does not run the pinned module at the follower start, or nothing is pinned', async () => {
    const notPinned = setup(1_200n, [{ from: 0n, moduleRef: OLD }]);
    await expect(backfill(notPinned, policyFor(notPinned)).run()).rejects.toThrow(/fail closed: cis8 runs aaaaaaaa… at 1999, not the pinned/);
    const chain = setup(1_200n);
    const none = new UndecodablePolicy({ chain, watched: WATCHED, pinned: { ...pinnedModules(null), cis8: null }, log: silentLogger });
    await expect(backfill(chain, none).run()).rejects.toThrow(/fail closed: no module is pinned for cis8/);
    // Without a policy the backfill is strict, as before.
    await expect(backfill(chain, undefined).run()).rejects.toThrow(/unknown CIS-8 event tag 254/);
  });

  it('counts a transaction that upgrades the registry to the pinned module as the pinned module', async () => {
    const chain = setup(1_200n, [{ from: 0n, moduleRef: OLD }, { from: 1_200n, moduleRef: TESTNET_CIS8_MODULE_HEX }]);
    const b = chain.blocks.get(1_200n);
    const tx = b?.txs[0] as RawTx;
    chain.addBlock(1_200n, [{ ...tx, traces: [{ tag: 'upgraded', contract: TESTNET_CIS8, from: OLD, to: TESTNET_CIS8_MODULE_HEX }, ...tx.traces] }]);
    await expect(backfill(chain, policyFor(chain)).run()).rejects.toThrow(/fail closed: cis8 ran the pinned module/);
  });

  it('counts an upgrade to the pinned module earlier in the same block, even one that logs no event', async () => {
    const chain = setup(1_200n, [{ from: 0n, moduleRef: OLD }, { from: 1_200n, moduleRef: TESTNET_CIS8_MODULE_HEX }]);
    const tx = chain.blocks.get(1_200n)?.txs[0] as RawTx;
    const upgrade: RawTx = { ...cis8Tx('upgrade', OWNER, []), traces: [{ tag: 'upgraded', contract: TESTNET_CIS8, from: OLD, to: TESTNET_CIS8_MODULE_HEX }] };
    chain.addBlock(1_200n, [upgrade, { ...tx, index: 1 }]);
    await expect(backfill(chain, policyFor(chain)).run()).rejects.toThrow(/fail closed: cis8 ran the pinned module/);
    expect(await countUndecodable(sql)).toBe(0);
  });
});

describe('UndecodablePolicy in the follower', () => {
  const NEXT = 'cc'.repeat(32);

  /** The world, its bureau upgraded to NEXT at the end, with an unknown bureau event in `block`. */
  function world(block: 'registerSeller' | 'upgrade'): World {
    const w = buildWorld({ upgradeTo: NEXT });
    const h = w.at[block] as bigint;
    w.chain.modules.push({ contract: WATCHED.bureau, from: START, moduleRef: INIT_MODULE }, { contract: WATCHED.bureau, from: w.at.upgrade as bigint, moduleRef: NEXT });
    const txs = w.chain.blocks.get(h)?.txs ?? [];
    const extra = bureauTx({ label: `unknown ${block}`, sender: O1, entrypoint: 'noop', index: txs.length });
    const t = extra.traces[0];
    if (t?.tag !== 'updated') throw new Error('expected updated');
    w.chain.addBlock(h, [...txs, { ...extra, traces: [{ ...t, events: [toHex(encodeBureauEvent({ type: 'ParamsChanged', what: 1 })), 'ff00'] }] }]);
    return w;
  }

  /** worldFollower's follower, with the policy. */
  const follower = async (w: World, expected: string | null): Promise<Follower> => {
    await setKv(sql, KV.followHeight, (START - 1n).toString());
    const policy = new UndecodablePolicy({ chain: w.chain, watched: WATCHED, pinned: pinnedModules(expected), log: silentLogger });
    return new Follower(
      { sql, chain: w.chain, reader: new BureauReader(w.chain, WATCHED.bureau), relevance: w.relevance, log: silentLogger, publish: () => {}, undecodable: policy },
      { concurrency: 3, window: 100, pollMs: 1, errorDelayMs: 1 },
    );
  };

  it('records an unknown event logged before the bureau ran the pinned module, applies the rest of the block, and follows to the tip', async () => {
    const w = world('registerSeller');
    await followAll(await follower(w, NEXT));
    expect(await getKvBigint(sql, KV.followHeight)).toBe(w.chain.tip);
    expect(await sql.query('SELECT source, event_index, module_ref, raw_hex, origin FROM undecodable_events')).toEqual([
      { source: 'bureau', event_index: 1, module_ref: INIT_MODULE, raw_hex: 'ff00', origin: 'chain' },
    ]);
    // The decodable event of the same transaction and the block's own transaction are applied.
    expect(await count('events', `tx_hash = '${txHash('unknown registerSeller')}'`)).toBe(1);
    expect(await count('events', "kind = 'SellerRegistered'")).toBe(1);
  });

  it('halts on an unknown event from the pinned module, or when no bureau module is pinned', async () => {
    const w = world('upgrade');
    await expect(followAll(await follower(w, NEXT))).rejects.toThrow(/fail closed: bureau ran the pinned module/);
    expect(await getKvBigint(sql, KV.followHeight)).toBe((w.at.upgrade as bigint) - 1n);
    expect(await countUndecodable(sql)).toBe(0);
    const other = await newDb();
    const saved = sql;
    sql = other.sql;
    try {
      const w2 = world('registerSeller');
      await expect(followAll(await follower(w2, null))).rejects.toThrow(/fail closed: no module is pinned for bureau/);
    } finally {
      sql = saved;
      await other.close();
    }
  });
});

describe('untilDone', () => {
  it('retries a failure that is not fatal', async () => {
    let runs = 0;
    const logged: string[] = [];
    await untilDone('job', async () => {
      runs += 1;
      if (runs < 3) throw new Error('Received HTTP status code 429');
    }, (_l, msg) => logged.push(msg), new AbortController().signal, 1);
    expect(runs).toBe(3);
    expect(logged).toEqual(['job failed; retrying', 'job failed; retrying']);
  });
});

describe('/healthz', () => {
  it('shows the recorded count, and a halted backfill as degraded', async () => {
    const { createApp } = await import('../src/http/app.js');
    const { EventHub } = await import('../src/http/sse.js');
    const base = {
      sql,
      hub: new EventHub({ maxClients: 1, bufferSize: 8, heartbeatMs: 60_000, replay: async () => [] }),
      log: silentLogger,
      team: new Set<string>(),
      metrics: { team: [], sponsors: [], notaryWallet: null, ci: [] },
      paidCalls: () => null,
      bureauModule: () => ({ expected: null, live: null, matches: null, error: null }),
      liveTx: null,
      bureau: '<13064,0>',
      corsOrigins: [],
      trustProxy: false,
      undecodableCount: async () => 3,
    } as const;
    const ok = createApp({ ...base, status: () => ({ follower: { height: 10n, tip: 10n, halted: null }, cis8004: 'done', cis8: 'done' }) });
    const body = healthSchema.parse(await (await ok.request('/healthz')).json());
    expect(body).toMatchObject({ status: 'ok', undecodable: { recorded: 3 } });
    const halted = createApp({ ...base, status: () => ({ follower: { height: 10n, tip: 10n, halted: null }, cis8004: 'done', cis8: 'halted: tx 00: undecodable cis8 event #0' }) });
    expect(healthSchema.parse(await (await halted.request('/healthz')).json()).status).toBe('degraded');
  });
});
