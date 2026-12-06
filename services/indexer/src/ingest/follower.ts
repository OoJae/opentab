/**
 * Follows finalized blocks from the stored cursor, a window at a time: the window's block hashes are
 * read in one batch, then the blocks are fetched with bounded concurrency and applied strictly in
 * height order, each in one transaction that also advances the cursor, so a
 * crash resumes at the first unapplied block and a re-applied block is a no-op. Only heights at or
 * below the last finalized block are read, so there is nothing to reorganise.
 *
 * Errors that a retry cannot fix (an undecodable event that may come from a pinned module, an SDK
 * that cannot read a block, a registry upgraded to a module other than its pinned one) halt the
 * follower; the API keeps serving what is stored and /healthz reports the reason. A halt on a
 * registry upgrade ends once the pins name the new module and the process restarts
 * (docs/runbooks/registry-upgrade.md). With an {@link UndecodablePolicy}, an undecodable event
 * from history before the pinned module is recorded with its block instead (src/ingest/undecodable.ts).
 * An upgrade of tab_bureau itself does not halt it: the block records it in `bureau_modules`, and a
 * warning names it (src/bureau/module.ts compares the live module with the expected one).
 *
 * `stop()` returns within moments: no new block is started, a block still being read is dropped
 * (it is read again after a restart), and a block already being written is finished first, so the
 * cursor and the rows always match.
 */
import type { BureauReader } from '../bureau/reader.js';
import { ChainCompatError, type ChainPort } from '../chain/types.js';
import { getKvBigint, KV } from '../db/kv.js';
import type { StreamItem } from '../db/rows.js';
import type { Sql } from '../db/sql.js';
import { type Logger, messageOf } from '../log.js';
import { unlessAborted } from '../chain/retry.js';
import { abortableSleep } from '../util/sleep.js';
import { applyBlock, RegistryUpgradedError } from './apply.js';
import { EventDecodeError } from './decode.js';
import { enrichBlock } from './enrich.js';
import { type FetchedBlock, fetchBlock, type Relevance } from './fetch.js';
import type { PinnedModules, UndecodablePolicy } from './undecodable.js';

export interface FollowerDeps {
  readonly sql: Sql;
  readonly chain: ChainPort;
  readonly reader: BureauReader;
  readonly relevance: Relevance;
  readonly log: Logger;
  /** Receives the SSE messages of every applied block. */
  readonly publish: (items: readonly StreamItem[]) => void;
  /** Classifies undecodable events; without it the first one halts the follower. */
  readonly undecodable?: UndecodablePolicy;
  /** The modules the registries must run; without them every registry upgrade halts the follower. */
  readonly pinned?: PinnedModules;
}

export interface FollowerOptions {
  /** Blocks fetched in parallel. Default 4. */
  readonly concurrency?: number;
  /** Most blocks applied per round. Default 64. */
  readonly window?: number;
  /** Wait when caught up. Default 2 s. */
  readonly pollMs?: number;
  /** Wait after a failed round. Default 5 s. */
  readonly errorDelayMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly now?: () => number;
}

export interface FollowerStatus {
  readonly height: bigint | null;
  /** The last finalized height the node answered; kept when later reads fail. */
  readonly tip: bigint | null;
  readonly halted: string | null;
  /**
   * When the node last answered the tip read (ms), null before it has; `/healthz` is degraded when
   * it is too old, since `tip` and the lag stay as they were while the node cannot be reached.
   * Absent from a status that does not track it.
   */
  readonly tipReadAtMs?: number | null;
}

/** Whether an error means following must stop rather than retry. */
export function isFatal(e: unknown): boolean {
  return e instanceof EventDecodeError || e instanceof ChainCompatError || e instanceof RegistryUpgradedError;
}

export class Follower {
  readonly #deps: FollowerDeps;
  readonly #concurrency: number;
  readonly #window: bigint;
  readonly #pollMs: number;
  readonly #errorDelayMs: number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  #height: bigint | null = null;
  #tip: bigint | null = null;
  #tipReadAt: number | null = null;
  #halted: string | null = null;
  #abort: AbortController | null = null;
  #loop: Promise<void> | null = null;

