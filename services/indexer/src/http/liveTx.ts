/**
 * `GET /v1/tx/:hash` for transactions the indexer did not record (for example CIS-8004 history that
 * came from the hosted bootstrap): read once from the node, decoded with the codec, cached in memory.
 * Only finalized account transactions are served.
 *
 * These lookups are public, so they must not take the follower's node budget. Their reads go one at
 * a time through a lane of their own ({@link liveTxChain}), started at most `readsPerSecond` a
 * second, inside the shared budget (so a 429 pause still holds them back): however many clients ask,
 * the follower loses at most that share of its reads. At most `maxPending` lookups run or wait in
 * the lane; beyond that a lookup fails at once with {@link LiveTxBusyError}.
 *
 * Per client (the `client` key a lookup names): at most `maxPerClient` of its lookups read the node
 * at once, so one client cannot hold every place in the lane; its further lookups wait their turn
 * (at most `maxQueuedPerClient` of them, then {@link LiveTxLimitError}). It may start at most
 * `perClientPerMinute` node reads a minute ({@link LiveTxLimitError} with the wait). Answers from
 * memory cost nothing: a recorded answer, a hash the node did not know a moment ago (remembered for
 * `missTtlMs`, short, because a transaction that is not finalized yet reads as unknown too), and a
 * read of the same hash already under way, which concurrent lookups share.
 */
import type { TxDetail } from '@opentab/indexer-client';
import { type ChainPort, formatContract, type WatchedContracts } from '../chain/types.js';
import { decodeTx } from '../ingest/decode.js';
import { bureauData, cis8004Data, cis8Data, iso } from '../ingest/eventData.js';
import { microCcdToMicroEur } from '../metrics/eur.js';
import { RateLimiter } from './rateLimit.js';

/** Looks up `hash`; `client` (a client key) is charged for the node reads it starts. */
export type LiveTxLookup = (hash: string, client?: string) => Promise<TxDetail | null>;

/** Too many live lookups are running or waiting; the caller should retry later. */
export class LiveTxBusyError extends Error {
  override readonly name = 'LiveTxBusyError';
}

