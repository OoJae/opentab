/**
 * Read-only client for the hosted Concordium Agent Registry indexer
 * (https://agent-registry-indexer.concordium.com). Every request names `network=testnet` (the
 * service defaults to devnet) and every response is parsed strictly; a row about another network
 * is rejected. 429 and 503 answers are retried after their `Retry-After`.
 *
 * Its history payloads are raw event hex (`decoded: false`); the bootstrap decodes them with the
 * codec and checks them against the row's tag and token.
 */
import { parseRetryAfter } from '@opentab/registry';
import { z } from 'zod';
import { readTextCapped } from '../util/body.js';

export interface HostedEvent {
  readonly blockHeight: bigint;
  readonly blockHash: string;
  readonly txHash: string;
  readonly eventIndex: number;
  readonly eventTag: number;
  readonly eventName: string;
  readonly tokenId: bigint;
  readonly rawHex: string;
  /** ms since the epoch. */
  readonly at: number;
}

export interface HostedAgentRef {
  readonly token: bigint;
  readonly lastEventBlock: bigint;
}

export interface HostedIndexerPort {
  /** The hosted indexer's testnet sync height. */
  syncHeight(): Promise<bigint>;
  agentPage(offset: number, limit: number): Promise<{ readonly total: number; readonly agents: readonly HostedAgentRef[] }>;
  history(token: bigint): Promise<HostedEvent[]>;
}

const NETWORK = 'testnet';
const height = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const hash = z.string().regex(/^[0-9a-f]{64}$/);

const statusSchema = z.object({ networks: z.object({ testnet: z.object({ sync_height: height }) }) });
const agentsSchema = z.object({
  network: z.literal(NETWORK),
  total: z.number().int().min(0),
  agents: z.array(z.object({ network: z.literal(NETWORK), token_id: height, last_event_block: height.nullable() })).max(500),
});
const historySchema = z.object({
  network: z.literal(NETWORK),
  events: z
    .array(
      z.object({
        block_height: height,
        block_hash: hash,
        tx_hash: hash,
        event_index: z.number().int().min(0).max(65_535),
        event_tag: z.number().int().min(0).max(255),
        event_name: z.string().max(64),
        token_id: height,
        payload: z.object({ raw_hex: z.string().max(65_536).regex(/^(?:[0-9a-f]{2})+$/) }),
        timestamp: z.iso.datetime({ offset: true }),
      }),
    )
    .max(10_000),
});

export interface HostedIndexerOptions {
  readonly baseUrl: string;
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Default 15 s. */
  readonly timeoutMs?: number;
  /** Retries after 429/503 or a network error. Default 5. */
  readonly maxRetries?: number;
  /** Backoff when no Retry-After is given. Default 2 s. */
  readonly backoffMs?: number;
  /** Largest response accepted. Default 8 MiB. */
  readonly maxBytes?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export class HostedIndexerError extends Error {
  override readonly name = 'HostedIndexerError';
}

export class HostedIndexerClient implements HostedIndexerPort {
  readonly #base: string;
  readonly #fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #backoffMs: number;
  readonly #maxBytes: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(opts: HostedIndexerOptions) {
    const url = new URL(opts.baseUrl);
    if (url.protocol !== 'https:') throw new HostedIndexerError('the hosted indexer URL must be https');
    this.#base = url.toString().replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? ((u, init) => fetch(u, init));
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
    this.#maxRetries = opts.maxRetries ?? 5;
    this.#backoffMs = opts.backoffMs ?? 2_000;
    this.#maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async syncHeight(): Promise<bigint> {
    const s = statusSchema.parse(await this.#get('/status'));
    return BigInt(s.networks.testnet.sync_height);
  }

  async agentPage(offset: number, limit: number): Promise<{ total: number; agents: HostedAgentRef[] }> {
    const v = agentsSchema.parse(await this.#get(`/agents?network=${NETWORK}&limit=${limit}&offset=${offset}`));
    return {
      total: v.total,
      agents: v.agents.map((a) => ({ token: BigInt(a.token_id), lastEventBlock: BigInt(a.last_event_block ?? 0) })),
    };
  }

  async history(token: bigint): Promise<HostedEvent[]> {
    const v = historySchema.parse(await this.#get(`/agents/${token.toString()}/history?network=${NETWORK}`));
    return v.events.map((e) => ({
      blockHeight: BigInt(e.block_height),
      blockHash: e.block_hash,
      txHash: e.tx_hash,
      eventIndex: e.event_index,
      eventTag: e.event_tag,
      eventName: e.event_name,
      tokenId: BigInt(e.token_id),
      rawHex: e.payload.raw_hex,
      at: Date.parse(e.timestamp),
    }));
  }

  async #get(path: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.#fetch(`${this.#base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.#timeoutMs) });
      } catch (e) {
        if (attempt >= this.#maxRetries) throw new HostedIndexerError(`hosted indexer unreachable: ${e instanceof Error ? e.message : String(e)}`);
        await this.#sleep(this.#backoffMs * 2 ** attempt);
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        await res.body?.cancel().catch(() => undefined);
        if (attempt >= this.#maxRetries) throw new HostedIndexerError(`hosted indexer is rate limiting (HTTP ${res.status})`);
        await this.#sleep(parseRetryAfter(res.headers.get('retry-after')) ?? this.#backoffMs * 2 ** attempt);
        continue;
      }
      let text: string;
      try {
        text = await readTextCapped(res, this.#maxBytes);
      } catch (e) {
        throw new HostedIndexerError(`hosted indexer response rejected: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!res.ok) throw new HostedIndexerError(`hosted indexer answered HTTP ${res.status} for ${path.split('?')[0]}`);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new HostedIndexerError('hosted indexer answered with invalid JSON');
      }
    }
  }
}
