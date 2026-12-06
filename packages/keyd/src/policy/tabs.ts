/**
 * The tab directory port: the on-chain facts keyd needs about a tab to apply its voucher policy
 * (lane count, cycle clock) and to verify a seller's corrective receipt (pinned seller keys).
 * The real adapter reads tab_bureau `tabOf`/`sellerOf` (chain/bureauTabDirectory.ts).
 */
import { MAX_LANES } from '@opentab/codec';
import { KeydError } from '../errors.js';

export interface TabTerms {
  tabId: bigint;
  /** The tab's `max_lanes` (1..=16). */
  maxLanes: number;
  /** Block time of openTab, ms. */
  openedAt: bigint;
  /** Cycle length, ms (> 0). */
  cycleMs: bigint;
  /**
   * Seller session public keys (32 bytes each) whose receipts keyd accepts for this tab: the
   * tab's seller key snapshot, plus the seller's current pinned key while the seller record still
   * belongs to the tab's seller owner.
   */
  sellerKeys: readonly Uint8Array[];
  /**
   * `settled_total + limit` from tabOf: the most the tab's lanes may total on-chain. When the
   * directory reads the chain it sets this, and keyd clamps every caller's VoucherPolicy to it
   * (the caller can tighten the bound, never widen it). Absent from in-process test directories,
   * where the caller's values apply.
   */
  onChainLimit?: bigint;
  /**
   * The tab is Closed on chain (tabOf status): it takes no settle and no report any more, so keyd
   * may drop its lane state (`PolicyEngine.pruneClosed`). Absent when the directory does not know.
   */
  closed?: boolean;
  /**
   * The tab's line (tabOf `line_id`) and `settled_total`, when the directory reads the chain. keyd's
   * policy does not use them; spend alerts (alerts.ts) link the line and measure what is not settled.
   */
  lineId?: bigint;
  settledTotal?: bigint;
}

export interface TabLookupOptions {
  /** Bypass any cache (used when a receipt fails against cached seller keys). */
  fresh?: boolean;
}

export interface TabDirectory {
  /** The tab's terms, or null when the tab does not exist. */
  tabTerms(tabId: bigint, opts?: TabLookupOptions): Promise<TabTerms | null>;
}

/** Fails closed on terms that cannot come from a well-formed tab. */
export function assertTabTerms(terms: TabTerms, tabId: bigint): void {
  const ok =
    terms.tabId === tabId &&
    Number.isInteger(terms.maxLanes) &&
    terms.maxLanes >= 1 &&
    terms.maxLanes <= MAX_LANES &&
    terms.cycleMs > 0n &&
    terms.openedAt >= 0n &&
    terms.sellerKeys.length > 0 &&
    terms.sellerKeys.every((k) => k instanceof Uint8Array && k.length === 32) &&
    (terms.onChainLimit === undefined || (typeof terms.onChainLimit === 'bigint' && terms.onChainLimit >= 0n)) &&
    (terms.closed === undefined || typeof terms.closed === 'boolean') &&
    (terms.lineId === undefined || (typeof terms.lineId === 'bigint' && terms.lineId >= 0n)) &&
    (terms.settledTotal === undefined || (typeof terms.settledTotal === 'bigint' && terms.settledTotal >= 0n));
  if (!ok) throw new KeydError('tab_unknown', `tab ${tabId}: the tab directory returned malformed terms`);
}

/** An in-memory directory: tests, CI, and callers that already hold the tab's view. */
export class StaticTabDirectory implements TabDirectory {
  readonly #tabs = new Map<bigint, TabTerms>();

  set(terms: TabTerms): void {
    assertTabTerms(terms, terms.tabId);
    this.#tabs.set(terms.tabId, { ...terms, sellerKeys: terms.sellerKeys.map((k) => Uint8Array.from(k)) });
  }

  delete(tabId: bigint): void {
    this.#tabs.delete(tabId);
  }

  async tabTerms(tabId: bigint): Promise<TabTerms | null> {
    return this.#tabs.get(tabId) ?? null;
  }
}