/** The client has used its share of live lookups; it may try again after `retryAfterMs`. */
export class LiveTxLimitError extends Error {
  override readonly name = 'LiveTxLimitError';
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

/** The chain reads a live lookup makes. */
export type LiveTxChain = Pick<ChainPort, 'finalizedTxBlock' | 'blockItems' | 'blockInfo' | 'rates'>;

export interface LiveTxChainOptions {
  /** Reads started per second, one at a time. */
  readonly readsPerSecond: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** `inner`'s reads one at a time, started at most `readsPerSecond` a second. */
export function liveTxChain(inner: LiveTxChain, opts: LiveTxChainOptions): LiveTxChain {
  if (!(opts.readsPerSecond > 0)) throw new RangeError('readsPerSecond must be positive');
  const interval = 1_000 / opts.readsPerSecond;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  let tail: Promise<unknown> = Promise.resolve();
  let lastStart = Number.NEGATIVE_INFINITY;
  const run = <T>(op: () => Promise<T>): Promise<T> => {
    const next = tail.then(async () => {
      const wait = lastStart + interval - now();
      if (wait > 0) await sleep(wait);
      lastStart = now();
      return op();
    });
    tail = next.catch(() => undefined);
    return next;
  };
  return {
    finalizedTxBlock: (hash) => run(() => inner.finalizedTxBlock(hash)),
    blockItems: (hash) => run(() => inner.blockItems(hash)),
    blockInfo: (hash) => run(() => inner.blockInfo(hash)),
    rates: (hash) => run(() => inner.rates(hash)),
  };
}

export interface LiveTxOptions {
  /** Transactions kept. Default 512. */
  readonly cacheSize?: number;
  /**
   * How long a hash the node does not know is answered from memory. Default 10 s: short, because a
   * transaction just sent is unknown until it is finalized, and a page polling for it should find
   * it soon after.
   */
  readonly missTtlMs?: number;
  /** Lookups reading the node (running or waiting in the lane) at once, for all clients. Default 4. */
  readonly maxPending?: number;
  /** Of those, at most this many for one client; its further lookups wait their turn. Default 2. */
  readonly maxPerClient?: number;
  /** Lookups one client may have waiting for its turn; beyond them {@link LiveTxLimitError}. Default 4. */
  readonly maxQueuedPerClient?: number;
  /** Node reads one client may start a minute; answers from memory are not counted. Default 20. */
  readonly perClientPerMinute?: number;
  readonly now?: () => number;
}

/** How long a client refused for its queue should wait (a lookup takes up to four lane reads). */
const QUEUE_RETRY_MS = 5_000;

export function liveTxLookup(chain: LiveTxChain, watched: WatchedContracts, opts: LiveTxOptions = {}): LiveTxLookup {
  const cacheSize = opts.cacheSize ?? 512;
  const missTtl = opts.missTtlMs ?? 10_000;
  const maxPending = opts.maxPending ?? 4;
  const maxPerClient = opts.maxPerClient ?? 2;
  const maxQueued = opts.maxQueuedPerClient ?? 4;
  const now = opts.now ?? Date.now;
  const budget = new RateLimiter({ limit: opts.perClientPerMinute ?? 20, windowMs: 60_000, now });
  const cache = new Map<string, TxDetail>();
  const misses = new Map<string, number>();
  const inFlight = new Map<string, Promise<TxDetail | null>>();
  /** Per client: its lookups reading the node, and those waiting for one of them to finish. */
  const clients = new Map<string, { running: number; readonly waiting: (() => void)[] }>();

  const read = async (hash: string): Promise<TxDetail | null> => {
    const blockHash = await chain.finalizedTxBlock(hash);
    if (blockHash === null) return null;
    const tx = (await chain.blockItems(blockHash)).find((t) => t.hash === hash);
    if (tx === undefined) return null;
    const [info, rates] = await Promise.all([chain.blockInfo(blockHash), chain.rates(blockHash)]);
    const d = decodeTx(tx, watched);
    const contractOf = { bureau: watched.bureau, cis8: watched.cis8, cis8004: watched.cis8004 };
    const total = tx.costMicroCcd + tx.sponsorCostMicroCcd;
    return {
      hash,
      blockHeight: info.height.toString(),
      at: iso(info.at),
      sender: tx.sender,
      sponsor: tx.sponsor,
      costMicroCcd: total.toString(),
      costEurMicro: microCcdToMicroEur(total, rates).toString(),
      events: d.events.map((ev) => ({
        contract: formatContract(contractOf[ev.source]),
        kind: ev.event.type,
        data: ev.source === 'bureau' ? bureauData(ev.event) : ev.source === 'cis8' ? cis8Data(ev.event) : cis8004Data(ev.event),
      })),
      transfers: [
        ...(tx.kind === 'transfer' && tx.transfer !== null ? [{ from: tx.sender, to: tx.transfer.to, amountMicroCcd: tx.transfer.amount.toString() }] : []),
        ...tx.traces.flatMap((t) => (t.tag === 'transferred' ? [{ from: formatContract(t.from), to: t.to, amountMicroCcd: t.amount.toString() }] : [])),
      ],
    };
  };

  const remember = <V>(m: Map<string, V>, key: string, value: V, max: number): void => {
    m.delete(key);
    if (m.size >= max) {
      const oldest = m.keys().next().value;
      if (oldest !== undefined) m.delete(oldest);
    }
    m.set(key, value);
  };

  /** The answer memory holds for `hash` (a transaction, or null for a recent miss), else undefined. */
  const known = (hash: string): TxDetail | null | undefined => {
    const hit = cache.get(hash);
    if (hit !== undefined) return hit;
    const missUntil = misses.get(hash);
    if (missUntil === undefined) return undefined;
    if (now() < missUntil) return null;
    misses.delete(hash);
    return undefined;
  };

  /** Starts a node read of `hash`, unless the lane is full. */
  const start = async (hash: string): Promise<TxDetail | null> => {
    if (inFlight.size >= maxPending) throw new LiveTxBusyError('too many live transaction lookups; retry later');
    const p = read(hash).then((detail) => {
      if (detail === null) remember(misses, hash, now() + missTtl, 4 * cacheSize);
      else remember(cache, hash, detail, cacheSize);
      return detail;
    });
    inFlight.set(hash, p);
    try {
      return await p;
    } finally {
      inFlight.delete(hash);
    }
  };

  /** A place for `client` among the lookups reading the node, waiting for one if it holds them all. */
  const enter = async (client: string): Promise<void> => {
    let c = clients.get(client);
    if (c === undefined) {
      c = { running: 0, waiting: [] };
      clients.set(client, c);
    }
    if (c.running < maxPerClient) {
      c.running += 1;
      return;
    }
    if (c.waiting.length >= maxQueued) throw new LiveTxLimitError('too many lookups of unrecorded transactions from this client at once; retry later', QUEUE_RETRY_MS);
    const queue = c.waiting;
    // `leave` hands its place over: `running` stays as it is.
    await new Promise<void>((resolve) => queue.push(resolve));
  };

  const leave = (client: string): void => {
    const c = clients.get(client);
    if (c === undefined) return;
    const next = c.waiting.shift();
    if (next !== undefined) next();
    else if (--c.running === 0) clients.delete(client);
  };

  return async (hash, client) => {
    const answer = known(hash);
    if (answer !== undefined) return answer;
    const running = inFlight.get(hash);
    if (running !== undefined) return running;
    if (client === undefined) return start(hash);
    await enter(client);
    try {
      // While it waited, another lookup may have answered this hash or started reading it.
      const later = known(hash);
      if (later !== undefined) return later;
      const shared = inFlight.get(hash);
      if (shared !== undefined) return await shared;
      if (inFlight.size >= maxPending) throw new LiveTxBusyError('too many live transaction lookups; retry later');
      const b = budget.take(client);
      if (!b.ok) throw new LiveTxLimitError('too many lookups of unrecorded transactions from this client; retry later', b.retryAfterMs);
      return await start(hash);
    } finally {
      leave(client);
    }
  };
}
