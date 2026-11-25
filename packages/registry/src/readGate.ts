/**
 * A gate for background node reads (the indexer's badge checks), so they share the public node's
 * rate limit politely with the reads that matter more:
 *
 * - at most `concurrency` reads in flight, and at most `ratePerSecond` started per second (a token
 *   bucket holding up to `burst`);
 * - a read that fails in transit is asked again through {@link retryRead} (the same backoff with
 *   jitter, attempt limit and time budget as `startupRead`, with {@link isTransientReadError});
 * - a rate-limited answer (HTTP 429, `RESOURCE_EXHAUSTED`) closes the gate for every caller for the
 *   retry's wait, and `pausedFor` lets the caller add a pause of its own (another component's
 *   backoff after a 429 from the same node).
 *
 * Answers are never retried, and nothing here sends a transaction.
 */
import type { RegistryGrpcClient } from './grpc.js';
import { isTransientReadError, type ReadRetryInfo, type ReadRetryOptions, retryRead } from './retry.js';

/** Whether a node error says we are being rate limited (rather than slow or disconnected). */
export function isRateLimitedReadError(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  if (code === 'RESOURCE_EXHAUSTED' || code === 8) return true;
  const msg = e instanceof Error ? e.message : String(e);
  return /Received HTTP status code 429\b|\bRESOURCE_EXHAUSTED\b|\b429 Too Many Requests\b/i.test(msg);
}

/** The gate opened only after the read's time was up; the read was not sent. */
class GateTimeoutError extends Error {
  override readonly name = 'GateTimeoutError';

  constructor() {
    super('waited for the read gate past the time allowed');
  }
}

/** Retry settings for gated background reads: 4 attempts within 60 s, waits of 2 s doubling to 20 s. */
export const BACKGROUND_READ_RETRY = { attempts: 4, baseDelayMs: 2_000, maxDelayMs: 20_000, budgetMs: 60_000 } as const satisfies ReadRetryOptions;

export interface ReadGateOptions {
  /** Reads in flight at once. Default 1. */
  readonly concurrency?: number;
  /** Reads started per second, on average. Default 1. */
  readonly ratePerSecond?: number;
  /** Reads that may start back to back after an idle spell. Default 1. */
  readonly burst?: number;
  /** Retry settings for one gated read. Default {@link BACKGROUND_READ_RETRY}. */
  readonly retry?: Omit<ReadRetryOptions, 'onRetry' | 'now' | 'sleep' | 'label'>;
  /** Another pause to honour before each read, in ms (e.g. the follower's backoff after a 429). */
  readonly pausedFor?: () => number;
  /** Called before each retry wait (for a log line). */
  readonly onRetry?: (info: ReadRetryInfo) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

export interface ReadGateStats {
  /** Reads attempted (retries included). */
  readonly attempts: number;
  /** Attempts that ended in a rate-limited answer. */
  readonly rateLimited: number;
  readonly inFlight: number;
  readonly waiting: number;
}

export class ReadGate {
  readonly #concurrency: number;
  readonly #interval: number;
  readonly #burst: number;
  readonly #retry: Omit<ReadRetryOptions, 'onRetry' | 'now' | 'sleep' | 'label'>;
  readonly #pausedFor: () => number;
  readonly #onRetry: ((info: ReadRetryInfo) => void) | undefined;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: (() => number) | undefined;
  #tokens: number;
  #refilledAt: number;
  #pausedUntil = 0;
  #inFlight = 0;
  #waiting = 0;
  #attempts = 0;
  #rateLimited = 0;
  /** Callers waiting for a slot, in arrival order. */
  readonly #queue: (() => void)[] = [];

  constructor(opts: ReadGateOptions = {}) {
    this.#concurrency = Math.max(1, Math.floor(opts.concurrency ?? 1));
    const rate = opts.ratePerSecond ?? 1;
    if (!(rate > 0)) throw new RangeError('ratePerSecond must be positive');
    this.#interval = 1_000 / rate;
    this.#burst = Math.max(1, Math.floor(opts.burst ?? 1));
    this.#retry = opts.retry ?? BACKGROUND_READ_RETRY;
    this.#pausedFor = opts.pausedFor ?? (() => 0);
    this.#onRetry = opts.onRetry;
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    this.#random = opts.random;
    this.#tokens = this.#burst;
    this.#refilledAt = this.#now();
  }

