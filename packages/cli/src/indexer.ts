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

export interface IndexerPort {
  /** The bureau events the indexer holds for a line or a tab, oldest first. */
  events(kind: 'lines' | 'tabs', id: bigint): Promise<readonly IndexedBureauEvent[]>;
}

/** {@link IndexerPort} over HTTP. */
export class HttpIndexer implements IndexerPort {
  readonly #client: IndexerClient;

  constructor(baseUrl: string, fetchImpl: typeof fetch) {
    this.#client = new IndexerClient({ baseUrl, fetch: (input, init) => fetchImpl(input, { ...init, redirect: 'error' }), timeoutMs: 15_000 });
  }

  async events(kind: 'lines' | 'tabs', id: bigint): Promise<readonly IndexedBureauEvent[]> {
    const what = kind === 'lines' ? 'line' : 'tab';
    try {
      const record = kind === 'lines' ? await this.#client.line(id) : await this.#client.tab(id);
      return record.events;
    } catch (e) {
      if (e instanceof IndexerApiError && e.status === 404) throw new CliError('not_found', `the indexer has no ${what} ${id}`);
      if (e instanceof IndexerApiError) throw new CliError('indexer_error', `${this.#client.baseUrl}/v1/bureau/${kind}/${id}: ${e.code} (${e.message})`);
      throw e;
    }
  }
}
