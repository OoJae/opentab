/**
 * Cached badge results. The decision source is the local recomputation (chain read, SSRF-safe card
 * fetch, hash and badge checks in @opentab/registry); the hosted check-badge is refreshed in the
 * background, at most once per `hostedTtlMs` per agent, and not at all while the hosted service
 * has asked us to wait (Retry-After). Without a local recomputer the indexer's cached badge is used.
 *
 * Each result is kept with the agentWallet, and the on-chain record, it was computed for: a badge
 * describes the registry record (the card must name the registry's agentWallet and owner), so the
 * payment check uses {@link BadgeCache.lookup} to tell a result computed for a previous wallet or
 * owner from a current one and recompute it.
 */
import type { BadgeResult } from '@opentab/indexer-client';
import type { MeterData } from './data/port.js';

/** What CIS-8004 `agentOf` says of an agent, as one read: the payment check decides on it. */
export interface ChainAgentView {
  readonly owner: string;
  readonly agentWallet: string | null;
  readonly status: 'Active' | 'Revoked';
}

/**
 * One badge check: null when the agent does not exist; `{ badge: null }` when it exists but no
 * result is known. `agentWallet` is the registry agentWallet the result was computed for, when the
 * source knows it; `view` is the on-chain record it was computed from, when it read the chain.
 */
export type BadgeCheck = (token: bigint) => Promise<{ readonly badge: BadgeResult | null; readonly agentWallet?: string | null; readonly view?: ChainAgentView } | null>;

export interface BadgeCacheOptions {
  readonly data: MeterData;
  /** Local recomputation; default: the indexer's cached badge from `data.agent`. */
  readonly local?: BadgeCheck;
  /** Hosted check-badge; default: none. */
  readonly hosted?: BadgeCheck;
  /** How long a local result is served, ms. Default 5 minutes. */
  readonly ttlMs?: number;
  /** How long a hosted result is kept before a background refresh, ms. Default 15 minutes. */
  readonly hostedTtlMs?: number;
  /** Wait after a hosted failure that carried no Retry-After, ms. Default 60 s. */
  readonly hostedBackoffMs?: number;
  /** Entries kept. Default 10 000. */
  readonly maxEntries?: number;
  readonly now?: () => number;
  /** Reports background refresh failures (no secrets in them). */
  readonly onHostedError?: (token: bigint, error: unknown) => void;
}

export interface CachedBadge {
  readonly token: string;
  /** The decision: local recomputation (or the indexer's cached result). Null when unknown. */
  readonly badge: BadgeResult | null;
  /** The last hosted check-badge result, if any. */
  readonly hosted: BadgeResult | null;
}

/** A cached result with what a payment decision needs to know about it. */
export interface BadgeLookup {
  readonly result: CachedBadge;
  /** The agentWallet the decision was computed for; undefined when its source did not say. */
  readonly wallet: string | null | undefined;
  /** True when the cache answered without recomputing. */
  readonly fromCache: boolean;
  /** The on-chain record a result computed for this lookup was read from (undefined from the cache, or when its source did not read the chain). */
  readonly view: ChainAgentView | undefined;
  /**
   * The on-chain record the result, cached or not, was computed from (its owner, wallet and status);
   * undefined when its source did not read the chain.
   */
  readonly computedFor: ChainAgentView | undefined;
}

interface Entry {
  local: BadgeResult | null;
  localAt: number;
  wallet: string | null | undefined;
  view: ChainAgentView | undefined;
  hosted: BadgeResult | null;
  hostedAt: number;
}