  /** How long the gate stays closed (after a rate-limited answer, or for the outside pause), in ms. */
  get pausedForMs(): number {
    return Math.max(0, this.#pausedUntil - this.#now(), this.#pausedFor());
  }

  stats(): ReadGateStats {
    return { attempts: this.#attempts, rateLimited: this.#rateLimited, inFlight: this.#inFlight, waiting: this.#waiting };
  }

  /** Runs `read` through the gate, retrying transient failures; the final failure is thrown. */
  run<T>(label: string, read: () => Promise<T>): Promise<T> {
    // An attempt that gets its turn after the caller's time ran out is not sent at all.
    const deadline = this.#now() + (this.#retry.budgetMs ?? 30_000);
    return retryRead(() => this.#once(read, deadline), {
      ...this.#retry,
      label,
      isTransient: (e) => e instanceof GateTimeoutError || isTransientReadError(e),
      onRetry: (info) => {
        // A rate-limited answer closes the gate for every caller for this retry's wait.
        if (isRateLimitedReadError(info.error)) this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + info.delayMs);
        this.#onRetry?.(info);
      },
      now: this.#now,
      sleep: this.#sleep,
      ...(this.#random === undefined ? {} : { random: this.#random }),
    });
  }

  async #once<T>(read: () => Promise<T>, deadline: number): Promise<T> {
    await this.#acquire(deadline);
    try {
      this.#attempts += 1;
      return await read();
    } catch (e) {
      if (isRateLimitedReadError(e)) this.#rateLimited += 1;
      throw e;
    } finally {
      this.#release();
    }
  }

  /** Takes a slot and a rate token; throws {@link GateTimeoutError} (slot released) once `deadline` passes. */
  async #acquire(deadline: number): Promise<void> {
    this.#waiting += 1;
    try {
      // A free slot is taken at once; otherwise #release hands one over (the count stays as it is).
      if (this.#inFlight < this.#concurrency && this.#queue.length === 0) this.#inFlight += 1;
      else await new Promise<void>((r) => this.#queue.push(r));
      // Holding the slot, wait out a pause and for a rate token (callers start one at a time).
      for (;;) {
        const left = deadline - this.#now();
        if (left <= 0) {
          this.#release();
          throw new GateTimeoutError();
        }
        const pause = this.pausedForMs;
        if (pause > 0) {
          await this.#sleep(Math.min(pause, left));
          continue;
        }
        this.#refill();
        if (this.#tokens >= 1) {
          this.#tokens -= 1;
          return;
        }
        await this.#sleep(Math.min(Math.ceil((1 - this.#tokens) * this.#interval), left));
      }
    } finally {
      this.#waiting -= 1;
    }
  }

  #refill(): void {
    const t = this.#now();
    const elapsed = Math.max(0, t - this.#refilledAt);
    this.#tokens = Math.min(this.#burst, this.#tokens + elapsed / this.#interval);
    this.#refilledAt = t;
  }

  #release(): void {
    const next = this.#queue.shift();
    if (next === undefined) this.#inFlight -= 1;
    else next();
  }
}

/**
 * The reads of a {@link RegistryGrpcClient}, each through `gate` (for a `RegistryReader` used by a
 * background job such as badge checks). The client itself is not changed.
 */
export function gatedRegistryClient(client: RegistryGrpcClient, gate: ReadGate): RegistryGrpcClient {
  return {
    invokeContract: (...args) => gate.run('invokeContract', () => client.invokeContract(...args)),
    getInstanceInfo: (...args) => gate.run('getInstanceInfo', () => client.getInstanceInfo(...args)),
    getAccountInfo: (...args) => gate.run('getAccountInfo', () => client.getAccountInfo(...args)),
    getConsensusStatus: () => gate.run('getConsensusStatus', () => client.getConsensusStatus()),
  };
}
