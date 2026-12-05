/**
 * The per-client bucket of refused paid, status and close requests (`PAID_REFUSAL_*`).
 *
 * A voucher, a status request or a close is checked against the chain (the tab, its line,
 * check_spend) before its signature can be: the signing key is the line's. So a client that sends
 * forged ones with fresh tab ids makes the gate read the public node for each, and the node answers
 * bursts with 429, which fails honest calls closed.
 *
 * Each request takes a token before anything is read for it ({@link RefusalLimiter.admit}); a client
 * with no token left is answered `429 rate_limited` (with `Retry-After`). The token goes back
 * ({@link RefusalLimiter.refund}) as soon as the request is admitted to a call (its voucher or payment
 * checked out), or when its answer is not a refusal. So requests sent at once are counted at once
 * (no more of them reach the chain than the client has tokens), while a buyer whose calls are served
 * is never slowed, however many it makes (Scout's 16-lane bursts): its tokens are held only while its
 * calls are checked.
 *
 * A refusal is an answer with one of {@link REFUSED_STATUSES} and no receipt, to a request that was
 * not admitted: a 402, 403 or 401 of a voucher or status request, an unknown or malformed tab, a body
 * too large, and a `503` (the chain could not be read for it: while the node is failing, forged
 * requests would otherwise cost nothing and keep it failing). `409`s (a lane or voucher in flight,
 * which an honest buyer retries) are not counted.
 *
 * The bucket is per client address, and an address may be shared (a cloud provider's outbound
 * address serves many tenants). So a tab whose buyer's signature verified here recently
 * ({@link RecentTabs}: a paid call admitted, a status request or a close answered) is not limited by
 * it: requests naming that tab skip the bucket. They cost no chain read of their own that the gate
 * has not just made (the tab and its line are cached, read at most once per cache period whatever
 * is sent), so a client that drains its address's bucket with forged requests cannot stop that
 * buyer's calls, status reads and closes.
 */
import type { RateLimitOptions } from '@opentab/handshake';

/** Statuses of an answer that refused the request it answers, before the request was admitted to a call. */
export const REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403, 404, 413, 503]);

interface Bucket {
  tokens: number;
  updatedMs: number;
}

export class RefusalLimiter {
  readonly #capacity: number;
  readonly #refillPerMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(options: RateLimitOptions, now: () => number = () => performance.now()) {
    if (!(options.capacity >= 1) || !(options.refillPerSecond > 0)) {
      throw new RangeError('a refusal limit needs capacity >= 1 and refillPerSecond > 0');
    }
    const maxKeys = options.maxKeys ?? 10_000;
    if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new RangeError('maxKeys must be a positive integer');
    this.#capacity = options.capacity;
    this.#refillPerMs = options.refillPerSecond / 1000;
    this.#maxKeys = maxKeys;
    this.#now = now;
  }

  /** The bucket of `key`, refilled to now (absent: full). */
  #bucket(key: string): Bucket | undefined {
    const bucket = this.#buckets.get(key);
    if (bucket === undefined) return undefined;
    const now = this.#now();
    bucket.tokens = Math.min(this.#capacity, bucket.tokens + Math.max(0, now - bucket.updatedMs) * this.#refillPerMs);
    bucket.updatedMs = now;
    return bucket;
  }

  /** The bucket of `key`, created full when absent, as the most recently used one. */
  #touch(key: string): Bucket {
    const bucket = this.#bucket(key) ?? { tokens: this.#capacity, updatedMs: this.#now() };
    // Most recently used last: the least recently used client is dropped beyond maxKeys.
    this.#buckets.delete(key);
    this.#buckets.set(key, bucket);
    if (this.#buckets.size > this.#maxKeys) {
      const oldest = this.#buckets.keys().next().value;
      if (oldest !== undefined) this.#buckets.delete(oldest);
    }
    return bucket;
  }

  #wait(bucket: Bucket): number {
    return Math.max(1, Math.ceil((1 - bucket.tokens) / this.#refillPerMs / 1000));
  }

  /** Seconds `key` must wait before it is served again, or null when it may be served now. */
  retryAfter(key: string): number | null {
    const bucket = this.#bucket(key);
    if (bucket === undefined || bucket.tokens >= 1) return null;
    return this.#wait(bucket);
  }

  /**
   * Takes a token for a request of `key`, before anything is read for it: null when it is taken,
   * or the seconds to wait when `key` has none left (the request is not served).
   */
  admit(key: string): number | null {
    const bucket = this.#touch(key);
    if (bucket.tokens < 1) return this.#wait(bucket);
    bucket.tokens -= 1;
    return null;
  }

  /** Gives back the token {@link admit} took: the request was admitted to a call, or not refused. */
  refund(key: string): void {
    const bucket = this.#bucket(key);
    if (bucket !== undefined) bucket.tokens = Math.min(this.#capacity, bucket.tokens + 1);
  }

  /**
   * Records `count` refused requests of `key` beyond the tokens {@link admit} took (refused MCP tool
   * calls of one request). The bucket may go down to minus its capacity, so a flood is paid back.
   */
  charge(key: string, count = 1): void {
    if (count <= 0) return;
    const bucket = this.#touch(key);
    bucket.tokens = Math.max(-this.#capacity, bucket.tokens - count);
  }
}

/**
 * Tabs whose buyer's signature verified at this gate within the last `ttlMs` (an admitted paid
 * call, an answered status request or close), at most `maxKeys` of them (the least recently noted
 * are dropped first). Their requests skip the per-client refusal bucket.
 */
export class RecentTabs {
  readonly #ttlMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #seen = new Map<bigint, number>();

  constructor(ttlMs: number, maxKeys = 10_000, now: () => number = () => performance.now()) {
    if (!(ttlMs > 0) || !Number.isInteger(maxKeys) || maxKeys < 1) throw new RangeError('RecentTabs needs ttlMs > 0 and a positive maxKeys');
    this.#ttlMs = ttlMs;
    this.#maxKeys = maxKeys;
    this.#now = now;
  }

  /** Whether `tabId`'s buyer signature verified here within the last `ttlMs`. */
  has(tabId: bigint): boolean {
    const at = this.#seen.get(tabId);
    if (at === undefined) return false;
    if (this.#now() - at < this.#ttlMs) return true;
    this.#seen.delete(tabId);
    return false;
  }

  /** Records that `tabId`'s buyer signature verified now. */
  note(tabId: bigint): void {
    this.#seen.delete(tabId);
    this.#seen.set(tabId, this.#now());
    if (this.#seen.size > this.#maxKeys) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
  }
}
