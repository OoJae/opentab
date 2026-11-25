/**
 * The tab_bureau module: the history of the modules the instance has run, and a watch on the module
 * it runs now.
 *
 * `upgrade` is an admin entrypoint and takes effect in the transaction that calls it (no timelock
 * on testnet). The node reports it as an `Upgraded` trace element (from, to), and the bureau logs
 * ParamsChanged { what: 4 } before it. Nothing off chain is told, so:
 *
 * - the follower records the init module and every `Upgraded` element of the bureau in
 *   `bureau_modules`, in the same database transaction as its block ({@link recordBureauModules});
 *   blocks applied before that table existed are read again once ({@link backfillBureauModules});
 * - {@link BureauModuleWatch} reads the module the instance runs at the last finalized block (it
 *   does not wait for the follower to catch up) and compares it with `EXPECTED_BUREAU_MODULE`: a
 *   difference is logged at error on every check and turns /healthz `degraded`.
 */
import { type ChainPort, type ContractRef, formatContract, type WatchedContracts } from '../chain/types.js';
import { getKv, getKvBigint, KV, setKv } from '../db/kv.js';
import type { Queryable, Sql } from '../db/sql.js';
import { type DecodedTx, decodeTx } from '../ingest/decode.js';
import { iso } from '../ingest/eventData.js';
import { type Logger, messageOf } from '../log.js';

/** A module reference: 32 bytes, lowercase hex. */
export const MODULE_REF = /^[0-9a-f]{64}$/;

export interface BureauModuleEntry {
  readonly kind: 'init' | 'upgrade';
  readonly moduleRef: string;
  /** The module before an upgrade; null for the init. */
  readonly previous: string | null;
  readonly blockHeight: bigint;
  readonly txHash: string;
  readonly atMs: number;
}

/**
 * Records the bureau's module changes in one decoded transaction: the module it was created from,
 * and each `Upgraded` element in trace order. Idempotent per (transaction, ordinal).
 */
export async function recordBureauModules(q: Queryable, block: { readonly height: bigint; readonly at: number }, d: DecodedTx): Promise<BureauModuleEntry[]> {
  const entries: BureauModuleEntry[] = [];
  const base = { blockHeight: block.height, txHash: d.tx.hash, atMs: block.at };
  if (d.initialized?.source === 'bureau' && d.initialized.moduleRef !== null) {
    entries.push({ ...base, kind: 'init', moduleRef: d.initialized.moduleRef, previous: null });
  }
  for (const u of d.upgrades) if (u.source === 'bureau') entries.push({ ...base, kind: 'upgrade', moduleRef: u.to, previous: u.from });
  for (const [ordinal, e] of entries.entries()) {
    await q.query(
      `INSERT INTO bureau_modules (tx_hash, ordinal, kind, module_ref, from_module, block_height, tx_index, at_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (tx_hash, ordinal) DO NOTHING`,
      [e.txHash, ordinal, e.kind, e.moduleRef, e.previous, e.blockHeight.toString(), d.tx.index, e.atMs],
    );
  }
  return entries;
}

/** The recorded history, oldest first (at most 1000 entries). */
export async function bureauModuleHistory(q: Queryable): Promise<BureauModuleEntry[]> {
  const rows = await q.query<{ kind: 'init' | 'upgrade'; module_ref: string; from_module: string | null; h: string; tx_hash: string; at_ms: string }>(
    `SELECT kind, module_ref, from_module, block_height::text AS h, tx_hash, at_ms::text AS at_ms
     FROM bureau_modules ORDER BY block_height, tx_index, ordinal LIMIT 1000`,
  );
  return rows.map((r) => ({ kind: r.kind, moduleRef: r.module_ref, previous: r.from_module, blockHeight: BigInt(r.h), txHash: r.tx_hash, atMs: Number(r.at_ms) }));
}

/** The history as the API shows it (services/indexer/API.md, `GET /v1/bureau/module`). */
export function moduleEntryJson(e: BureauModuleEntry): { kind: 'init' | 'upgrade'; moduleRef: string; previous: string | null; blockHeight: string; txHash: string; at: string } {
  return { kind: e.kind, moduleRef: e.moduleRef, previous: e.previous, blockHeight: e.blockHeight.toString(), txHash: e.txHash, at: iso(e.atMs) };
}

/** Whether the history covers every block the follower applied (the one-off re-read is done). */
export async function moduleHistoryComplete(q: Queryable): Promise<boolean> {
  return (await getKv(q, KV.bureauModules)) !== null;
}

export interface ModuleBackfillDeps {
  readonly sql: Sql;
  readonly chain: ChainPort;
  readonly watched: WatchedContracts;
  /** Height of the bureau's init block. */
  readonly bureauStart: bigint;
  readonly log: Logger;
}

