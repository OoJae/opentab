/**
 * One-off, bounded CIS-8 backfill for the history before the follower's start height.
 *
 * Scanning every block since the CIS-8 instance was created (about 7.6M blocks on testnet) is not
 * practical against the rate-limited public node, so the backfill is targeted:
 * 1. `CIS-8.view` at the block before the follower's start lists every registration (Active and
 *    Revoked) with its `last_updated` block time.
 * 2. The block with exactly that slot time is found by interpolation search between the instance's
 *    creation block and the follower's start, and its CIS-8 events are ingested.
 * 3. When that block does not hold the key's registration (it was revoked or its metadata changed
 *    later), the registration block is found by binary search on `ownerOfKey` existence (a
 *    registration is never deleted, so existence is monotonic), and its events are ingested.
 * Events are decoded with the codec and inserted idempotently; every block read also brings in the
 * other CIS-8 events it holds. Per-key progress is stored, so a restart resumes.
 *
 * An event the codec cannot decode goes to the {@link UndecodablePolicy} with the follower's start as
 * the anchor: from a module before the pinned one it is recorded and the backfill goes on; otherwise
 * the backfill halts (`halted: …` in /healthz) and is not retried until the process restarts.
 */
import { type Registration, toHex } from '@opentab/codec';
import type { Cis8Reader } from '../bureau/reader.js';
import type { ChainPort, WatchedContracts } from '../chain/types.js';
import { getKv, KV, setKv } from '../db/kv.js';
import type { EventRow } from '../db/rows.js';
import type { Sql } from '../db/sql.js';
import { type Logger, messageOf } from '../log.js';
import { decodeTx } from './decode.js';
import { cis8Data, cis8Key } from './eventData.js';
import { isFatal } from './follower.js';
import { insertEvent, refreshProjections } from './insert.js';
import { recordUndecodable, type UndecodablePolicy } from './undecodable.js';

/** Finds block heights by slot time, caching every time it reads. */
export class BlockLocator {
  readonly #chain: ChainPort;
  readonly #times = new Map<bigint, number>();
  readonly #maxCache: number;

  constructor(chain: ChainPort, maxCache = 100_000) {
    this.#chain = chain;
    this.#maxCache = maxCache;
  }

