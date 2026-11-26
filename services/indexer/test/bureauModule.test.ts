/**
 * The tab_bureau module: its history from the init and `Upgraded` trace elements, the one-off
 * re-read of blocks applied before the history existed, the watch on the live module against
 * EXPECTED_BUREAU_MODULE, and how /healthz and GET /v1/bureau/module show them.
 */
import { bureauModuleSchema, healthSchema } from '@opentab/indexer-client';
import { sha256, toHex, utf8 } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backfillBureauModules, BureauModuleWatch, type BureauModuleStatus, bureauModuleHistory } from '../src/bureau/module.js';
import { rawTxFromJson, rawTxToJson } from '../src/chain/types.js';
import { getKv, KV, setKv } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { createApp, type AppDeps } from '../src/http/app.js';
import { EventHub } from '../src/http/sse.js';
import type { LogFields, Logger, LogLevel } from '../src/log.js';
import { silentLogger } from '../src/log.js';
import { SPONSOR, TEAM, W_NOTARY } from './helpers/builders.js';
import { txHash, WATCHED } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { buildWorld, DEPLOYER, followAll, INIT_MODULE, START, type World, worldFollower } from './helpers/world.js';

/** The module the world's admin upgrades the bureau to (synthetic). */
const NEXT_MODULE = toHex(sha256(utf8('module: tab_bureau after the upgrade')));
const OTHER_MODULE = toHex(sha256(utf8('module: someone else')));

let sql: Sql;
let close: () => Promise<void>;
let w: World;

beforeEach(async () => {
  ({ sql, close } = await newDb());
  w = buildWorld({ upgradeTo: NEXT_MODULE });
  // What getInstanceInfo reports: the init module, then the upgraded one.
  w.chain.modules.push({ contract: WATCHED.bureau, from: START, moduleRef: INIT_MODULE }, { contract: WATCHED.bureau, from: w.at.upgrade as bigint, moduleRef: NEXT_MODULE });
});
afterEach(async () => close());

interface Line {
  readonly level: LogLevel;
  readonly msg: string;
  readonly fields: LogFields;
}
function recorder(): { log: Logger; lines: Line[] } {
  const lines: Line[] = [];
  return { lines, log: (level, msg, fields = {}) => void lines.push({ level, msg, fields }) };
}

const rows = async (): Promise<unknown[]> =>
  sql.query('SELECT kind, module_ref, from_module, block_height::text AS h, tx_hash, ordinal FROM bureau_modules ORDER BY block_height, tx_index, ordinal');

