/**
 * The deterministic gate between the model and the money. The model may ask for a payment method
 * per seller (`choose_payment`); {@link decidePayment} accepts or refuses it against the hard caps,
 * the seller allow-list, the seller's vetting and the offer, and the {@link SpendLedger} reserves
 * every paid call's worst case before it is made. Nothing here signs or pays.
 */
import { type SellerConfig, type SpendPolicy, tabPriceCap } from '../config.js';
import type { SellerOffer } from './offers.js';

export type PaymentMethod = 'tab' | 'exact';
export type RequestedMethod = PaymentMethod | 'refuse';

/** The result of vetting a seller against the chain and the standing API. */
export interface VetResult {
  readonly ok: boolean;
  /** Why the seller fails (empty when ok). */
  readonly reasons: readonly string[];
  /** The seller's registry agentWallet, when it could be read. */
  readonly wallet: string | null;
  readonly owner: string | null;
  /** Whether the seller is registered with the bureau (it can hold tabs). */
  readonly registered: boolean;
}

/** A tab Scout holds with a seller. */
export interface HeldTab {
  readonly tabId: bigint;
  readonly maxPricePerCall: bigint;
  /**
   * The tab's on-chain limit, microCCD: what it opened with, which can be less than Scout asked for
   * (the client opens at the room the line leaves for the seller).
   */
  readonly limit: bigint;
  /** Charged on the tab and not settled yet, microCCD. */
  readonly outstanding: bigint;
  /**
   * The tab is Defaulted on chain: a seller reported it unpaid. It takes no new calls; the
   * settlement check settles it, which cures it once the settled total covers what was reported.
   */
  readonly defaulted?: true;
}

/** What a held tab still takes before it settles: its limit less what is outstanding on it. */
export function tabCredit(held: HeldTab): bigint {
  return held.limit > held.outstanding ? held.limit - held.outstanding : 0n;
}

/** The rule that refuses new calls while the seller's tab is Defaulted. */
function tabDefaulted(held: HeldTab): string {
  return `tab_defaulted: tab ${held.tabId} is Defaulted; the settlement check settles it, which cures it once it covers what was reported`;
}

/** What deterministic code will do about a seller. */
export type PaymentAction = 'use_tab' | 'open_tab' | 'pay_exact' | 'refuse_seller';

export type Decision =
  | {
      readonly outcome: 'accepted';
      readonly method: PaymentMethod;
      readonly action: Exclude<PaymentAction, 'refuse_seller'>;
      readonly perCall: bigint;
      readonly policy: string;
      /** `use_tab` of a held tab attached at another price: re-attach it at this per-call maximum first. */
      readonly repriceTo?: bigint;
    }
  | { readonly outcome: 'accepted'; readonly method: 'refuse'; readonly action: 'refuse_seller'; readonly perCall: 0n; readonly policy: string }
  | { readonly outcome: 'refused'; readonly policy: string };

export interface DecideInput {
  /** The allow-listed seller, or undefined when the requested id is not on the list. */
  readonly seller: SellerConfig | undefined;
  readonly requested: RequestedMethod;
  readonly offer: SellerOffer | null;
  readonly vet: VetResult | null;
  readonly held: HeldTab | null;
  readonly policy: SpendPolicy;
  readonly ledger: SpendLedger;
}

/**
 * Accepts or refuses a requested payment method. Rules, in order:
 * - the seller must be on the allow-list, and `refuse` is always accepted for it;
 * - the seller must pass vetting (registry agent Active, wallet set and not the owner, every
 *   accept's payTo equal to the registry wallet, owner standing not flagged);
 * - `tab`: the offer has a tab accept for this seller's token whose per-call maximum is within the
 *   cap (the seller's own `maxPricePerCall`, else the policy's); a held tab is used while its
 *   credit (its actual limit less what is outstanding) covers one call, otherwise one is opened
 *   (the seller must be registered and the configured tab limit within the seller and run
 *   budgets; the tab may open smaller). A held tab attached at another per-call maximum than
 *   the seller now offers (the seller changed its prices) is re-priced to the offer: the tab's
 *   on-chain terms fix its limit, cycle and lanes but no price, each voucher states its own
 *   `max_price`, and the seller charges its current price within it;
 * - `exact`: the offer has a CCD exact accept within the cap, and no tab is held with the seller
 *   (a held tab is always cheaper);
 * - either way the budgets, and the credit of the seller's tab once one is used
 *   ({@link SpendLedger.capSeller}), must leave room for at least one call;
 * - a Defaulted tab (a seller reported it unpaid) takes no new calls and no exact payment is made
 *   to its seller, until the settlement check's settlement cures it.
 */