/**
 * Records the module history of the blocks the follower applied before `bureau_modules` existed:
 * the init block and every block with a bureau `upgrade` call or a ParamsChanged { what: 4 } event
 * (both are in the index), each read again from the node. Runs once (kv `bureau.modules`); the
 * follower records every later block itself. On a fresh index it only marks itself done.
 */
export async function backfillBureauModules(deps: ModuleBackfillDeps): Promise<void> {
  const { sql, chain, watched, bureauStart, log } = deps;
  if (await moduleHistoryComplete(sql)) return;
  const through = await getKvBigint(sql, KV.followHeight);
  let blocks = 0;
  if (through !== null && through >= bureauStart) {
    const rows = await sql.query<{ h: string }>(
      `SELECT block_height::text AS h FROM txs WHERE entrypoint = 'upgrade' AND block_height <= $1
       UNION
       SELECT block_height::text AS h FROM events WHERE source = 'bureau' AND kind = 'ParamsChanged' AND data->>'what' = '4' AND block_height <= $1`,
      [through.toString()],
    );
    const heights = [...new Set([bureauStart, ...rows.map((r) => BigInt(r.h))])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const height of heights) {
      const hash = await chain.blockAt(height);
      const info = await chain.blockInfo(hash);
      const items = await chain.blockItems(hash);
      await sql.transaction(async (q) => {
        // Only the init and upgrade elements are read here; the events were applied by the follower.
        for (const tx of items) await recordBureauModules(q, { height, at: info.at }, decodeTx(tx, watched, (s) => s === 'bureau', { undecodable: 'collect' }));
      });
      blocks += 1;
    }
  }
  await setKv(sql, KV.bureauModules, JSON.stringify({ status: 'done', through: through?.toString() ?? null }));
  log('info', 'bureau module history complete', { blocksRead: blocks, through: through?.toString() ?? null });
}

export interface LiveModule {
  readonly moduleRef: string;
  /** The last finalized height it was read at. */
  readonly height: bigint;
  readonly checkedAtMs: number;
}

export interface BureauModuleStatus {
  /** `EXPECTED_BUREAU_MODULE`, or null when not set. */
  readonly expected: string | null;
  /** The last successful read, or null before the first one. */
  readonly live: LiveModule | null;
  /** Whether `live` equals `expected`; null when either is unknown. */
  readonly matches: boolean | null;
  /** Why the last check failed; null after a successful one. */
  readonly error: string | null;
}

export interface BureauModuleWatchDeps {
  readonly chain: ChainPort;
  readonly bureau: ContractRef;
  readonly expected: string | null;
  readonly log: Logger;
  readonly now?: () => number;
}

/** Reads the module tab_bureau runs at the last finalized block and compares it with the expected one. */
export class BureauModuleWatch {
  readonly #deps: BureauModuleWatchDeps;
  readonly #now: () => number;
  #live: LiveModule | null = null;
  #error: string | null = null;

  constructor(deps: BureauModuleWatchDeps) {
    if (deps.expected !== null && !MODULE_REF.test(deps.expected)) throw new Error('the expected bureau module must be 64 lowercase hex characters');
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  status(): BureauModuleStatus {
    const { expected } = this.#deps;
    const live = this.#live;
    return { expected, live, matches: expected === null || live === null ? null : live.moduleRef === expected, error: this.#error };
  }

  /**
   * One check. A failed read keeps the last known module and records the error; it never throws.
   * A read cut by `signal` (shutdown) is not a failure: nothing is recorded or logged.
   */
  async check(signal?: AbortSignal): Promise<BureauModuleStatus> {
    const { chain, bureau, expected, log } = this.#deps;
    const contract = formatContract(bureau);
    try {
      const height = await chain.lastFinalizedHeight();
      const moduleRef = await chain.instanceModule(bureau, await chain.blockAt(height));
      if (moduleRef === null) throw new Error(`tab_bureau ${contract} does not exist at height ${height}`);
      const before = this.#live;
      this.#live = { moduleRef, height, checkedAtMs: this.#now() };
      this.#error = null;
      if (before === null) log('info', 'tab_bureau module read', { bureau: contract, live: moduleRef, expected, height: height.toString() });
      else if (before.moduleRef !== moduleRef) log('warn', 'tab_bureau module changed', { bureau: contract, from: before.moduleRef, to: moduleRef, height: height.toString() });
      if (expected !== null && moduleRef !== expected) {
        log('error', 'tab_bureau runs a module other than EXPECTED_BUREAU_MODULE', { bureau: contract, live: moduleRef, expected, height: height.toString() });
      }
    } catch (e) {
      if (signal?.aborted === true) return this.status();
      this.#error = messageOf(e).slice(0, 300);
      log('warn', 'tab_bureau module check failed', { bureau: contract, error: this.#error });
    }
    return this.status();
  }
}