describe('the module history', () => {
  it('records the init module and each Upgraded element of the bureau, once', async () => {
    const r = recorder();
    await followAll(await worldFollower(sql, w, [], { log: r.log }));
    const expected = [
      { kind: 'init', module_ref: INIT_MODULE, from_module: null, h: String(w.at.init), tx_hash: txHash('init'), ordinal: 0 },
      { kind: 'upgrade', module_ref: NEXT_MODULE, from_module: INIT_MODULE, h: String(w.at.upgrade), tx_hash: txHash('upgrade'), ordinal: 0 },
    ];
    expect(await rows()).toEqual(expected);
    // The upgrade transaction is recorded with its entrypoint and the bureau's ParamsChanged { what: 4 }.
    expect(await sql.query("SELECT entrypoint FROM txs WHERE hash = $1", [txHash('upgrade')])).toEqual([{ entrypoint: 'upgrade' }]);
    expect(await sql.query("SELECT kind, data->>'what' AS what FROM events WHERE tx_hash = $1", [txHash('upgrade')])).toEqual([{ kind: 'ParamsChanged', what: '4' }]);
    expect(r.lines.filter((l) => l.level === 'warn' && l.msg === 'tab_bureau upgrade recorded')).toEqual([
      { level: 'warn', msg: 'tab_bureau upgrade recorded', fields: { from: INIT_MODULE, to: NEXT_MODULE, height: String(w.at.upgrade), tx: txHash('upgrade') } },
    ]);

    // Following the same blocks again changes nothing.
    await followAll(await worldFollower(sql, w));
    expect(await rows()).toEqual(expected);
    expect((await bureauModuleHistory(sql)).map((e) => [e.kind, e.moduleRef, e.previous])).toEqual([
      ['init', INIT_MODULE, null],
      ['upgrade', NEXT_MODULE, INIT_MODULE],
    ]);
  });

  it('re-reads only the init and upgrade blocks the follower applied before the history existed', async () => {
    await followAll(await worldFollower(sql, w));
    const recorded = await rows();
    // An index built before migration 002: the blocks are applied, the history is empty.
    await sql.query('DELETE FROM bureau_modules');
    const r = recorder();
    const before = w.chain.calls.length;
    await backfillBureauModules({ sql, chain: w.chain, watched: WATCHED, bureauStart: START, log: r.log });
    expect(await rows()).toEqual(recorded);
    expect(w.chain.calls.slice(before).filter((c) => c.startsWith('blockItems'))).toEqual([`blockItems:${w.at.init}`, `blockItems:${w.at.upgrade}`]);
    expect(JSON.parse((await getKv(sql, KV.bureauModules)) ?? 'null')).toEqual({ status: 'done', through: String(w.chain.tip) });
    // Once done, it does nothing.
    const after = w.chain.calls.length;
    await backfillBureauModules({ sql, chain: w.chain, watched: WATCHED, bureauStart: START, log: r.log });
    expect(w.chain.calls.length).toBe(after);
  });

  it('only marks itself done on a fresh index, where the follower records everything', async () => {
    await setKv(sql, KV.followHeight, (START - 1n).toString());
    const before = w.chain.calls.length;
    await backfillBureauModules({ sql, chain: w.chain, watched: WATCHED, bureauStart: START, log: silentLogger });
    expect(w.chain.calls.length).toBe(before);
    expect(JSON.parse((await getKv(sql, KV.bureauModules)) ?? 'null')).toEqual({ status: 'done', through: String(START - 1n) });
  });

  it('keeps the init module in the JSON form of a transaction, and reads fixtures recorded without it', () => {
    const tx = { hash: 'ab'.repeat(32), index: 0, kind: 'initContract', sender: DEPLOYER, sponsor: null, costMicroCcd: '1', sponsorCostMicroCcd: '0', traces: [], transfer: null, data: null, rejected: null };
    const init = { contract: { index: '13064', subindex: '0' }, initName: 'init_tab_bureau', events: [] };
    expect(rawTxFromJson({ ...tx, init }).init?.moduleRef).toBeNull();
    const withRef = rawTxFromJson({ ...tx, init: { ...init, moduleRef: INIT_MODULE } });
    expect(withRef.init?.moduleRef).toBe(INIT_MODULE);
    expect(rawTxFromJson(rawTxToJson(withRef))).toEqual(withRef);
    expect(() => rawTxFromJson({ ...tx, init: { ...init, moduleRef: INIT_MODULE.toUpperCase() } })).toThrow();
  });
});

