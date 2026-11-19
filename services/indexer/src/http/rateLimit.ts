/**
 * Fixed-window rate limiter keyed by client (in memory, single replica). The key map is bounded:
 * expired windows are swept, and the oldest keys are evicted beyond `maxKeys`.
 */
export interface RateLimiterOptions {
  readonly limit: number;
  readonly windowMs: number;
  /** Default 50 000. */
  readonly maxKeys?: number;
  readonly now?: () => number;
}

export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #windows = new Map<string, { count: number; resetAt: number }>();

  constructor(o: RateLimiterOptions) {
    this.#limit = o.limit;
    this.#windowMs = o.windowMs;
    this.#maxKeys = o.maxKeys ?? 50_000;
    this.#now = o.now ?? Date.now;
  }

  /** Counts one request for `key`; `ok: false` with the wait when over the limit. */
  take(key: string): { ok: boolean; retryAfterMs: number } {
    const now = this.#now();
    let w = this.#windows.get(key);
    if (w === undefined || now >= w.resetAt) {
      if (w === undefined && this.#windows.size >= this.#maxKeys) this.#evict(now);
      w = { count: 0, resetAt: now + this.#windowMs };
      this.#windows.delete(key);
      this.#windows.set(key, w);
    }
    if (w.count >= this.#limit) return { ok: false, retryAfterMs: w.resetAt - now };
    w.count += 1;
    return { ok: true, retryAfterMs: 0 };
  }

  #evict(now: number): void {
    for (const [k, w] of this.#windows) if (now >= w.resetAt) this.#windows.delete(k);
    while (this.#windows.size >= this.#maxKeys) {
      const oldest = this.#windows.keys().next().value;
      if (oldest === undefined) break;
      this.#windows.delete(oldest);
    }
  }
}