export function decidePayment(i: DecideInput): Decision {
  if (i.seller === undefined) return { outcome: 'refused', policy: 'unknown_seller: not on the allow-list' };
  const id = i.seller.id;
  if (i.requested === 'refuse') return { outcome: 'accepted', method: 'refuse', action: 'refuse_seller', perCall: 0n, policy: 'refused by choice' };
  if (i.vet === null) return { outcome: 'refused', policy: 'not_vetted: the seller could not be vetted' };
  if (!i.vet.ok) return { outcome: 'refused', policy: `seller_failed_vetting: ${i.vet.reasons.join('; ')}` };
  if (i.offer === null || (i.offer.tab === null && i.offer.exact === null)) {
    return { outcome: 'refused', policy: `no_offer: ${i.offer?.error ?? 'the seller was not probed'}` };
  }
  if (i.requested === 'tab') {
    const tab = i.offer.tab;
    if (tab === null) return { outcome: 'refused', policy: 'no_tab_accept: the seller offers no tab on this network' };
    if (tab.sellerToken !== i.seller.token) return { outcome: 'refused', policy: 'wrong_seller_token: the tab accept names another seller' };
    const cap = tabPriceCap(i.seller, i.policy);
    if (tab.maxPricePerCall > cap) {
      return { outcome: 'refused', policy: `over_price_cap: ${tab.maxPricePerCall} > ${cap} microCCD per call` };
    }
    const short = i.ledger.shortfall(id, tab.maxPricePerCall);
    if (short !== null) {
      return { outcome: 'refused', policy: short === 'tab_limit' ? "tab_limit_reached: the calls reserved in this run fill the tab's limit" : 'budget_exhausted' };
    }
    if (i.held?.defaulted === true) return { outcome: 'refused', policy: tabDefaulted(i.held) };
    if (i.held !== null) {
      const credit = tabCredit(i.held);
      if (credit < tab.maxPricePerCall) {
        return {
          outcome: 'refused',
          policy: `tab_limit_reached: tab ${i.held.tabId} has ${credit} of its ${i.held.limit} microCCD limit left, under one call at ${tab.maxPricePerCall}; it settles at the end of its cycle`,
        };
      }
      if (i.held.maxPricePerCall === tab.maxPricePerCall) {
        return { outcome: 'accepted', method: 'tab', action: 'use_tab', perCall: i.held.maxPricePerCall, policy: `use held tab ${i.held.tabId}` };
      }
      return {
        outcome: 'accepted',
        method: 'tab',
        action: 'use_tab',
        perCall: tab.maxPricePerCall,
        repriceTo: tab.maxPricePerCall,
        policy: `use held tab ${i.held.tabId}, re-priced from ${i.held.maxPricePerCall} to ${tab.maxPricePerCall} microCCD per call (the seller's current offer)`,
      };
    }
    if (!i.vet.registered) return { outcome: 'refused', policy: 'seller_not_registered: the bureau has no seller record' };
    if (i.policy.tab.limit > i.policy.sellerBudget || i.policy.tab.limit > i.policy.runBudget) {
      return { outcome: 'refused', policy: 'tab_limit_over_budget: the configured tab limit exceeds a budget' };
    }
    return { outcome: 'accepted', method: 'tab', action: 'open_tab', perCall: tab.maxPricePerCall, policy: 'open a tab' };
  }
  const exact = i.offer.exact;
  if (exact === null) return { outcome: 'refused', policy: 'no_exact_accept: the seller offers no CCD exact payment on this network' };
  if (i.held?.defaulted === true) return { outcome: 'refused', policy: tabDefaulted(i.held) };
  if (i.held !== null) return { outcome: 'refused', policy: `tab_held: tab ${i.held.tabId} is open with this seller; use it` };
  if (exact.amount > i.policy.maxExactPerCall) {
    return { outcome: 'refused', policy: `over_exact_cap: ${exact.amount} > ${i.policy.maxExactPerCall} microCCD per payment` };
  }
  if (!i.ledger.hasRoom(id, i.policy.maxExactPerCall)) return { outcome: 'refused', policy: 'budget_exhausted' };
  return { outcome: 'accepted', method: 'exact', action: 'pay_exact', perCall: i.policy.maxExactPerCall, policy: 'pay one-off exact' };
}

/** Why a call does not fit: the seller's tab is at its limit, or a budget or the call count is spent. */
export type Shortfall = 'tab_limit' | 'budget';