describe('BureauModuleWatch', () => {
  it('reads the module at the last finalized block, not at the follower height', async () => {
    const watch = new BureauModuleWatch({ chain: w.chain, bureau: WATCHED.bureau, expected: NEXT_MODULE, log: silentLogger, now: () => 1_000 });
    expect(watch.status()).toEqual({ expected: NEXT_MODULE, live: null, matches: null, error: null });
    expect(await watch.check()).toEqual({ expected: NEXT_MODULE, live: { moduleRef: NEXT_MODULE, height: w.chain.tip, checkedAtMs: 1_000 }, matches: true, error: null });
  });

  it('logs at error on every check while the live module differs from the expected one', async () => {
    const r = recorder();
    const watch = new BureauModuleWatch({ chain: w.chain, bureau: WATCHED.bureau, expected: INIT_MODULE, log: r.log });
    expect((await watch.check()).matches).toBe(false);
    expect((await watch.check()).matches).toBe(false);
    const errors = r.lines.filter((l) => l.level === 'error');
    expect(errors).toHaveLength(2);
    expect(errors[0]).toEqual({
      level: 'error',
      msg: 'tab_bureau runs a module other than EXPECTED_BUREAU_MODULE',
      fields: { bureau: '<13064,0>', live: NEXT_MODULE, expected: INIT_MODULE, height: String(w.chain.tip) },
    });
  });

  it('notices an upgrade between checks, keeps the last module when a read fails, and never throws', async () => {
    const r = recorder();
    const watch = new BureauModuleWatch({ chain: w.chain, bureau: WATCHED.bureau, expected: NEXT_MODULE, log: r.log });
    await watch.check();
    // The admin upgrades again at a later block.
    w.chain.addBlock(w.chain.tip + 1n);
    w.chain.modules.push({ contract: WATCHED.bureau, from: w.chain.tip, moduleRef: OTHER_MODULE });
    const after = await watch.check();
    expect(after).toMatchObject({ live: { moduleRef: OTHER_MODULE, height: w.chain.tip }, matches: false, error: null });
    expect(r.lines.map((l) => [l.level, l.msg])).toEqual([
      ['info', 'tab_bureau module read'],
      ['warn', 'tab_bureau module changed'],
      ['error', 'tab_bureau runs a module other than EXPECTED_BUREAU_MODULE'],
    ]);

    w.chain.fail('instanceModule', 1, () => Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' }));
    const failed = await watch.check();
    expect(failed).toMatchObject({ live: { moduleRef: OTHER_MODULE }, matches: false, error: 'Received HTTP status code 429' });
    expect(r.lines.at(-1)).toMatchObject({ level: 'warn', msg: 'tab_bureau module check failed' });
  });

  it('treats a read cut by the stop signal as no check at all', async () => {
    const r = recorder();
    const watch = new BureauModuleWatch({ chain: w.chain, bureau: WATCHED.bureau, expected: NEXT_MODULE, log: r.log });
    const stop = new AbortController();
    stop.abort();
    w.chain.fail('instanceModule', 1, () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
    expect(await watch.check(stop.signal)).toEqual({ expected: NEXT_MODULE, live: null, matches: null, error: null });
    expect(r.lines).toEqual([]);
  });

  it('reports a missing instance as an error, and checks nothing without an expected module', async () => {
    const missing = new BureauModuleWatch({ chain: w.chain, bureau: { index: 99n, subindex: 0n }, expected: NEXT_MODULE, log: silentLogger });
    expect(await missing.check()).toMatchObject({ live: null, matches: null, error: expect.stringMatching(/does not exist/) });
    const r = recorder();
    const unchecked = new BureauModuleWatch({ chain: w.chain, bureau: WATCHED.bureau, expected: null, log: r.log });
    expect(await unchecked.check()).toMatchObject({ expected: null, live: { moduleRef: NEXT_MODULE }, matches: null });
    expect(r.lines.filter((l) => l.level === 'error')).toEqual([]);
    expect(() => new BureauModuleWatch({ chain: w.chain, bureau: WATCHED.bureau, expected: 'AB'.repeat(32), log: silentLogger })).toThrow(/64 lowercase hex/);
  });
});

describe('GET /v1/bureau/module and /healthz', () => {
  const NOW = Date.parse('2026-11-20T10:00:00Z');
  function app(status: BureauModuleStatus, height: bigint | null = w.chain.tip): ReturnType<typeof createApp> {
    const deps: AppDeps = {
      sql,
      hub: new EventHub({ maxClients: 1, bufferSize: 8, heartbeatMs: 60_000, replay: async () => [] }),
      log: silentLogger,
      team: new Set(TEAM),
      metrics: { team: TEAM, sponsors: [SPONSOR], notaryWallet: W_NOTARY, ci: [] },
      paidCalls: () => null,
      status: () => ({ follower: { height, tip: w.chain.tip, halted: null }, cis8004: 'done', cis8: 'done' }),
      bureauModule: () => status,
      liveTx: null,
      bureau: '<13064,0>',
      corsOrigins: [],
      trustProxy: false,
      now: () => NOW,
    };
    return createApp(deps);
  }
  const live = (moduleRef: string) => ({ moduleRef, height: w.chain.tip, checkedAtMs: NOW });

  it('serves the live and expected modules with the recorded history', async () => {
    await followAll(await worldFollower(sql, w));
    const ok = app({ expected: NEXT_MODULE, live: live(NEXT_MODULE), matches: true, error: null });
    const res = await ok.request('/v1/bureau/module');
    expect(res.status).toBe(200);
    const body = bureauModuleSchema.parse(await res.json());
    expect(body).toEqual({
      contract: '<13064,0>',
      expected: NEXT_MODULE,
      live: { moduleRef: NEXT_MODULE, height: String(w.chain.tip), checkedAt: '2026-11-20T10:00:00.000Z' },
      matches: true,
      error: null,
      history: [
        { kind: 'init', moduleRef: INIT_MODULE, previous: null, blockHeight: String(w.at.init), txHash: txHash('init'), at: new Date(w.chain.timeOf(w.at.init as bigint)).toISOString() },
        { kind: 'upgrade', moduleRef: NEXT_MODULE, previous: INIT_MODULE, blockHeight: String(w.at.upgrade), txHash: txHash('upgrade'), at: new Date(w.chain.timeOf(w.at.upgrade as bigint)).toISOString() },
      ],
      // The one-off re-read has not run, so the history is not known to be complete.
      historyThrough: null,
    });
    await backfillBureauModules({ sql, chain: w.chain, watched: WATCHED, bureauStart: START, log: silentLogger });
    const complete = bureauModuleSchema.parse(await (await ok.request('/v1/bureau/module')).json());
    expect(complete.historyThrough).toBe(String(w.chain.tip));
    expect(complete.history).toHaveLength(2);
    expect(healthSchema.parse(await (await ok.request('/healthz')).json())).toMatchObject({
      status: 'ok',
      bureauModule: { expected: NEXT_MODULE, live: NEXT_MODULE, matches: true, checkedAt: '2026-11-20T10:00:00.000Z' },
    });
  });

  it('reports degraded while the live module differs from the expected one', async () => {
    const wrong = app({ expected: INIT_MODULE, live: live(NEXT_MODULE), matches: false, error: null });
    const health = healthSchema.parse(await (await wrong.request('/healthz')).json());
    expect(health).toMatchObject({ status: 'degraded', bureauModule: { expected: INIT_MODULE, live: NEXT_MODULE, matches: false } });
    expect(bureauModuleSchema.parse(await (await wrong.request('/v1/bureau/module')).json())).toMatchObject({ matches: false, history: [] });
  });

  it('stays ok while the module is unknown or unchecked', async () => {
    for (const status of [
      { expected: NEXT_MODULE, live: null, matches: null, error: 'Received HTTP status code 429' },
      { expected: null, live: live(NEXT_MODULE), matches: null, error: null },
    ] satisfies BureauModuleStatus[]) {
      const health = healthSchema.parse(await (await app(status).request('/healthz')).json());
      expect(health.status).toBe('ok');
      expect(health.bureauModule.matches).toBeNull();
    }
    const unknown = bureauModuleSchema.parse(await (await app({ expected: NEXT_MODULE, live: null, matches: null, error: 'boom' }).request('/v1/bureau/module')).json());
    expect(unknown).toMatchObject({ live: null, matches: null, error: 'boom' });
  });
});
