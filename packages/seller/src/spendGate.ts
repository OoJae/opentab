/**
 * The seller's view of the bureau: cached `tabOf`, `lineOf` and `check_spend` answers, each kept at
 * most `ttlMs` (30 s by default, spec §4) and dropped early by finalized-block events.
 *
 * `check_spend` checks OverLimit last, so its other reasons do not depend on `amount_after`. The
 * gate caches that amount-independent answer per tab and decides OverLimit itself from the cached
 * tab (`amount_after - settled_total > limit`, the contract's rule). A cached `settled_total` can
 * only be lower than the chain's, so a stale tab makes the gate stricter, never looser.
 *
 * Invalidation (see {@link SpendGate.apply}):
 * - tab_bureau `TabSettled`, `TabClosed`: that tab;
 * - `LineClosed`: that line and its tabs;
 * - `DefaultReported`, `DefaultCured`, `FlagCleared`, `ParamsChanged`, `SellerRegistered`: everything
 *   (a default flags its owner on every tab, which the event does not name);
 * - CIS-8 `ExternalKeyRevoked` (232) and `ExternalKeyRegistered` (231): tabs whose line pins that key;
 * - CIS-8004 `Revoked` (244), CIS-2 `Transfer` (255) and `Burn` (253): tabs whose buyer or seller is
 *   that token; `ExternalRegistriesUpdated`: everything;
 * - a resync signal (stream restart, undecodable event, registry upgrade): everything.
 *
 * `TabOpened` invalidates nothing cached about a tab that existed; it raises
 * {@link SpendGate.highestTabId}, which the engine uses to refuse tab ids far above any tab that
 * exists without reading the chain, and drops an answer cached for that tab id before it opened.
 */
import {
  bytesEqual,
  encodeExternalKeyId,
  type ExternalKeyId,
  type LineView,
  noGo,
  type SpendDecision,
  type TabView,
} from '@opentab/codec';
import type { BureauPort, ChainEvent, ChainEventSource } from './ports.js';
import { TtlCache } from './util/ttlCache.js';

export interface SpendGateOptions {
  /** Longest time an answer is reused. Default 30 000 ms. */
  ttlMs?: number;
  /** Most cached entries of each kind. Default 10 000. */
  maxEntries?: number;
  /** Clock for the cache, in ms. Default `Date.now`. */
  now?: () => number;
}

interface DecisionEntry {
  /** The amount-independent decision: Go, or NoGo for any reason but OverLimit. */
  readonly decision: SpendDecision;
  readonly lineId: bigint;
  readonly buyerToken: bigint;
  readonly sellerToken: bigint;
  readonly sessionKey: Uint8Array;
}

const GO: SpendDecision = Object.freeze({ go: true });

export interface SpendGateStats {
  chainReads: number;
  invalidations: number;
}

export class SpendGate {
  readonly #bureau: BureauPort;
  readonly #tabs: TtlCache<bigint, TabView | null>;
  readonly #lines: TtlCache<bigint, LineView | null>;
  readonly #decisions: TtlCache<bigint, DecisionEntry>;
  readonly #inflight = new Map<string, Promise<unknown>>();
  /** Bumped by every invalidation; a load that started before a bump is not cached. */
  #epoch = 0;
  #highestTabId: bigint | null = null;
  readonly stats: SpendGateStats = { chainReads: 0, invalidations: 0 };

  constructor(bureau: BureauPort, opts: SpendGateOptions = {}) {
    this.#bureau = bureau;
    const ttl = opts.ttlMs ?? 30_000;
    const max = opts.maxEntries ?? 10_000;
    const now = opts.now ?? Date.now;
    this.#tabs = new TtlCache(ttl, max, now);
    this.#lines = new TtlCache(ttl, max, now);
    this.#decisions = new TtlCache(ttl, max, now);
  }

  /** `tabOf(tabId)`, cached. */
  async tab(tabId: bigint): Promise<TabView | null> {
    const tab = await this.#cached(this.#tabs, tabId, `tab:${tabId}`, () => this.#bureau.tabOf(tabId));
    if (tab !== null) this.noteTabId(tabId);
    return tab;
  }