/**
 * Per-run spending: reservations (worst case) before each call, actual charges after. A seller paid
 * on a tab is also capped at the tab's credit ({@link SpendLedger.capSeller}): calls past the tab's
 * actual limit would be refused by keyd and the seller.
 */
export class SpendLedger {
  readonly #policy: SpendPolicy;
  readonly #reservedBySeller = new Map<string, bigint>();
  readonly #chargedBySeller = new Map<string, bigint>();
  readonly #callsBySeller = new Map<string, number>();
  /** The most that may be reserved with a seller in all, set from its tab's credit. */
  readonly #capBySeller = new Map<string, bigint>();
  #reserved = 0n;
  #calls = 0;

  constructor(policy: SpendPolicy) {
    this.#policy = policy;
  }

  /**
   * The seller's tab takes `credit` more microCCD (its actual limit less what is outstanding on it):
   * from now on reservations with the seller stay within it. While the same tab is held a cap only
   * tightens: calls reserved and still in flight are not in its outstanding yet. When no tab is
   * held any more, {@link SpendLedger.uncapSeller} drops the cap first.
   */
  capSeller(sellerId: string, credit: bigint): void {
    const cap = (this.#reservedBySeller.get(sellerId) ?? 0n) + (credit > 0n ? credit : 0n);
    const before = this.#capBySeller.get(sellerId);
    this.#capBySeller.set(sellerId, before !== undefined && before < cap ? before : cap);
  }

  /**
   * No tab is held with the seller (none was, or it was dropped: Closed on chain): an earlier
   * tab's cap no longer applies, so a new tab or an exact payment is decided on the budgets alone.
   */
  uncapSeller(sellerId: string): void {
    this.#capBySeller.delete(sellerId);
  }

  /** Why one more call reserving `amount` with `sellerId` does not fit; null when it fits every cap. */
  shortfall(sellerId: string, amount: bigint): Shortfall | null {
    if (amount < 0n || this.#calls >= this.#policy.maxCalls) return 'budget';
    const seller = (this.#reservedBySeller.get(sellerId) ?? 0n) + amount;
    if (seller > this.#policy.sellerBudget || this.#reserved + amount > this.#policy.runBudget) return 'budget';
    const cap = this.#capBySeller.get(sellerId);
    return cap !== undefined && seller > cap ? 'tab_limit' : null;
  }

  /** Whether one more call reserving `amount` with `sellerId` fits every cap. */
  hasRoom(sellerId: string, amount: bigint): boolean {
    return this.shortfall(sellerId, amount) === null;
  }

  /** Reserves one call; false (and nothing reserved) when it does not fit. */
  reserve(sellerId: string, amount: bigint): boolean {
    if (!this.hasRoom(sellerId, amount)) return false;
    this.#reservedBySeller.set(sellerId, (this.#reservedBySeller.get(sellerId) ?? 0n) + amount);
    this.#callsBySeller.set(sellerId, (this.#callsBySeller.get(sellerId) ?? 0) + 1);
    this.#reserved += amount;
    this.#calls += 1;
    return true;
  }

  /** Records what a reserved call actually charged (never more than reserved is assumed). */
  charge(sellerId: string, charged: bigint): void {
    this.#chargedBySeller.set(sellerId, (this.#chargedBySeller.get(sellerId) ?? 0n) + charged);
  }

  get calls(): number {
    return this.#calls;
  }

  get reserved(): bigint {
    return this.#reserved;
  }

  /** Remaining budget for `sellerId` (the smallest of the seller budget, its tab's credit and the run budget left). */
  remaining(sellerId: string): bigint {
    const reserved = this.#reservedBySeller.get(sellerId) ?? 0n;
    const cap = this.#capBySeller.get(sellerId);
    const sellerCap = cap !== undefined && cap < this.#policy.sellerBudget ? cap : this.#policy.sellerBudget;
    const seller = sellerCap - reserved;
    const run = this.#policy.runBudget - this.#reserved;
    return seller < run ? seller : run;
  }

  /** Per-seller totals, in allow-list order of first use. */
  bySeller(): { sellerId: string; calls: number; reserved: bigint; charged: bigint }[] {
    return [...this.#callsBySeller.keys()].map((sellerId) => ({
      sellerId,
      calls: this.#callsBySeller.get(sellerId) ?? 0,
      reserved: this.#reservedBySeller.get(sellerId) ?? 0n,
      charged: this.#chargedBySeller.get(sellerId) ?? 0n,
    }));
  }
}
