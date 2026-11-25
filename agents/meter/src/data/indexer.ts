/**
 * {@link MeterData} over the indexer / standing API (@opentab/indexer-client validates every
 * answer against the contract's zod schemas). A 404 is "no such record"; a busy indexer (429, 503)
 * is waited out with backoff (it rate-limits per client, and a buyer's burst of paid calls arrives
 * from Meter as one client); any other failure, or a busy spell that outlasts the backoff, is
 * {@link DataError} `unavailable` (single lookups then fall back to the chain, which Scout cannot
 * use: 50 of 950 paid calls on 25 Nov 2026).
 */
import { type AgentSummary, type Cis8Key, IndexerApiError, type IndexerClient, type Page } from '@opentab/indexer-client';
import { type AgentFilter, type AgentRecord, DataError, type KeyFilter, type KeyRecord, type KeyRef, type MeterData } from './port.js';

/** The slice of IndexerClient Meter reads. */
export type IndexerReads = Pick<IndexerClient, 'agents' | 'agent' | 'walletHistory' | 'cis8Keys' | 'cis8Key' | 'standing'>;

/** How a busy indexer is waited out: waits from `baseDelayMs` doubling to `maxDelayMs`. */
export interface BusyRetry {
  readonly attempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Six attempts with five waits between them, 0.25 s doubling: 0.25 + 0.5 + 1 + 2 + 4 s, about 7.75 s
 * at most (the 8 s cap on one wait is never reached), inside tab-gate's 60 s upstream timeout.
 */
export const INDEXER_BUSY_RETRY: BusyRetry = Object.freeze({ attempts: 6, baseDelayMs: 250, maxDelayMs: 8_000 });

const BUSY_STATUSES: ReadonlySet<number> = new Set([429, 503]);

async function patient<T>(call: () => Promise<T>, retry: BusyRetry): Promise<T> {
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof IndexerApiError) || !BUSY_STATUSES.has(e.status) || attempt >= retry.attempts) throw e;
      await sleep(Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1)));
    }
  }
}

function unavailable(e: unknown): DataError {
  if (e instanceof IndexerApiError) return new DataError('unavailable', `indexer: ${e.code}`);
  return new DataError('unavailable', 'indexer: unexpected failure');
}

export class IndexerData implements MeterData {
  readonly #client: IndexerReads;
  readonly #retry: BusyRetry;

  constructor(client: IndexerReads, retry: BusyRetry = INDEXER_BUSY_RETRY) {
    this.#client = client;
    this.#retry = retry;
  }

  async #list<T>(call: () => Promise<Page<T>>): Promise<Page<T>> {
    try {
      return await patient(call, this.#retry);
    } catch (e) {
      throw unavailable(e);
    }
  }

  async #single<T>(call: () => Promise<T>): Promise<T | null> {
    try {
      return await patient(call, this.#retry);
    } catch (e) {
      if (e instanceof IndexerApiError && e.status === 404) return null;
      throw unavailable(e);
    }
  }

  agents(q: AgentFilter): Promise<Page<AgentSummary>> {
    return this.#list(() => this.#client.agents(q));
  }

  async agent(token: bigint): Promise<AgentRecord | null> {
    const agent = await this.#single(() => this.#client.agent(token));
    return agent === null ? null : { source: 'indexer', agent };
  }

  walletHistory(token: bigint) {
    return this.#single(() => this.#client.walletHistory(token));
  }

  cis8Keys(q: KeyFilter): Promise<Page<Cis8Key>> {
    return this.#list(() => this.#client.cis8Keys(q));
  }

  async cis8Key(ref: KeyRef): Promise<KeyRecord | null> {
    const key = await this.#single(() => this.#client.cis8Key(ref.namespace, ref.keyId));
    // The indexer path names no key type; an entry of another type is not this ExternalKeyId.
    return key === null || key.keyType !== ref.keyType ? null : { source: 'indexer', key };
  }

  standing(key: string) {
    return this.#single(() => this.#client.standing(key));
  }
}
