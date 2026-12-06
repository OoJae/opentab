/**
 * The standing API (services/indexer) as a locator: the verify kit asks it which transactions
 * opened a line or tab and which settled it, then re-checks every one of them on chain. Nothing the
 * indexer says is trusted beyond the hashes. Reads go through @opentab/indexer-client, whose zod
 * schemas validate every answer (`GET /v1/bureau/lines/:id`, `GET /v1/bureau/tabs/:id`).
 */
import { type BureauEvent, IndexerApiError, IndexerClient } from '@opentab/indexer-client';
import { CliError } from './errors.js';

/** A bureau event as the indexer reports it. */
export type IndexedBureauEvent = BureauEvent;

export interface EventsOptions {
  /** How long the request may take, ms: the time left before the command's deadline. */
  readonly timeoutMs?: number;
}

export interface IndexerPort {
  /** The bureau events the indexer holds for a line or a tab, oldest first. */
  events(kind: 'lines' | 'tabs', id: bigint, opts?: EventsOptions): Promise<readonly IndexedBureauEvent[]>;
}

/** Longest indexer request, ms (cut to `timeoutMs` when that is shorter). */
export const INDEXER_TIMEOUT_MS = 15_000;

/** {@link IndexerPort} over HTTP. */
export class HttpIndexer implements IndexerPort {
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #client: IndexerClient;

  constructor(baseUrl: string, fetchImpl: typeof fetch) {
    this.#baseUrl = baseUrl;
    this.#fetch = (input, init) => fetchImpl(input, { ...init, redirect: 'error' });
    this.#client = this.#clientFor(INDEXER_TIMEOUT_MS);
  }

  #clientFor(timeoutMs: number): IndexerClient {
    return new IndexerClient({ baseUrl: this.#baseUrl, fetch: this.#fetch, timeoutMs });
  }

  async events(kind: 'lines' | 'tabs', id: bigint, opts: EventsOptions = {}): Promise<readonly IndexedBureauEvent[]> {
    const what = kind === 'lines' ? 'line' : 'tab';
    const left = opts.timeoutMs;
    const client = left === undefined || left >= INDEXER_TIMEOUT_MS ? this.#client : this.#clientFor(Math.max(1, Math.floor(left)));
    try {
      const record = kind === 'lines' ? await client.line(id) : await client.tab(id);
      return record.events;
    } catch (e) {
      if (e instanceof IndexerApiError && e.status === 404) throw new CliError('not_found', `the indexer has no ${what} ${id}`);
      if (e instanceof IndexerApiError) throw new CliError('indexer_error', `${this.#client.baseUrl}/v1/bureau/${kind}/${id}: ${e.code} (${e.message})`);
      throw e;
    }
  }
}
