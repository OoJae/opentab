/**
 * {@link MeterData} over the indexer / standing API (@opentab/indexer-client validates every
 * answer against the contract's zod schemas). A 404 is "no such record"; a busy indexer (429, 503)
 * is waited out (it rate-limits per client, and a buyer's burst of paid calls arrives from Meter as
 * one client); any other failure, or a busy spell that outlasts the wait, is {@link DataError}
 * `unavailable` (single lookups then fall back to the chain, which Scout cannot use: 50 of 950 paid
 * calls on 25 Nov 2026, and 80 of 400 in the 28 Nov burst).
 *
 * So that a burst costs the indexer few requests:
 * - **Single flight.** Concurrent identical reads share one request.
 * - **Short cache.** An answer (a 404's "no such record" included) is kept for
 *   {@link IndexerDataOptions.cacheTtlMs} (default 2 s, less than the indexer's own lag behind the
 *   chain), at most {@link IndexerDataOptions.cacheSize} answers. Failures are not kept.
 * - **Retry-After.** A busy answer's `Retry-After` is waited out instead of the backoff step when it
 *   is longer, and when it would end past {@link BusyRetry.maxTotalMs} the read gives up at once
 *   (a single lookup falls back to the chain then) rather than ask again inside the window.
 */
import { type AgentSummary, type Cis8Key, IndexerApiError, type IndexerClient, type Page } from '@opentab/indexer-client';
import { type AgentFilter, type AgentRecord, DataError, type KeyFilter, type KeyRecord, type KeyRef, type MeterData } from './port.js';

/** The slice of IndexerClient Meter reads. */
export type IndexerReads = Pick<IndexerClient, 'agents' | 'agent' | 'walletHistory' | 'cis8Keys' | 'cis8Key' | 'standing'>;

/**
 * How a busy indexer is waited out: waits from `baseDelayMs` doubling to `maxDelayMs`, or the
 * answer's `Retry-After` when it is longer, all waits together at most `maxTotalMs`.
 */
export interface BusyRetry {
  readonly attempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** The most one read waits in all, ms. Default 20 000. */
  readonly maxTotalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Six attempts with five waits between them, 0.25 s doubling (0.25 + 0.5 + 1 + 2 + 4 s), each
 * stretched to the indexer's Retry-After, at most 20 s in all: inside tab-gate's 60 s upstream
 * timeout with an `ask`'s 25 s model call before it.
 */
export const INDEXER_BUSY_RETRY: BusyRetry = Object.freeze({ attempts: 6, baseDelayMs: 250, maxDelayMs: 8_000, maxTotalMs: 20_000 });

const BUSY_STATUSES: ReadonlySet<number> = new Set([429, 503]);

/** The `Retry-After` an indexer error carries, ms (`IndexerApiError.retryAfterMs`), else null. */
function retryAfterMs(e: unknown): number | null {
  const v = (e as { readonly retryAfterMs?: unknown }).retryAfterMs;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

async function patient<T>(call: () => Promise<T>, retry: BusyRetry): Promise<T> {
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const budget = retry.maxTotalMs ?? 20_000;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof IndexerApiError) || !BUSY_STATUSES.has(e.status) || attempt >= retry.attempts) throw e;
      const step = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1));
      const wait = Math.max(step, retryAfterMs(e) ?? 0);
      // Asking again before the indexer's window ends only spends its budget: give up instead.
      if (waited + wait > budget) throw e;
      await sleep(wait);
      waited += wait;
    }
  }
}

export interface IndexerDataOptions {
  readonly retry?: BusyRetry;
  /** How long an answer is kept, ms. Default 2 000; 0 keeps none (concurrent reads still share one request). */
  readonly cacheTtlMs?: number;
  /** Answers kept at most. Default 1 000. */
  readonly cacheSize?: number;
  readonly now?: () => number;
}

const keyPart = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));

function unavailable(e: unknown): DataError {
  if (e instanceof IndexerApiError) return new DataError('unavailable', `indexer: ${e.code}`);
  return new DataError('unavailable', 'indexer: unexpected failure');
}

