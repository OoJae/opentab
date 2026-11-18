/**
 * Per-key serialization: at most one task runs per key (for example one payment in flight per
 * payer), later tasks for the same key wait their turn, and a bounded queue rejects the excess.
 */
import { FacilitatorError } from './errors.js';

interface Lane {
  tail: Promise<void>;
  depth: number;
}

export class KeyedQueue {
  readonly #lanes = new Map<string, Lane>();
  readonly #maxDepth: number;

  /** @param maxDepth most tasks (running plus waiting) per key; more answer 429 `payer_queue_full`. */
  constructor(maxDepth = 8) {
    this.#maxDepth = maxDepth;
  }

  /** Runs `task` after every earlier task for `key` has settled. */
  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const lane = this.#lanes.get(key) ?? { tail: Promise.resolve(), depth: 0 };
    if (lane.depth >= this.#maxDepth) {
      throw new FacilitatorError('payer_queue_full', 429, `too many requests in flight for ${key}`);
    }
    lane.depth += 1;
    this.#lanes.set(key, lane);
    const previous = lane.tail;
    let release!: () => void;
    lane.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      return await task();
    } finally {
      lane.depth -= 1;
      if (lane.depth === 0) this.#lanes.delete(key);
      release();
    }
  }

  /** Number of keys with a running or waiting task. */
  get activeKeys(): number {
    return this.#lanes.size;
  }
}
