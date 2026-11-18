/** A bounded map whose entries expire after a time-to-live; the oldest entry is evicted first. */
export class TtlCache<K, V> {
  readonly #map = new Map<K, { value: V; expires: number }>();
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #now: () => number;

  constructor(ttlMs: number, max: number, now: () => number) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be positive');
    if (!Number.isInteger(max) || max < 1) throw new RangeError('max must be a positive integer');
    this.#ttlMs = ttlMs;
    this.#max = max;
    this.#now = now;
  }

  get size(): number {
    return this.#map.size;
  }

  /** The live value for `key`, or undefined when it is absent or expired. */
  get(key: K): V | undefined {
    const hit = this.#map.get(key);
    if (hit === undefined) return undefined;
    if (hit.expires <= this.#now()) {
      this.#map.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: K, value: V): void {
    this.#map.delete(key);
    this.#map.set(key, { value, expires: this.#now() + this.#ttlMs });
    while (this.#map.size > this.#max) {
      const oldest = this.#map.keys().next();
      if (oldest.done === true) break;
      this.#map.delete(oldest.value);
    }
  }

  delete(key: K): void {
    this.#map.delete(key);
  }

  clear(): void {
    this.#map.clear();
  }

  /** Live entries (expired ones are skipped). */
  *entries(): IterableIterator<[K, V]> {
    const now = this.#now();
    for (const [k, { value, expires }] of this.#map) if (expires > now) yield [k, value];
  }
}
