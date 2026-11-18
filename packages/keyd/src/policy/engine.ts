/**
 * The policy engine: applies the voucher rules to the planned state (synchronously, so requests
 * are decided one at a time in arrival order), durably commits the new lane high-water marks, and
 * only then runs `release` (which signs and audits).
 *
 * Commits are grouped: requests planned while a commit is being written wait for the next one, which
 * persists all of them at once (one marker and one state write). No signature is released before
 * the commit that covers its plan is durable. A failed commit puts the engine in a failed state: it
 * refuses everything until keyd restarts and reloads from disk.
 */
import {
  type CloseVoucherV1,
  type ContractAddress,
  ed25519Verify,
  encodeReceiptV1,
  type ReceiptV1,
  type VoucherV1,
} from '@opentab/codec';
import { ensure, KeydError } from '../errors.js';
import type { VoucherPolicy } from '../signer.js';
import { planClose, planResync, planVoucher } from './rules.js';
import { type PolicyState, type ReceiptedHead, type TabState, tabKey } from './state.js';
import type { StateStore } from './store.js';
import { assertTabTerms, type TabDirectory, type TabTerms } from './tabs.js';

export interface PolicyEngineOptions {
  store: StateStore;
  tabs: TabDirectory;
  /** The one bureau this keyd serves. */
  bureau: ContractAddress;
  now: () => number;
  maxSkewMs: number;
  maxPricePerCall?: bigint | undefined;
  /**
   * The directory reads the chain: every tab's terms must carry its on-chain bound
   * (`settled_total + limit`), and a voucher is refused (fail closed) when they do not.
   */
  requireOnChainLimit?: boolean | undefined;
}

/** The lane head after a resync. */
export interface LaneSyncResult {
  tabId: bigint;
  lane: number;
  seq: bigint;
  chargedCumulative: bigint;
}

export class PolicyEngine {
  readonly #opts: PolicyEngineOptions;
  /** The durable state (what the store last committed). */
  #state: PolicyState;
  /** The planned state: the durable state plus every plan accepted since. */
  #pending: PolicyState;
  /** Plans accepted so far, and how many of them the durable state covers. */
  #planned = 0;
  #durable = 0;
  /** The commit being written, if any. */
  #flushing: Promise<void> | null = null;
  readonly #restoreReason: string | null;
  #failure: string | null = null;

  private constructor(opts: PolicyEngineOptions, state: PolicyState, restoreReason: string | null) {
    this.#opts = opts;
    this.#state = state;
    this.#pending = state;
    this.#restoreReason = restoreReason;
  }

  /** Loads the state (detecting a restore) and returns a ready engine. */
  static async open(opts: PolicyEngineOptions): Promise<PolicyEngine> {
    const { state, restoreReason } = await opts.store.load(opts.now());
    return new PolicyEngine(opts, state, restoreReason);
  }

  /** When a restore was detected (ms), or null. */
  get restoredAt(): number | null {
    return this.#state.restoredAt;
  }

  /** Why the state loaded at startup counts as restored, or null. */
  get restoreReason(): string | null {
    return this.#restoreReason;
  }

  /** Why the engine stopped signing, or null while healthy. */
  get failure(): string | null {
    return this.#failure;
  }

  /** Number of recorded lanes still waiting for a resync. */
  unsyncedLanes(): number {
    let n = 0;
    for (const tab of this.#state.tabs.values()) for (const lane of tab.lanes.values()) if (!lane.synced) n++;
    return n;
  }

  /**
   * Applies the voucher rules, commits, then returns `release()`. The caller's policy is clamped to
   * the tab's on-chain bound when the directory knows it; a refusal over a bound read from a cache
   * is decided again on a fresh read (settlements raise `settled_total`).
   */
  async voucher<T>(buyerKey: Uint8Array, v: VoucherV1, policy: VoucherPolicy, release: () => Promise<T>): Promise<T> {
    let terms = await this.#terms(v.tabId);
    const plan = (t: TabTerms): TabState =>
      planVoucher(this.#pending.tabs.get(tabKey(buyerKey, this.#opts.bureau, v.tabId)), v, policy, {
        terms: t,
        now: this.#opts.now(),
        maxSkewMs: this.#opts.maxSkewMs,
        restoredAt: this.#pending.restoredAt,
        maxPricePerCall: this.#opts.maxPricePerCall,
      });
    this.#healthy();
    let next: TabState;
    try {
      next = plan(terms);
    } catch (err) {
      const bound = terms.onChainLimit;
      const clamped = bound !== undefined && (policy.tabLimit > bound || (policy.cycleBudget ?? 0n) > bound);
      if (!(err instanceof KeydError) || !clamped || (err.code !== 'over_tab_limit' && err.code !== 'over_cycle_budget')) throw err;
      terms = await this.#terms(v.tabId, true);
      this.#healthy();
      next = plan(terms);
    }
    await this.#commit(tabKey(buyerKey, this.#opts.bureau, v.tabId), next);
    return release();
  }

