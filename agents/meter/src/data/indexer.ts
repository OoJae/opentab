/**
 * {@link MeterData} over the indexer / standing API (@opentab/indexer-client validates every
 * answer against the contract's zod schemas). A 404 is "no such record"; any other failure is
 * {@link DataError} `unavailable`.
 */
import { type AgentSummary, type Cis8Key, IndexerApiError, type IndexerClient, type Page } from '@opentab/indexer-client';
import { type AgentFilter, type AgentRecord, DataError, type KeyFilter, type KeyRecord, type KeyRef, type MeterData } from './port.js';

/** The slice of IndexerClient Meter reads. */
export type IndexerReads = Pick<IndexerClient, 'agents' | 'agent' | 'walletHistory' | 'cis8Keys' | 'cis8Key' | 'standing'>;

function unavailable(e: unknown): DataError {
  if (e instanceof IndexerApiError) return new DataError('unavailable', `indexer: ${e.code}`);
  return new DataError('unavailable', 'indexer: unexpected failure');
}

async function list<T>(call: () => Promise<Page<T>>): Promise<Page<T>> {
  try {
    return await call();
  } catch (e) {
    throw unavailable(e);
  }
}

async function single<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof IndexerApiError && e.status === 404) return null;
    throw unavailable(e);
  }
}

export class IndexerData implements MeterData {
  readonly #client: IndexerReads;

  constructor(client: IndexerReads) {
    this.#client = client;
  }

  agents(q: AgentFilter): Promise<Page<AgentSummary>> {
    return list(() => this.#client.agents(q));
  }

  async agent(token: bigint): Promise<AgentRecord | null> {
    const agent = await single(() => this.#client.agent(token));
    return agent === null ? null : { source: 'indexer', agent };
  }

  walletHistory(token: bigint) {
    return single(() => this.#client.walletHistory(token));
  }

  cis8Keys(q: KeyFilter): Promise<Page<Cis8Key>> {
    return list(() => this.#client.cis8Keys(q));
  }

  async cis8Key(ref: KeyRef): Promise<KeyRecord | null> {
    const key = await single(() => this.#client.cis8Key(ref.namespace, ref.keyId));
    // The indexer path names no key type; an entry of another type is not this ExternalKeyId.
    return key === null || key.keyType !== ref.keyType ? null : { source: 'indexer', key };
  }

  standing(key: string) {
    return single(() => this.#client.standing(key));
  }
}