  /**
   * The highest tab id known to exist: from tabs read here, `TabOpened` events, and
   * {@link SpendGate.noteTabId}. Null until one is known. Tab ids are the bureau's counter, so a
   * tab id far above it names a tab that does not exist yet.
   */
  get highestTabId(): bigint | null {
    return this.#highestTabId;
  }

  /** Records that tab `tabId` exists (e.g. a tab in the seller's store at start). */
  noteTabId(tabId: bigint): void {
    if (this.#highestTabId === null || tabId > this.#highestTabId) this.#highestTabId = tabId;
  }

  /**
   * Whether tab `tabId` exists, read from the chain (a found tab is cached and noted as
   * {@link SpendGate.tab} does; a missing one is not cached, so the tab is found as soon as it
   * opens). For probing how far the bureau's tab counter has gone.
   */
  async exists(tabId: bigint): Promise<boolean> {
    const cached = this.#tabs.get(tabId);
    if (cached !== undefined && cached !== null) return true;
    this.stats.chainReads += 1;
    const tab = await this.#bureau.tabOf(tabId);
    if (tab === null) return false;
    this.noteTabId(tabId);
    return true;
  }

  /** `lineOf(lineId)`, cached. */
  line(lineId: bigint): Promise<LineView | null> {
    return this.#cached(this.#lines, lineId, `line:${lineId}`, () => this.#bureau.lineOf(lineId));
  }

  /**
   * `check_spend(tabId, amountAfter)`. The amount-independent answer comes from the cache when it
   * can; OverLimit is decided here from the cached tab.
   */
  async decision(tabId: bigint, amountAfter: bigint): Promise<SpendDecision> {
    const entry = this.#decisions.get(tabId) ?? (await this.#loadDecision(tabId, amountAfter));
    if (!entry.decision.go) return entry.decision;
    const tab = await this.tab(tabId);
    if (tab === null) return noGo('TabNotActive');
    const outstanding = amountAfter > tab.settledTotal ? amountAfter - tab.settledTotal : 0n;
    return outstanding > tab.limit ? noGo('OverLimit') : GO;
  }

  async #loadDecision(tabId: bigint, amountAfter: bigint): Promise<DecisionEntry> {
    const epoch = this.#epoch;
    // Reads are shared only within one epoch: a request made after an invalidation must never get
    // the answer of a read that started before it (it may predate a default or a revocation).
    const key = `spend:${tabId}@${epoch}`;
    const running = this.#inflight.get(key) as Promise<DecisionEntry> | undefined;
    if (running !== undefined) return running;
    const load = (async (): Promise<DecisionEntry> => {
      this.stats.chainReads++;
      const raw = await this.#bureau.checkSpend(tabId, amountAfter);
      const decision = raw.go || raw.reason === 'OverLimit' ? GO : raw;
      const tab = await this.tab(tabId);
      const line = tab === null ? null : await this.line(tab.lineId);
      const entry: DecisionEntry = {
        decision: tab === null ? noGo('TabNotActive') : decision,
        lineId: tab?.lineId ?? -1n,
        buyerToken: line?.buyerToken ?? -1n,
        sellerToken: tab?.sellerToken ?? -1n,
        sessionKey: line === null ? new Uint8Array() : encodeExternalKeyId(line.sessionKey),
      };
      if (epoch === this.#epoch) this.#decisions.set(tabId, entry);
      return entry;
    })();
    this.#inflight.set(key, load);
    try {
      return await load;
    } finally {
      this.#inflight.delete(key);
    }
  }

  async #cached<V>(cache: TtlCache<bigint, V>, id: bigint, name: string, read: () => Promise<V>): Promise<V> {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    const epoch = this.#epoch;
    const key = `${name}@${epoch}`;
    const running = this.#inflight.get(key) as Promise<V> | undefined;
    if (running !== undefined) return running;
    const load = (async () => {
      this.stats.chainReads++;
      const value = await read();
      if (epoch === this.#epoch) cache.set(id, value);
      return value;
    })();
    this.#inflight.set(key, load);
    try {
      return await load;
    } finally {
      this.#inflight.delete(key);
    }
  }

  /** Drops everything cached about one tab. */
  invalidateTab(tabId: bigint): void {
    this.#bump();
    this.#tabs.delete(tabId);
    this.#decisions.delete(tabId);
  }

  /** Drops everything cached. */
  invalidateAll(): void {
    this.#bump();
    this.#tabs.clear();
    this.#lines.clear();
    this.#decisions.clear();
  }

  #bump(): void {
    this.#epoch++;
    this.stats.invalidations++;
  }

