/**
 * In-memory nonce store for one responder process. Several instances behind a load balancer need a
 * shared {@link ReplayStore} (for example Redis `SET key 1 NX PXAT expiresAt`).
 */
import type { ReplayStore, ReplayVerdict } from './ports.js';

export interface MemoryReplayStoreOptions {
  /** Most entries held at once. Default 100 000. */
  readonly maxEntries?: number;
  readonly now?: () => number;
}

/**
 * Bounded and fail closed: an entry is never evicted before it expires. When the store is full of
 * live entries, `checkAndSet` answers `full` and the hello is refused rather than forgetting a
 * nonce that could then be replayed.
 */
export class MemoryReplayStore implements ReplayStore {
  readonly #max: number;
  readonly #now: () => number;
  /** key -> expiry (ms). Insertion order is roughly expiry order, since hello windows are short. */
  readonly #entries = new Map<string, number>();

  constructor(options: MemoryReplayStoreOptions = {}) {
    const max = options.maxEntries ?? 100_000;
    if (!Number.isInteger(max) || max < 1) throw new RangeError('maxEntries must be a positive integer');
    this.#max = max;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#entries.size;
  }

  checkAndSet(key: string, expiresAtMs: number): ReplayVerdict {
    const now = this.#now();
    const seen = this.#entries.get(key);
    if (seen !== undefined && seen > now) return 'replay';
    if (seen !== undefined) this.#entries.delete(key);
    if (this.#entries.size >= this.#max) {
      this.#purge(now);
      if (this.#entries.size >= this.#max) return 'full';
    }
    this.#entries.set(key, expiresAtMs);
    return 'fresh';
  }

  /** Drops expired entries: first the expired prefix, then a full sweep if that freed nothing. */
  #purge(now: number): void {
    for (const [key, expiry] of this.#entries) {
      if (expiry > now) break;
      this.#entries.delete(key);
    }
    if (this.#entries.size < this.#max) return;
    for (const [key, expiry] of this.#entries) {
      if (expiry <= now) this.#entries.delete(key);
    }
  }
}
