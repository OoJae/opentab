/**
 * Bounded retry for keyd's read-only node calls: exponential backoff with jitter, only for
 * transient transport errors (gRPC UNAVAILABLE, DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED; an HTTP 429
 * from the public node arrives as UNAVAILABLE "Received HTTP status code 429"). An answer is never
 * retried: a rejected view, malformed bytes, a wrong network or any other status fails at once.
 *
 * A rate-limited failure (RESOURCE_EXHAUSTED or HTTP 429) pauses every read that shares the
 * {@link ReadRetry}, so concurrent lookups back off together instead of hammering the node.
 *
 * Retrying never relaxes keyd's checks: a lookup that still fails is an error (keyd refuses with
 * `unavailable`), and nothing read before a failure is used.
 */
import { KeydError } from '../errors.js';

export interface ReadRetryOptions {
  /** Attempts per call, the first included. Default 4. */
  attempts?: number;
  /** The first backoff step, ms. Default 250. */
  baseDelayMs?: number;
  /** The largest backoff step, ms. Default 4 000. */
  maxDelayMs?: number;
  /** A lookup starts no retry wait that would end later than this after it began, ms. Default 30 000. */
  budgetMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** In [0, 1). */
  random?: () => number;
}

/** gRPC status names (protobuf-ts RpcError) and numbers (grpc-js) a retry can fix. */
const TRANSIENT_CODES: ReadonlySet<string | number> = new Set(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'RESOURCE_EXHAUSTED', 14, 4, 8]);
const RATE_LIMITED_CODES: ReadonlySet<string | number> = new Set(['RESOURCE_EXHAUSTED', 8]);
const HTTP_429 = /\b(?:status code 429|429 Too Many Requests)\b/i;

function codeOf(e: unknown): unknown {
  return typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Whether a node error is worth another attempt. keyd's own errors never are. */
export function isTransientNodeError(e: unknown): boolean {
  if (e instanceof KeydError) return false;
  const code = codeOf(e);
  if ((typeof code === 'string' || typeof code === 'number') && TRANSIENT_CODES.has(code)) return true;
  return HTTP_429.test(messageOf(e));
}

/** Whether the node said "slow down" (RESOURCE_EXHAUSTED or HTTP 429). */
export function isRateLimited(e: unknown): boolean {
  if (e instanceof KeydError) return false;
  const code = codeOf(e);
  if ((typeof code === 'string' || typeof code === 'number') && RATE_LIMITED_CODES.has(code)) return true;
  return HTTP_429.test(messageOf(e));
}

function positiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

export class ReadRetry {
  readonly #attempts: number;
  readonly #base: number;
  readonly #max: number;
  readonly #budget: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  /** Until when every read waits after a rate-limited answer. */
  #pausedUntil = 0;

  constructor(opts: ReadRetryOptions = {}) {
    this.#attempts = positiveInt('attempts', opts.attempts ?? 4);
    this.#base = positiveInt('baseDelayMs', opts.baseDelayMs ?? 250);
    this.#max = positiveInt('maxDelayMs', opts.maxDelayMs ?? 4_000);
    this.#budget = positiveInt('budgetMs', opts.budgetMs ?? 30_000);
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#random = opts.random ?? Math.random;
  }

  /** The deadline of a lookup that starts now. */
  deadline(): number {
    return this.#now() + this.#budget;
  }

  /**
   * Runs `op` until it succeeds, fails with a non-transient error, has made `attempts` attempts,
   * or its next wait would end after `deadline`; then throws the last error.
   */
  async run<T>(op: () => Promise<T>, deadline: number = this.deadline()): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const paused = Math.min(this.#pausedUntil, deadline) - this.#now();
      if (paused > 0) await this.#sleep(paused);
      try {
        return await op();
      } catch (e) {
        if (!isTransientNodeError(e) || attempt >= this.#attempts) throw e;
        const step = Math.min(this.#max, this.#base * 2 ** (attempt - 1));
        const delay = Math.round(step / 2 + this.#random() * (step / 2));
        const now = this.#now();
        if (now + delay > deadline) throw e;
        if (isRateLimited(e)) this.#pausedUntil = Math.max(this.#pausedUntil, now + delay);
        await this.#sleep(delay);
      }
    }
  }
}