  #invalidateWhere(match: (e: DecisionEntry, tabId: bigint) => boolean): void {
    const hits = [...this.#decisions.entries()].filter(([tabId, e]) => match(e, tabId));
    this.#bump();
    for (const [tabId, e] of hits) {
      this.#decisions.delete(tabId);
      this.#tabs.delete(tabId);
      this.#lines.delete(e.lineId);
    }
  }

  #invalidateLine(lineId: bigint): void {
    this.#invalidateWhere((e) => e.lineId === lineId);
    for (const [tabId, tab] of [...this.#tabs.entries()]) if (tab?.lineId === lineId) this.#tabs.delete(tabId);
    this.#lines.delete(lineId);
  }

  #invalidateKey(key: ExternalKeyId): void {
    const encoded = encodeExternalKeyId(key);
    this.#invalidateWhere((e) => bytesEqual(e.sessionKey, encoded));
    for (const [lineId, line] of [...this.#lines.entries()]) {
      if (line !== null && bytesEqual(encodeExternalKeyId(line.sessionKey), encoded)) this.#invalidateLine(lineId);
    }
  }

  #invalidateToken(tokenId: bigint): void {
    this.#invalidateWhere((e) => e.buyerToken === tokenId || e.sellerToken === tokenId);
    for (const [tabId, tab] of [...this.#tabs.entries()]) if (tab?.sellerToken === tokenId) this.invalidateTab(tabId);
    for (const [lineId, line] of [...this.#lines.entries()]) if (line?.buyerToken === tokenId) this.#invalidateLine(lineId);
  }

  /** Applies one finalized-block event to the cache. */
  apply(e: ChainEvent): void {
    switch (e.source) {
      case 'resync':
        this.invalidateAll();
        return;
      case 'bureau':
        switch (e.event.type) {
          case 'TabSettled':
          case 'TabClosed':
            this.invalidateTab(e.event.tabId);
            return;
          case 'LineClosed':
            this.#invalidateLine(e.event.lineId);
            return;
          case 'DefaultReported':
          case 'DefaultCured':
          case 'FlagCleared':
          case 'ParamsChanged':
          case 'SellerRegistered':
            this.invalidateAll();
            return;
          case 'TabOpened': {
            const tabId = e.event.tabId;
            this.noteTabId(tabId);
            // A read made before the tab opened (a probe of the next id) cached it as missing, and
            // its decision as TabNotActive: the tab exists now, so those answers go.
            if (this.#tabs.get(tabId) === null) this.#tabs.delete(tabId);
            if (this.#decisions.get(tabId)?.lineId === -1n) this.#decisions.delete(tabId);
            return;
          }
          case 'LineOpened':
          case 'CapStepped':
            return;
        }
        return;
      case 'cis8':
        if (e.event.type === 'ExternalKeyRevoked' || e.event.type === 'ExternalKeyRegistered') {
          this.#invalidateKey(e.event.externalKey);
        }
        return;
      case 'cis8004':
        switch (e.event.type) {
          case 'Revoked':
          case 'Transfer':
          case 'Burn':
            this.#invalidateToken(e.event.tokenId);
            return;
          case 'ExternalRegistriesUpdated':
            this.invalidateAll();
            return;
          default:
            return;
        }
    }
  }

  /** Feeds a finalized-block event source into the cache; returns the unsubscribe function. */
  attach(source: ChainEventSource): () => void {
    return source.subscribe((e) => this.apply(e));
  }
}
