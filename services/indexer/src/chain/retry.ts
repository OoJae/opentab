/**
 * Retry with exponential backoff and jitter for chain reads. The public testnet node answers bursts
 * with HTTP 429 (surfaced by gRPC as UNAVAILABLE); a 429 closes a gate shared by every caller, so
 * concurrent workers back off together instead of hammering the node.
 */
import { ChainCompatError, type ChainPort, type ChainRates, type BlockInfo, type ContractRef, InvokeRejectedError, type RawTx } from './types.js';

export interface RetryOptions {
  /** Attempts after the first. Default 8. */
  readonly retries?: number;
  /** First backoff. Default 500 ms. */
  readonly baseMs?: number;
  /** Backoff ceiling. Default 60 s. */
  readonly maxMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

/** gRPC status codes (names and numbers) that a retry can fix. */
const TRANSIENT_CODES = new Set<string | number>(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'RESOURCE_EXHAUSTED', 'ABORTED', 14, 4, 8, 10]);

/** Whether a chain error is worth retrying (rate limits, timeouts, dropped connections). */
export function isTransient(e: unknown): boolean {
  if (e instanceof InvokeRejectedError || e instanceof ChainCompatError) return false;
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' || typeof code === 'number') {
    if (TRANSIENT_CODES.has(code)) return true;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return /\b(429|502|503|504)\b|timed? ?out|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|network/i.test(msg);
}

export function isRateLimited(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\b429\b|RESOURCE_EXHAUSTED|rate.?limit/i.test(msg) || (e as { code?: unknown } | null)?.code === 'RESOURCE_EXHAUSTED';
}

/** Runs `op` with retries; a rate-limited failure pauses every caller sharing `gate`. */
export class Backoff {
  readonly #retries: number;
  readonly #base: number;
  readonly #max: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #onRetry: (error: unknown, attempt: number, delayMs: number) => void;
  #pausedUntil = 0;

  constructor(opts: RetryOptions = {}) {
    this.#retries = opts.retries ?? 8;
    this.#base = opts.baseMs ?? 500;
    this.#max = opts.maxMs ?? 60_000;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#now = opts.now ?? Date.now;
    this.#random = opts.random ?? Math.random;
    this.#onRetry = opts.onRetry ?? (() => {});
  }

  /** Milliseconds until the shared gate opens. */
  get pausedForMs(): number {
    return Math.max(0, this.#pausedUntil - this.#now());
  }

  async run<T>(op: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const wait = this.pausedForMs;
      if (wait > 0) await this.#sleep(wait);
      try {
        return await op();
      } catch (e) {
        if (!isTransient(e) || attempt >= this.#retries) throw e;
        const exp = Math.min(this.#max, this.#base * 2 ** attempt);
        const delay = Math.round(exp / 2 + this.#random() * (exp / 2));
        if (isRateLimited(e)) this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + delay);
        this.#onRetry(e, attempt + 1, delay);
        await this.#sleep(delay);
      }
    }
  }
}

/** A {@link ChainPort} whose every read goes through a shared {@link Backoff}. */
export class RetryingChain implements ChainPort {
  readonly #inner: ChainPort;
  readonly #backoff: Backoff;

  constructor(inner: ChainPort, backoff: Backoff) {
    this.#inner = inner;
    this.#backoff = backoff;
  }

  lastFinalizedHeight(): Promise<bigint> {
    return this.#backoff.run(() => this.#inner.lastFinalizedHeight());
  }

  blockAt(height: bigint): Promise<string> {
    return this.#backoff.run(() => this.#inner.blockAt(height));
  }

  blockInfo(hash: string): Promise<BlockInfo> {
    return this.#backoff.run(() => this.#inner.blockInfo(hash));
  }

  blockItems(hash: string): Promise<RawTx[]> {
    return this.#backoff.run(() => this.#inner.blockItems(hash));
  }

  rates(blockHash: string): Promise<ChainRates> {
    return this.#backoff.run(() => this.#inner.rates(blockHash));
  }

  invoke(contract: ContractRef, method: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array> {
    return this.#backoff.run(() => this.#inner.invoke(contract, method, parameter, blockHash));
  }

  finalizedTxBlock(txHash: string): Promise<string | null> {
    return this.#backoff.run(() => this.#inner.finalizedTxBlock(txHash));
  }

  instanceExists(contract: ContractRef, blockHash: string): Promise<boolean> {
    return this.#backoff.run(() => this.#inner.instanceExists(contract, blockHash));
  }
}