  constructor(deps: FollowerDeps, opts: FollowerOptions = {}) {
    this.#deps = deps;
    this.#concurrency = Math.max(1, opts.concurrency ?? 4);
    this.#window = BigInt(Math.max(1, opts.window ?? 64));
    this.#pollMs = opts.pollMs ?? 2_000;
    this.#errorDelayMs = opts.errorDelayMs ?? 5_000;
    this.#sleep = opts.sleep ?? abortableSleep;
    this.#now = opts.now ?? Date.now;
  }

  status(): FollowerStatus {
    return { height: this.#height, tip: this.#tip, halted: this.#halted, tipReadAtMs: this.#tipReadAt };
  }

  /**
   * Applies up to `window` blocks after the cursor. Returns how many it applied. With `signal`, it
   * stops between blocks once the signal fires: reads in flight are dropped, a write is finished.
   */
  async runOnce(signal?: AbortSignal): Promise<number> {
    const { sql, chain, reader, relevance, publish, undecodable, pinned } = this.#deps;
    const cursor = await getKvBigint(sql, KV.followHeight);
    if (cursor === null) throw new Error('the follower cursor is not initialised');
    this.#height = cursor;
    const tip = await unlessAborted(chain.lastFinalizedHeight(), signal);
    this.#tip = tip;
    this.#tipReadAt = this.#now();
    if (cursor >= tip) return 0;
    const end = tip < cursor + this.#window ? tip : cursor + this.#window;
    // The window's block hashes in one batch, so each block costs one read (its stream), not two.
    const hashes = await unlessAborted(chain.blockHashes(cursor + 1n, end), signal);

    let next = cursor + 1n;
    const pending: Promise<FetchedBlock>[] = [];
    const launch = (): void => {
      if (next > end || signal?.aborted === true) return;
      const p = fetchBlock(chain, next, relevance, undecodable === undefined ? null : { policy: undecodable, anchor: tip }, hashes[Number(next - cursor - 1n)]);
      p.catch(() => undefined);
      pending.push(p);
      next += 1n;
    };
    for (let i = 0; i < this.#concurrency; i++) launch();
    const tierOf = async (key: string): Promise<number | null> => {
      const rows = await sql.query<{ tier: number }>('SELECT tier FROM lines WHERE standing_key = $1 LIMIT 1', [key]);
      return rows[0] === undefined ? null : Number(rows[0].tier);
    };
    let applied = 0;
    for (let p = pending.shift(); p !== undefined && signal?.aborted !== true; p = pending.shift()) {
      const fb = await unlessAborted(p, signal);
      launch();
      const enr = await unlessAborted(enrichBlock(fb, reader, tierOf), signal);
      // From here the block is written in full, even if a stop arrives meanwhile.
      const items = await applyBlock({ sql, watched: relevance.watched, ...(pinned === undefined ? {} : { pinned }) }, fb, enr, { cursorKey: KV.followHeight });
      this.#height = fb.height;
      for (const d of fb.txs) {
        for (const u of d.upgrades) {
          const at = { from: u.from, to: u.to, height: fb.height.toString(), tx: d.tx.hash };
          if (u.source === 'bureau') this.#deps.log('warn', 'tab_bureau upgrade recorded', at);
          else this.#deps.log('warn', 'registry upgrade to its pinned module followed', { registry: u.source, ...at });
        }
      }
      applied += 1;
      if (items.length > 0) publish(items);
    }
    return applied;
  }

  /** Starts the background loop. */
  start(): void {
    if (this.#loop !== null) return;
    const abort = new AbortController();
    this.#abort = abort;
    this.#loop = this.#run(abort.signal);
  }

  async stop(): Promise<void> {
    this.#abort?.abort();
    await this.#loop;
    this.#loop = null;
  }

  async #run(signal: AbortSignal): Promise<void> {
    const { log } = this.#deps;
    while (!signal.aborted) {
      try {
        const n = await this.runOnce(signal);
        if (n === 0) await this.#sleep(this.#pollMs, signal);
      } catch (e) {
        if (signal.aborted) return;
        if (isFatal(e)) {
          this.#halted = messageOf(e);
          log('error', 'follower halted', { reason: this.#halted, height: this.#height?.toString() ?? null });
          return;
        }
        log('warn', 'follower round failed', { error: messageOf(e), height: this.#height?.toString() ?? null });
        await this.#sleep(this.#errorDelayMs, signal);
      }
    }
  }
}