/** Duck-typed `RateLimitedError` of @opentab/registry (its Retry-After in ms). */
function retryAfterMs(e: unknown): number | null {
  const v = typeof e === 'object' && e !== null ? (e as { retryAfterMs?: unknown }).retryAfterMs : undefined;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

export class BadgeCache {
  readonly #data: MeterData;
  readonly #local: BadgeCheck;
  readonly #hosted: BadgeCheck | undefined;
  readonly #ttl: number;
  readonly #hostedTtl: number;
  readonly #backoff: number;
  readonly #max: number;
  readonly #now: () => number;
  readonly #onHostedError: (token: bigint, error: unknown) => void;
  readonly #entries = new Map<string, Entry>();
  readonly #pending = new Map<string, ReturnType<BadgeCheck>>();
  readonly #refreshing = new Map<string, Promise<void>>();
  #hostedBlockedUntil = 0;

  constructor(opts: BadgeCacheOptions) {
    this.#data = opts.data;
    this.#local = opts.local ?? ((token) => this.#fromIndexer(token));
    this.#hosted = opts.hosted;
    this.#ttl = opts.ttlMs ?? 300_000;
    this.#hostedTtl = opts.hostedTtlMs ?? 900_000;
    this.#backoff = opts.hostedBackoffMs ?? 60_000;
    this.#max = opts.maxEntries ?? 10_000;
    this.#now = opts.now ?? Date.now;
    this.#onHostedError = opts.onHostedError ?? (() => undefined);
  }

  /** The badge of `token`, or null when the agent does not exist. Throws `DataError` when no source answers. */
  async get(token: bigint): Promise<CachedBadge | null> {
    return (await this.lookup(token))?.result ?? null;
  }

  /**
   * {@link get} with the agentWallet the result was computed for and whether the cache answered.
   * `refresh` recomputes now, whatever the cache holds (the payment check does when the agent's
   * wallet is no longer the one the cached result was computed for).
   */
  async lookup(token: bigint, opts: { readonly refresh?: boolean } = {}): Promise<BadgeLookup | null> {
    const key = token.toString();
    const now = this.#now();
    let entry = this.#entries.get(key);
    let fromCache = true;
    if (opts.refresh === true || entry === undefined || now - entry.localAt >= this.#ttl) {
      // A refresh does not join a computation already in flight: that one may predate the change.
      const local = opts.refresh === true ? await this.#local(token) : await this.#singleFlight(key, token);
      if (local === null) {
        this.#entries.delete(key);
        return null;
      }
      entry = this.#store(key, { local: local.badge, localAt: now, wallet: local.agentWallet, view: local.view, hosted: entry?.hosted ?? null, hostedAt: entry?.hostedAt ?? 0 });
      fromCache = false;
    }
    this.#maybeRefreshHosted(key, token, entry);
    return { result: { token: key, badge: entry.local, hosted: entry.hosted }, wallet: entry.wallet, fromCache, view: fromCache ? undefined : entry.view, computedFor: entry.view };
  }

  /** Resolves when every background hosted refresh started so far has finished (tests, shutdown). */
  async idle(): Promise<void> {
    await Promise.all([...this.#refreshing.values()]);
  }

  async #fromIndexer(token: bigint): ReturnType<BadgeCheck> {
    const rec = await this.#data.agent(token);
    if (rec === null) return null;
    return { badge: rec.source === 'indexer' ? rec.agent.badge : null, agentWallet: rec.agent.agentWallet };
  }

  #singleFlight(key: string, token: bigint): ReturnType<BadgeCheck> {
    const inflight = this.#pending.get(key);
    if (inflight !== undefined) return inflight;
    const p = this.#local(token).finally(() => this.#pending.delete(key));
    this.#pending.set(key, p);
    return p;
  }

  #store(key: string, entry: Entry): Entry {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    while (this.#entries.size > this.#max) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    return entry;
  }

  #maybeRefreshHosted(key: string, token: bigint, entry: Entry): void {
    const hosted = this.#hosted;
    const now = this.#now();
    if (hosted === undefined || this.#refreshing.has(key) || now < this.#hostedBlockedUntil) return;
    if (entry.hosted !== null && now - entry.hostedAt < this.#hostedTtl) return;
    const run = (async () => {
      try {
        const result = await hosted(token);
        const current = this.#entries.get(key);
        if (current !== undefined) {
          current.hosted = result?.badge ?? null;
          current.hostedAt = this.#now();
        }
      } catch (e) {
        this.#hostedBlockedUntil = this.#now() + (retryAfterMs(e) ?? this.#backoff);
        this.#onHostedError(token, e);
      }
    })().finally(() => this.#refreshing.delete(key));
    this.#refreshing.set(key, run);
  }
}
