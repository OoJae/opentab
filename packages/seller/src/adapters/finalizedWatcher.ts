/**
 * {@link ChainEventSource} over gRPC: follows finalized blocks (`getFinalizedBlocks`), reads each
 * block's transaction outcomes (`getBlockTransactionEvents`) and decodes the events logged by the
 * bureau and both registries with the codec. A (re)started stream, an unknown outcome, an event the
 * codec cannot decode, or an upgrade of a watched contract emits `resync`, so caches fail closed.
 */
import {
  isKnown,
  TransactionEventTag,
  TransactionKindString,
  TransactionSummaryType,
  type BlockItemSummary,
  type ConcordiumGRPCClient,
  type Upward,
} from '@concordium/web-sdk';
import { type ContractAddress, decodeBureauEvent, decodeCis8004Event, decodeCis8Event } from '@opentab/codec';
import type { ChainEvent, ChainEventHandler, ChainEventSource, ChainEventSourceStats } from '../ports.js';

export type WatcherGrpcClient = Pick<ConcordiumGRPCClient, 'getFinalizedBlocks' | 'getBlockTransactionEvents'>;

/** The contracts whose events matter to a seller. */
export interface WatchedContracts {
  readonly bureau: ContractAddress;
  readonly cis8: ContractAddress;
  readonly cis8004: ContractAddress;
}

type Source = 'bureau' | 'cis8' | 'cis8004';

function sourceOf(contracts: WatchedContracts, address: { index: bigint; subindex: bigint }): Source | null {
  for (const source of ['bureau', 'cis8', 'cis8004'] as const) {
    const c = contracts[source];
    if (c.index === address.index && c.subindex === address.subindex) return source;
  }
  return null;
}

function decode(source: Source, bytes: Uint8Array): ChainEvent {
  switch (source) {
    case 'bureau':
      return { source, event: decodeBureauEvent(bytes) };
    case 'cis8':
      return { source, event: decodeCis8Event(bytes) };
    case 'cis8004':
      return { source, event: decodeCis8004Event(bytes) };
  }
}

/** The events of watched contracts in one block item, in log order. */
export function eventsFromSummary(summary: Upward<BlockItemSummary>, contracts: WatchedContracts): ChainEvent[] {
  if (!isKnown(summary)) return [{ source: 'resync', reason: 'a block item of an unknown kind' }];
  if (summary.type !== TransactionSummaryType.AccountTransaction || summary.transactionType !== TransactionKindString.Update) {
    return [];
  }
  const out: ChainEvent[] = [];
  for (const trace of summary.events) {
    if (!isKnown(trace)) {
      out.push({ source: 'resync', reason: 'a contract trace element of an unknown kind' });
      continue;
    }
    if (trace.tag === TransactionEventTag.Upgraded) {
      const source = sourceOf(contracts, trace.address);
      if (source !== null) out.push({ source: 'resync', reason: `${source} was upgraded` });
      continue;
    }
    if (trace.tag !== TransactionEventTag.Updated && trace.tag !== TransactionEventTag.Interrupted) continue;
    const source = sourceOf(contracts, trace.address);
    if (source === null) continue;
    for (const logged of trace.events) {
      try {
        out.push(decode(source, Uint8Array.from(logged.buffer)));
      } catch (e) {
        out.push({ source: 'resync', reason: `undecodable ${source} event: ${(e as Error).message}` });
      }
    }
  }
  return out;
}

/**
 * A signal that follows `parent`, for one gRPC call or stream. The gRPC transport adds an abort
 * listener to the signal of every call and never removes it, so one long-lived signal passed to
 * every per-block read kept each read reachable: about 10 KB a block on testnet, until the heap ran
 * out (both hosted tab-gates crashed with "JavaScript heap out of memory" every ~4.4 days).
 * `release()` drops the link to `parent`, so the child, and whatever the transport hung on it, can
 * be collected once the call is done.
 */
function linkedSignal(parent: AbortSignal): { readonly signal: AbortSignal; release(): void } {
  const child = new AbortController();
  const forward = (): void => child.abort(parent.reason);
  if (parent.aborted) child.abort(parent.reason);
  else parent.addEventListener('abort', forward, { once: true });
  return { signal: child.signal, release: () => parent.removeEventListener('abort', forward) };
}

export interface FinalizedWatcherOptions {
  /** First reconnect delay; it doubles up to `maxRetryDelayMs`. Default 1 000 ms. */
  readonly retryDelayMs?: number;
  /** Default 30 000 ms. */
  readonly maxRetryDelayMs?: number;
  /**
   * Called with stream errors before each reconnect. Default: none, but every error is counted in
   * {@link FinalizedBlockWatcher.stats} either way. A throwing callback is ignored.
   */
  readonly onError?: (e: unknown) => void;
  /** Clock of `stats.lastBlockAtMs`. Default `Date.now`. */
  readonly now?: () => number;
}

interface MutableStats {
  streams: number;
  errors: number;
  blocks: number;
  lastBlockHeight: bigint | null;
  lastBlockAtMs: number | null;
}

export class FinalizedBlockWatcher implements ChainEventSource {
  readonly #client: WatcherGrpcClient;
  readonly #contracts: WatchedContracts;
  readonly #retry: number;
  readonly #maxRetry: number;
  readonly #onError: (e: unknown) => void;
  readonly #now: () => number;
  readonly #stats: MutableStats = { streams: 0, errors: 0, blocks: 0, lastBlockHeight: null, lastBlockAtMs: null };

  constructor(client: WatcherGrpcClient, contracts: WatchedContracts, opts: FinalizedWatcherOptions = {}) {
    this.#client = client;
    this.#contracts = contracts;
    this.#retry = opts.retryDelayMs ?? 1_000;
    this.#maxRetry = opts.maxRetryDelayMs ?? 30_000;
    this.#onError = opts.onError ?? (() => {});
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Streams started and failed, and the last finalized block delivered: a stream stuck
   * reconnecting shows as a growing `errors` and a `lastBlockAtMs` that stops moving, while the
   * check_spend cache falls back on its TTL alone.
   */
  get stats(): ChainEventSourceStats {
    return { ...this.#stats };
  }

  subscribe(handler: ChainEventHandler): () => void {
    const abort = new AbortController();
    void this.#run(handler, abort.signal);
    return () => abort.abort();
  }

  async #run(handler: ChainEventHandler, signal: AbortSignal): Promise<void> {
    let delay = this.#retry;
    while (!signal.aborted) {
      // Blocks finalized while disconnected were not seen: start every stream with a resync.
      this.#stats.streams++;
      handler({ source: 'resync', reason: 'finalized-block stream started' });
      const stream = linkedSignal(signal);
      try {
        for await (const block of this.#client.getFinalizedBlocks(stream.signal)) {
          const read = linkedSignal(signal);
          try {
            for await (const summary of this.#client.getBlockTransactionEvents(block.hash, read.signal)) {
              for (const event of eventsFromSummary(summary, this.#contracts)) handler(event);
            }
          } finally {
            read.release();
          }
          this.#stats.blocks++;
          this.#stats.lastBlockHeight = block.height;
          this.#stats.lastBlockAtMs = this.#now();
          delay = this.#retry;
        }
      } catch (e) {
        if (signal.aborted) return;
        this.#stats.errors++;
        try {
          this.#onError(e);
        } catch {
          // A failing log must not stop the watcher.
        }
      } finally {
        stream.release();
      }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        signal.addEventListener('abort', done, { once: true });
      });
      delay = Math.min(delay * 2, this.#maxRetry);
    }
  }
}
