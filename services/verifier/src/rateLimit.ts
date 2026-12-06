/**
 * Fixed-window counters. Creating a verification request spends CCD from the anchor account, so
 * it is limited per client and globally per day; verify and attest are limited per client.
 */

export class FixedWindowLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(limit: number, windowMs: number, now: () => number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** The most hits a key may take in one window. */
  get limit(): number {
    return this.#limit;
  }

  /**
   * Counts one hit for `key`; false when the window already has `ceiling` hits (the limit by
   * default; a lower ceiling keeps the rest of the window for other callers).
   */
  take(key: string, ceiling: number = this.#limit): boolean {
    const now = this.#now();
    let w = this.#windows.get(key);
    if (w === undefined || now - w.start >= this.#windowMs) {
      if (this.#windows.size > 10_000) this.#evict(now);
      w = { start: now, count: 0 };
      this.#windows.set(key, w);
    }
    if (w.count >= Math.min(ceiling, this.#limit)) return false;
    w.count += 1;
    return true;
  }

  /** Hits `key` has left in its current window (the full limit when it has none), counting none. */
  remaining(key: string): number {
    const w = this.#windows.get(key);
    if (w === undefined || this.#now() - w.start >= this.#windowMs) return this.#limit;
    return Math.max(0, this.#limit - w.count);
  }

  #evict(now: number): void {
    for (const [k, w] of this.#windows) if (now - w.start >= this.#windowMs) this.#windows.delete(k);
  }
}
