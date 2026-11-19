/**
 * Spend and abuse limits for the Bureau's open endpoints: a token bucket (model drafts, review
 * intake) and a small TTL cache (one draft per distinct set of facts).
 */

/** A token bucket of `capacity` tokens refilled evenly over an hour. */
export class HourlyBucket {
  readonly #capacity: number;
  readonly #now: () => number;
  #tokens: number;
  #at: number;

  constructor(perHour: number, now: () => number = Date.now) {
    if (!Number.isInteger(perHour) || perHour < 0) throw new RangeError('perHour must be a non-negative integer');
    this.#capacity = perHour;
    this.#now = now;
    this.#tokens = perHour;
    this.#at = now();
  }

  /** Takes one token; false when none is left. */
  take(): boolean {
    const now = this.#now();
    this.#tokens = Math.min(this.#capacity, this.#tokens + ((now - this.#at) * this.#capacity) / 3_600_000);
    this.#at = now;
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
}

/** A size-capped cache whose entries expire after `ttlMs`. */
export class TtlCache<V> {
  readonly #entries = new Map<string, { readonly value: V; readonly expires: number }>();
  readonly #max: number;
  readonly #ttl: number;
  readonly #now: () => number;

  constructor(opts: { readonly maxEntries: number; readonly ttlMs: number; readonly now?: () => number }) {
    this.#max = opts.maxEntries;
    this.#ttl = opts.ttlMs;
    this.#now = opts.now ?? Date.now;
  }

  get(key: string): V | undefined {
    const e = this.#entries.get(key);
    if (e === undefined) return undefined;
    if (e.expires <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: V): void {
    this.#entries.delete(key);
    if (this.#entries.size >= this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(key, { value, expires: this.#now() + this.#ttl });
  }
}