  /** Applies the close rules, commits, then returns `release()`. */
  async close<T>(buyerKey: Uint8Array, c: CloseVoucherV1, release: () => Promise<T>): Promise<T> {
    const terms = await this.#terms(c.tabId);
    this.#healthy();
    const key = tabKey(buyerKey, this.#opts.bureau, c.tabId);
    const next = planClose(this.#pending.tabs.get(key), c, { terms, now: this.#opts.now(), maxSkewMs: this.#opts.maxSkewMs });
    await this.#commit(key, next);
    return release();
  }

  /**
   * Verifies `signature` over the receipt against the tab's seller keys (re-reading them once on
   * failure), applies the resync rules, commits, then returns `release(result)`.
   */
  async resync<T>(
    buyerKey: Uint8Array,
    r: ReceiptV1,
    signature: Uint8Array,
    release: (result: LaneSyncResult) => Promise<T>,
  ): Promise<T> {
    const preimage = encodeReceiptV1(r);
    let terms = await this.#terms(r.tabId);
    if (!verifiesAny(signature, preimage, terms)) {
      terms = await this.#terms(r.tabId, true);
      ensure(verifiesAny(signature, preimage, terms), 'receipt_bad_signature', "the receipt is not signed by the tab's seller key");
    }
    this.#healthy();
    const key = tabKey(buyerKey, this.#opts.bureau, r.tabId);
    const planned = planResync(this.#pending.tabs.get(key), r, { terms, restoredAt: this.#pending.restoredAt });
    await this.#commit(key, planned.tab);
    return release(syncResult(r, planned.head));
  }

  async #terms(tabId: bigint, fresh = false): Promise<TabTerms> {
    let terms: TabTerms | null;
    try {
      terms = await this.#opts.tabs.tabTerms(tabId, fresh ? { fresh: true } : {});
    } catch (err) {
      if (err instanceof KeydError) throw err;
      throw new KeydError('unavailable', `could not read tab ${tabId}: ${(err as Error).message}`);
    }
    if (terms === null) throw new KeydError('tab_unknown', `tab ${tabId} does not exist`);
    assertTabTerms(terms, tabId);
    if (this.#opts.requireOnChainLimit === true && terms.onChainLimit === undefined) {
      throw new KeydError('unavailable', `tab ${tabId}: the tab directory gave no on-chain limit`);
    }
    return terms;
  }

  #healthy(): void {
    if (this.#failure !== null) throw new KeydError('persist_failed', `keyd stopped signing: ${this.#failure}; restart it`);
  }

  /** Adds a plan to the planned state and waits until a durable commit covers it. */
  async #commit(key: string, tab: TabState): Promise<void> {
    const tabs = new Map(this.#pending.tabs);
    tabs.set(key, tab);
    this.#pending = { ...this.#pending, tabs };
    const mine = ++this.#planned;
    while (this.#durable < mine) {
      this.#flushing ??= this.#flush();
      await this.#flushing;
      if (this.#failure !== null) throw new KeydError('persist_failed', this.#failure);
    }
  }

  /** Writes the planned state as one commit (the counter moves by one per commit, as restore detection expects). */
  async #flush(): Promise<void> {
    const covered = this.#planned;
    const next: PolicyState = { ...this.#pending, counter: this.#state.counter + 1 };
    try {
      await this.#opts.store.commit(next);
      this.#state = next;
      this.#pending = { ...this.#pending, counter: next.counter };
      this.#durable = covered;
    } catch (err) {
      this.#failure = `persisting the policy state failed (${(err as Error).message})`;
    } finally {
      this.#flushing = null;
    }
  }
}

function verifiesAny(signature: Uint8Array, preimage: Uint8Array, terms: TabTerms): boolean {
  return terms.sellerKeys.some((k) => ed25519Verify(signature, preimage, k));
}

function syncResult(r: ReceiptV1, head: ReceiptedHead): LaneSyncResult {
  return { tabId: r.tabId, lane: r.lane, seq: head.seq, chargedCumulative: head.cumulative };
}
