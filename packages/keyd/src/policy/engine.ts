/**
 * The policy engine: applies the voucher rules to the planned state (synchronously, so requests
 * are decided one at a time in arrival order), durably commits the new lane high-water marks, and
 * only then runs `release` (which signs and audits).
 *
 * Commits are grouped: requests planned while a commit is being written wait for the next one, which
 * persists all of them at once (one marker and one state write). No signature is released before
 * the commit that covers its plan is durable. A failed commit puts the engine in a failed state: it
 * refuses everything until keyd restarts and reloads from disk (`onFailure` is told once, so the
 * daemon can exit and be restarted).
 */
import {
  type CloseVoucherV1,
  type ContractAddress,
  ed25519Verify,
  encodeReceiptV1,
  encodeVoucherV1,
  type ExternalKeyId,
  type ReceiptV1,
  type VoucherV1,
} from '@opentab/codec';
import { ensure, KeydError } from '../errors.js';
import { verifiesUnderKey } from '../keys/key.js';
import type { SignedVoucher, VoucherPolicy } from '../signer.js';
import { clampPolicy, planClose, planResync, planVoucher } from './rules.js';
import { laneWorstCase, type PolicyState, type ReceiptedHead, type TabState, tabKey } from './state.js';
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
  /** Called once when a commit fails and the engine stops signing. */
  onFailure?: ((reason: string) => void) | undefined;
}

/**
 * A voucher refused over a tab's on-chain bound is decided again on a fresh read only when the
 * first read answered within this long (a cache hit or a quick node read). A slower first read was
 * itself a node read, so its bound is current. One voucher thus waits for at most this plus one
 * lookup (about 45 s on a slow node), within the client's 60 s default (`DEFAULT_KEYD_TIMEOUT_MS`).
 */
export const FRESH_REREAD_WITHIN_MS = 10_000;

/** What {@link PolicyEngine.pruneClosed} did. */
export interface PruneResult {
  /** Tabs of this bureau whose terms were read. */
  checked: number;
  /** Tabs dropped from the state because they are Closed on chain. */
  pruned: number;
  /** Tabs whose terms could not be read (kept). */
  failed: number;
}

/**
 * The lane head after a resync: the receipt resynced from, except when keyd took an older receipt
 * only to date an earlier cycle tail (then the last receipt it knows exactly on the lane, which
 * did not move). A caller moves its lane only when this is the receipt it sent.
 */
export interface LaneSyncResult {
  tabId: bigint;
  lane: number;
  seq: bigint;
  chargedCumulative: bigint;
}

/**
 * What a signed voucher did to its tab, for spend alerts (alerts.ts): the tab's worst-case exposure
 * against its limit and the cycle's Σ max_price against the cycle budget, before and after it.
 */
export interface VoucherSpend {
  tabId: bigint;
  /** The tab's line, when the tab directory reads the chain; else null. */
  lineId: bigint | null;
  /** The cycle the tab's spend counts in (the voucher's, or a later one already signed in). */
  cycle: number;
  /** Σ over lanes of the worst-case exposure (as `over_tab_limit` counts it), microCCD. */
  exposureBefore: bigint;
  exposureAfter: bigint;
  /** The tabLimit applied: the caller's, clamped to the on-chain bound. */
  tabLimit: bigint;
  /** `settled_total` from the tab directory (a cached read), when it reads the chain; else null. */
  settledTotal: bigint | null;
  /** Σ max_price signed in `cycle`, microCCD. */
  cycleSpendBefore: bigint;
  cycleSpendAfter: bigint;
  /** The cycleBudget applied (clamped like the tabLimit), or null when the caller set none. */
  cycleBudget: bigint | null;
}

/** Σ over the tab's lanes of their worst-case exposure. */
export function tabExposure(tab: TabState | undefined): bigint {
  let sum = 0n;
  for (const lane of tab?.lanes.values() ?? []) sum += laneWorstCase(lane);
  return sum;
}