export class IndexerData implements MeterData {
  readonly #client: IndexerReads;
  readonly #retry: BusyRetry;
  readonly #ttlMs: number;
  readonly #size: number;
  readonly #now: () => number;
  /** Answers by read, oldest first. */
  readonly #kept = new Map<string, { readonly at: number; readonly value: unknown }>();
  readonly #inFlight = new Map<string, Promise<unknown>>();

  /** `opts` may be a {@link BusyRetry} alone (the retry of earlier versions). */
  constructor(client: IndexerReads, opts: IndexerDataOptions | BusyRetry = {}) {
    const o: IndexerDataOptions = 'attempts' in opts ? { retry: opts } : opts;
    this.#client = client;
    this.#retry = o.retry ?? INDEXER_BUSY_RETRY;
    this.#ttlMs = o.cacheTtlMs ?? 2_000;
    this.#size = o.cacheSize ?? 1_000;
    this.#now = o.now ?? Date.now;
  }

  /** One read: kept for the TTL, shared while in flight, waited out while the indexer is busy. */
  async #read<T>(key: string, call: () => Promise<T>): Promise<T> {
    const now = this.#now();
    for (const [k, v] of this.#kept) {
      if (now - v.at < this.#ttlMs) break;
      this.#kept.delete(k);
    }
    const hit = this.#kept.get(key);
    if (hit !== undefined) return hit.value as T;
    const pending = this.#inFlight.get(key);
    if (pending !== undefined) return pending as Promise<T>;
    const run = patient(call, this.#retry);
    this.#inFlight.set(key, run);
    try {
      const value = await run;
      if (this.#ttlMs > 0 && this.#size > 0) {
        this.#kept.delete(key);
        this.#kept.set(key, { at: this.#now(), value });
        for (const k of this.#kept.keys()) {
          if (this.#kept.size <= this.#size) break;
          this.#kept.delete(k);
        }
      }
      return value;
    } finally {
      this.#inFlight.delete(key);
    }
  }

  async #list<T>(key: string, call: () => Promise<Page<T>>): Promise<Page<T>> {
    try {
      return await this.#read(key, call);
    } catch (e) {
      throw unavailable(e);
    }
  }

  async #single<T>(key: string, call: () => Promise<T>): Promise<T | null> {
    try {
      // "No such record" is an answer like any other: kept and shared too.
      return await this.#read(key, async () => {
        try {
          return await call();
        } catch (e) {
          if (e instanceof IndexerApiError && e.status === 404) return null;
          throw e;
        }
      });
    } catch (e) {
      throw unavailable(e);
    }
  }

  agents(q: AgentFilter): Promise<Page<AgentSummary>> {
    return this.#list(`agents:${keyPart(q)}`, () => this.#client.agents(q));
  }

  async agent(token: bigint): Promise<AgentRecord | null> {
    const agent = await this.#single(`agent:${token}`, () => this.#client.agent(token));
    return agent === null ? null : { source: 'indexer', agent };
  }

  walletHistory(token: bigint) {
    return this.#single(`walletHistory:${token}`, () => this.#client.walletHistory(token));
  }

  cis8Keys(q: KeyFilter): Promise<Page<Cis8Key>> {
    return this.#list(`cis8Keys:${keyPart(q)}`, () => this.#client.cis8Keys(q));
  }

  async cis8Key(ref: KeyRef): Promise<KeyRecord | null> {
    const key = await this.#single(`cis8Key:${keyPart([ref.namespace, ref.keyId])}`, () => this.#client.cis8Key(ref.namespace, ref.keyId));
    // The indexer path names no key type; an entry of another type is not this ExternalKeyId.
    return key === null || key.keyType !== ref.keyType ? null : { source: 'indexer', key };
  }

  standing(key: string) {
    return this.#single(`standing:${keyPart(key)}`, () => this.#client.standing(key));
  }
}
