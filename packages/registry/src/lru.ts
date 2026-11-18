/** A small LRU cache with a per-entry time-to-live. */
export interface LruOptions {
  /** Maximum number of entries. */
  readonly max: number;
  /** Default time-to-live in ms. */
  readonly ttlMs: number;
  readonly now?: () => number;
}

export class LruCache<V> {
  readonly #max: number;
  readonly #ttl: number;
  readonly #now: () => number;
  readonly #map = new Map<string, { value: V; expires: number }>();

  constructor(opts: LruOptions) {
    if (!Number.isInteger(opts.max) || opts.max < 1) throw new RangeError('LRU max must be a positive integer');
    this.#max = opts.max;
    this.#ttl = opts.ttlMs;
    this.#now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.#map.size;
  }

  /** The value, refreshed as most recently used; `undefined` when absent or expired. */
  get(key: string): V | undefined {
    const hit = this.#map.get(key);
    if (hit === undefined) return undefined;
    this.#map.delete(key);
    if (hit.expires <= this.#now()) return undefined;
    this.#map.set(key, hit);
    return hit.value;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  set(key: string, value: V, ttlMs: number = this.#ttl): void {
    this.#map.delete(key);
    this.#map.set(key, { value, expires: this.#now() + ttlMs });
    while (this.#map.size > this.#max) {
      const oldest = this.#map.keys().next().value;
      if (oldest === undefined) break;
      this.#map.delete(oldest);
    }
  }

  delete(key: string): boolean {
    return this.#map.delete(key);
  }

  clear(): void {
    this.#map.clear();
  }
}