function voucherSpend(v: VoucherV1, prev: TabState | undefined, next: TabState, caller: VoucherPolicy, terms: TabTerms): VoucherSpend {
  const policy = clampPolicy(caller, terms.onChainLimit);
  const cycle = next.spend?.cycle ?? 0;
  const before = prev?.spend !== null && prev?.spend !== undefined && prev.spend.cycle === cycle ? prev.spend.amount : 0n;
  return {
    tabId: v.tabId,
    lineId: terms.lineId ?? null,
    cycle,
    exposureBefore: tabExposure(prev),
    exposureAfter: tabExposure(next),
    tabLimit: policy.tabLimit,
    settledTotal: terms.settledTotal ?? null,
    cycleSpendBefore: before,
    cycleSpendAfter: next.spend?.amount ?? 0n,
    cycleBudget: policy.cycleBudget ?? null,
  };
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
  readonly #notices: readonly string[];
  #failure: string | null = null;

  private constructor(opts: PolicyEngineOptions, state: PolicyState, restoreReason: string | null, notices: readonly string[]) {
    this.#opts = opts;
    this.#state = state;
    this.#pending = state;
    this.#restoreReason = restoreReason;
    this.#notices = notices;
  }

  /** Loads the state (detecting a restore) and returns a ready engine. */
  static async open(opts: PolicyEngineOptions): Promise<PolicyEngine> {
    const { state, restoreReason, notices } = await opts.store.load(opts.now());
    return new PolicyEngine(opts, state, restoreReason, notices ?? []);
  }

  /** Operator-facing notes from loading the state (for example a restore flag that did not apply). */
  get notices(): readonly string[] {
    return this.#notices;
  }

  /** Number of tabs in the durable state. */
  get tabCount(): number {
    return this.#state.tabs.size;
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
   * is decided again on a fresh read (settlements raise `settled_total`), unless the first read was
   * slow ({@link FRESH_REREAD_WITHIN_MS}).
   *
   * `observe` is told what the voucher did to its tab ({@link VoucherSpend}) once `release()` has
   * returned; it runs synchronously, and whatever it throws is ignored: it can never fail or hold up
   * a signature.
   */
  async voucher<T>(
    buyer: ExternalKeyId,
    v: VoucherV1,
    policy: VoucherPolicy,
    release: () => Promise<T>,
    observe?: (spend: VoucherSpend) => void,
  ): Promise<T> {
    const buyerKey = buyer.publicKey;
    const started = this.#opts.now();
    let terms = await this.#terms(v.tabId);
    const quick = this.#opts.now() - started <= FRESH_REREAD_WITHIN_MS;
    let prev: TabState | undefined;
    const plan = (t: TabTerms): TabState => {
      prev = this.#pending.tabs.get(tabKey(buyerKey, this.#opts.bureau, v.tabId));
      return planVoucher(prev, v, policy, {
        terms: t,
        now: this.#opts.now(),
        maxSkewMs: this.#opts.maxSkewMs,
        restoredAt: this.#pending.restoredAt,
        maxPricePerCall: this.#opts.maxPricePerCall,
      });
    };
    this.#healthy();
    let next: TabState;
    try {
      next = plan(terms);
    } catch (err) {
      const bound = terms.onChainLimit;
      const clamped = bound !== undefined && (policy.tabLimit > bound || (policy.cycleBudget ?? 0n) > bound);
      if (!(err instanceof KeydError) || !clamped || !quick || (err.code !== 'over_tab_limit' && err.code !== 'over_cycle_budget')) throw err;
      terms = await this.#terms(v.tabId, true);
      this.#healthy();
      next = plan(terms);
    }
    await this.#commit(tabKey(buyerKey, this.#opts.bureau, v.tabId), next);
    const signed = await release();
    if (observe !== undefined) {
      try {
        observe(voucherSpend(v, prev, next, policy, terms));
      } catch {
        // an observer's error changes nothing: the voucher is signed
      }
    }
    return signed;
  }

  /**
   * Applies the close rules, commits, then returns `release()`. A close refused over the tab's
   * on-chain bound read from a cache is decided again on a fresh read (a settlement or a limit
   * raise moves the bound up), unless the first read was slow ({@link FRESH_REREAD_WITHIN_MS}).
   */
  async close<T>(buyer: ExternalKeyId, c: CloseVoucherV1, release: () => Promise<T>): Promise<T> {
    const started = this.#opts.now();
    let terms = await this.#terms(c.tabId);
    const quick = this.#opts.now() - started <= FRESH_REREAD_WITHIN_MS;
    const key = tabKey(buyer.publicKey, this.#opts.bureau, c.tabId);
    const plan = (t: TabTerms): TabState =>
      planClose(this.#pending.tabs.get(key), c, { terms: t, now: this.#opts.now(), maxSkewMs: this.#opts.maxSkewMs });
    this.#healthy();
    let next: TabState;
    try {
      next = plan(terms);
    } catch (err) {
      if (!(err instanceof KeydError) || err.code !== 'over_tab_limit' || !quick) throw err;
      terms = await this.#terms(c.tabId, true);
      this.#healthy();
      next = plan(terms);
    }
    await this.#commit(key, next);
    return release();
  }

  /**
   * Verifies `signature` over the receipt against the tab's seller keys (re-reading them once on
   * failure) and, when `answered` is given, the buyer's signature over the voucher it answers (it
   * must verify under `buyer`, the key keyd signs with, in that key's scheme); applies the resync rules, commits, then
   * returns `release(result)`. A lane keyd lost track of in a restore resyncs only with `answered`.
   */
  async resync<T>(
    buyer: ExternalKeyId,
    r: ReceiptV1,
    signature: Uint8Array,
    release: (result: LaneSyncResult) => Promise<T>,
    answered?: SignedVoucher,
  ): Promise<T> {
    const preimage = encodeReceiptV1(r);
    let terms = await this.#terms(r.tabId);
    if (!verifiesAny(signature, preimage, terms)) {
      terms = await this.#terms(r.tabId, true);
      ensure(verifiesAny(signature, preimage, terms), 'receipt_bad_signature', "the receipt is not signed by the tab's seller key");
    }
    if (answered !== undefined) {
      ensure(
        verifiesUnderKey(buyer, answered.signature, encodeVoucherV1(answered.voucher)),
        'receipt_mismatch',
        `lane ${r.lane}: the voucher sent with receipt ${r.seq} is not signed by this buyer key`,
      );
    }
    this.#healthy();
    const key = tabKey(buyer.publicKey, this.#opts.bureau, r.tabId);
    const planned = planResync(this.#pending.tabs.get(key), r, { terms, restoredAt: this.#pending.restoredAt }, answered?.voucher);
    await this.#commit(key, planned.tab);
    return release(syncResult(r, planned.head));
  }

  /**
   * Drops the state of tabs that are Closed on chain: a Closed tab takes no settle and no report,
   * so nothing keyd knows about it can matter again (a voucher on it would prove no debt, and the
   * seller serves none). Each tab of this bureau in the state is read once (a cached read is
   * enough: Closed is final). A tab whose state changed while it was read, or that cannot be read,
   * is kept. Commits once when anything was dropped; drops nothing once `stopped()` says so.
   */
  async pruneClosed(stopped: () => boolean = () => false): Promise<PruneResult> {
    const prefix = `@${this.#opts.bureau.index}.${this.#opts.bureau.subindex}#`;
    const seen = new Map<string, TabState>();
    for (const [key, tab] of this.#pending.tabs) if (key.includes(prefix)) seen.set(key, tab);
    const ids = new Map<bigint, string[]>();
    for (const key of seen.keys()) {
      const id = BigInt(key.slice(key.indexOf(prefix) + prefix.length));
      ids.set(id, [...(ids.get(id) ?? []), key]);
    }
    const closed: string[] = [];
    let failed = 0;
    for (const [id, keys] of ids) {
      this.#healthy();
      if (stopped()) return { checked: ids.size, pruned: 0, failed };
      let terms: TabTerms | null;
      try {
        terms = await this.#opts.tabs.tabTerms(id);
      } catch {
        failed++;
        continue;
      }
      if (terms?.closed === true) closed.push(...keys);
    }
    this.#healthy();
    if (stopped()) return { checked: ids.size, pruned: 0, failed };
    const drop = closed.filter((key) => this.#pending.tabs.get(key) === seen.get(key));
    if (drop.length > 0) {
      const tabs = new Map(this.#pending.tabs);
      for (const key of drop) tabs.delete(key);
      this.#pending = { ...this.#pending, tabs };
      await this.#durableUpTo(++this.#planned);
    }
    return { checked: ids.size, pruned: drop.length, failed };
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
    await this.#durableUpTo(++this.#planned);
  }

  /** Waits until a durable commit covers plan number `mine`. */
  async #durableUpTo(mine: number): Promise<void> {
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
      try {
        this.#opts.onFailure?.(this.#failure);
      } catch {
        // a listener's error must not hide the failure from the requests waiting on this commit
      }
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