  async time(height: bigint): Promise<number> {
    const hit = this.#times.get(height);
    if (hit !== undefined) return hit;
    const at = (await this.#chain.blockInfo(await this.#chain.blockAt(height))).at;
    if (this.#times.size >= this.#maxCache) this.#times.clear();
    this.#times.set(height, at);
    return at;
  }

  /** The height in [lo, hi] whose slot time is exactly `t`, or null. */
  async byTime(t: number, lo: bigint, hi: bigint): Promise<bigint | null> {
    let tlo = await this.time(lo);
    let thi = await this.time(hi);
    for (let step = 0; step < 200; step++) {
      if (t === tlo) return lo;
      if (t === thi) return hi;
      if (t < tlo || t > thi || hi - lo <= 1n) return null;
      // Alternate interpolation with bisection: fast on regular block times, bounded otherwise.
      let guess = step % 2 === 0 ? lo + ((hi - lo) * BigInt(t - tlo)) / BigInt(thi - tlo) : (lo + hi) / 2n;
      if (guess <= lo) guess = lo + 1n;
      if (guess >= hi) guess = hi - 1n;
      const tg = await this.time(guess);
      if (tg === t) return guess;
      if (tg < t) {
        lo = guess;
        tlo = tg;
      } else {
        hi = guess;
        thi = tg;
      }
    }
    return null;
  }
}

export interface Cis8BackfillDeps {
  readonly sql: Sql;
  readonly chain: ChainPort;
  readonly cis8: Cis8Reader;
  readonly watched: WatchedContracts;
  readonly log: Logger;
  /** Height of the CIS-8 instance's creation block. */
  readonly cis8Start: bigint;
  /** First height the follower applies. */
  readonly followStart: bigint;
  /** Classifies undecodable events; without it the first one fails the run. */
  readonly undecodable?: UndecodablePolicy;
}

export interface Cis8BackfillOptions {
  /** Keys located at once. Default 2. */
  readonly concurrency?: number;
}

/** A CIS-8 event a block holds: its kind and key (namespace, type and hex joined by NUL). */
interface SeenEvent {
  readonly kind: string;
  readonly key: string | null;
}

const keyText = (r: Registration): [string, string, string] => [r.externalKey.namespace, r.externalKey.keyType, toHex(r.externalKey.publicKey)];

export class Cis8Backfill {
  readonly #deps: Cis8BackfillDeps;
  readonly #locator: BlockLocator;
  readonly #concurrency: number;
  #state = 'pending';
  #missing = 0;

  constructor(deps: Cis8BackfillDeps, opts: Cis8BackfillOptions = {}) {
    this.#deps = deps;
    this.#locator = new BlockLocator(deps.chain);
    this.#concurrency = Math.max(1, opts.concurrency ?? 2);
  }

  status(): string {
    return this.#missing > 0 ? `${this.#state} (${this.#missing} not located)` : this.#state;
  }

  async run(signal?: AbortSignal): Promise<void> {
    const { sql, chain, cis8, log, followStart } = this.#deps;
    if ((await getKv(sql, KV.cis8Backfill)) === 'done') {
      this.#state = 'done';
      return;
    }
    this.#state = 'running';
    try {
      const last = followStart - 1n;
      const regs = await cis8.registrations(await chain.blockAt(last));
      const done = new Set(
        (await sql.query<{ namespace: string; key_type: string; key_hex: string; outcome: string }>('SELECT namespace, key_type, key_hex, outcome FROM backfill_cis8')).map((r) => {
          if (r.outcome !== 'registered') this.#missing += 1;
          return `${r.namespace}\u0000${r.key_type}\u0000${r.key_hex}`;
        }),
      );
      const todo = regs.filter((r) => !done.has(keyText(r).join('\u0000')));
      let next = 0;
      // After one worker fails the others start no new key.
      let failed = false;
      const worker = async (): Promise<void> => {
        try {
          while (!failed && next < todo.length && signal?.aborted !== true) await this.#locate(todo[next++] as Registration, last);
        } catch (e) {
          failed = true;
          throw e;
        }
      };
      await Promise.all(Array.from({ length: this.#concurrency }, worker));
      if (signal?.aborted === true) {
        this.#state = 'pending';
        return;
      }
      await setKv(sql, KV.cis8Backfill, 'done');
      this.#state = 'done';
      log('info', 'cis8 backfill done', { registrations: regs.length, notLocated: this.#missing });
    } catch (e) {
      // A fatal error (an undecodable event that may come from the pinned module) is not retried.
      this.#state = `${isFatal(e) ? 'halted' : 'failed'}: ${messageOf(e)}`;
      throw e;
    }
  }

  async #locate(reg: Registration, last: bigint): Promise<void> {
    const { sql, cis8Start } = this.#deps;
    const [ns, type, hex] = keyText(reg);
    const id = `${ns}\u0000${type}\u0000${hex}`;
    const isRegistration = (seen: readonly SeenEvent[]): boolean => seen.some((e) => e.kind === 'ExternalKeyRegistered' && e.key === id);
    let found = false;
    const at = await this.#locator.byTime(Number(reg.lastUpdated), cis8Start, last);
    if (at !== null) found = isRegistration(await this.#ingestBlock(at));
    if (!found) {
      const first = await this.#firstRegistered(reg, cis8Start, at ?? last);
      if (first !== null) found = isRegistration(await this.#ingestBlock(first));
    }
    if (!found) {
      this.#missing += 1;
      this.#deps.log('warn', 'cis8 registration not located', { namespace: ns, keyType: type });
    }
    await sql.query(
      'INSERT INTO backfill_cis8 (namespace, key_type, key_hex, outcome) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [ns, type, hex, found ? 'registered' : 'not_found'],
    );
  }

  /** The first height in [lo, hi] at which `ownerOfKey` knows the key (it must know it at hi). */
  async #firstRegistered(reg: Registration, lo: bigint, hi: bigint): Promise<bigint | null> {
    const { chain, cis8 } = this.#deps;
    const known = async (h: bigint): Promise<boolean> => (await cis8.ownerOfKey(reg.externalKey, await chain.blockAt(h))) !== null;
    if (!(await known(hi))) return null;
    while (lo < hi) {
      const mid = (lo + hi) / 2n;
      if (await known(mid)) hi = mid;
      else lo = mid + 1n;
    }
    return lo;
  }

  /** Decodes and stores every CIS-8 event of the block at `height`; returns what the block holds. */
  async #ingestBlock(height: bigint): Promise<SeenEvent[]> {
    const { sql, chain, watched, undecodable: policy, followStart } = this.#deps;
    const hash = await chain.blockAt(height);
    const mode = policy === undefined ? 'throw' : 'collect';
    const all = (await chain.blockItems(hash)).map((tx) => decodeTx(tx, watched, (s) => s === 'cis8', { undecodable: mode }));
    const decoded = all.filter((d) => d.events.length > 0 || d.undecodable.length > 0);
    if (decoded.length === 0) return [];
    // History before the pinned module is recorded; anything else throws a fatal error here. Every
    // transaction goes in, so an upgrade earlier in the block counts.
    const skipped = policy === undefined || decoded.every((d) => d.undecodable.length === 0) ? [] : await policy.resolve({ height, hash }, all, followStart - 1n, 'backfill');
    const at = (await chain.blockInfo(hash)).at;
    const seen: SeenEvent[] = [];
    await sql.transaction(async (q) => {
      await recordUndecodable(q, skipped);
      const inserted: EventRow[] = [];
      for (const d of decoded) {
        for (const ev of d.events) {
          if (ev.source !== 'cis8') continue;
          const k = cis8Key(ev.event);
          const ne = {
            source: 'cis8' as const,
            blockHeight: height,
            blockHash: hash,
            txHash: d.tx.hash,
            txIndex: d.tx.index,
            eventIndex: ev.index,
            atMs: at,
            kind: ev.event.type,
            data: cis8Data(ev.event),
            rawHex: ev.rawHex,
            origin: 'backfill' as const,
            key: k === null ? null : { namespace: k.namespace, keyType: k.keyType, keyHex: toHex(k.publicKey) },
          };
          const row = await insertEvent(q, ne);
          if (row !== null) inserted.push(row);
          seen.push({ kind: ne.kind, key: ne.key === null ? null : `${ne.key.namespace}\u0000${ne.key.keyType}\u0000${ne.key.keyHex}` });
        }
      }
      await refreshProjections(q, inserted);
    });
    return seen;
  }
}
