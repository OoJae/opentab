/**
 * Per-client request limits: one token bucket per client key, refilled at `perMinute` tokens a
 * minute and holding at most `burst`. The map is bounded: past `maxKeys` clients, the least
 * recently seen one is forgotten.
 */

export interface RateLimiterOptions {
  /** Tokens a minute per key; 0 turns the limiter off. */
  readonly perMinute: number;
  /** Most tokens one key can save up (the burst it may send at once). */
  readonly burst: number;
  /** Milliseconds since the epoch. */
  readonly now?: () => number;
  /** Most keys remembered at once. Default 10 000. */
  readonly maxKeys?: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

export class RateLimiter {
  readonly #perMs: number;
  readonly #burst: number;
  readonly #now: () => number;
  readonly #maxKeys: number;
  /** Least recently seen first. */
  readonly #buckets = new Map<string, Bucket>();

  constructor(o: RateLimiterOptions) {
    this.#perMs = Math.max(0, o.perMinute) / 60_000;
    this.#burst = Math.max(1, o.burst);
    this.#now = o.now ?? Date.now;
    this.#maxKeys = o.maxKeys ?? 10_000;
  }

  get enabled(): boolean {
    return this.#perMs > 0;
  }

  /** Takes one token for `key`: 0 when the request may proceed, else the whole seconds until a token is free. */
  take(key: string): number {
    if (!this.enabled) return 0;
    const now = this.#now();
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      while (this.#buckets.size >= this.#maxKeys) {
        const oldest = this.#buckets.keys().next().value;
        if (oldest === undefined) break;
        this.#buckets.delete(oldest);
      }
      bucket = { tokens: this.#burst, at: now };
    } else {
      bucket.tokens = Math.min(this.#burst, bucket.tokens + Math.max(0, now - bucket.at) * this.#perMs);
      bucket.at = now;
      this.#buckets.delete(key);
    }
    this.#buckets.set(key, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - bucket.tokens) / this.#perMs / 1000));
  }

  /** Number of keys remembered. */
  get size(): number {
    return this.#buckets.size;
  }
}
