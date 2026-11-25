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
 *   cap (the seller's own `maxPricePerCall`, else the policy's); a held tab is used, otherwise one is opened (the seller must be registered and the tab
 *   limit within the seller and run budgets). A held tab attached at another per-call maximum than
 *   the seller now offers (the seller changed its prices) is re-priced to the offer: the tab's
 *   on-chain terms fix its limit, cycle and lanes but no price, each voucher states its own
 *   `max_price`, and the seller charges its current price within it;
 * - `exact`: the offer has a CCD exact accept within the cap, and no tab is held with the seller
 *   (a held tab is always cheaper);
 * - either way the budgets must leave room for at least one call.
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
    if (!i.ledger.hasRoom(id, tab.maxPricePerCall)) return { outcome: 'refused', policy: 'budget_exhausted' };
    if (i.held !== null) {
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
  if (i.held !== null) return { outcome: 'refused', policy: `tab_held: tab ${i.held.tabId} is open with this seller; use it` };
  if (exact.amount > i.policy.maxExactPerCall) {
    return { outcome: 'refused', policy: `over_exact_cap: ${exact.amount} > ${i.policy.maxExactPerCall} microCCD per payment` };
  }
  if (!i.ledger.hasRoom(id, i.policy.maxExactPerCall)) return { outcome: 'refused', policy: 'budget_exhausted' };
  return { outcome: 'accepted', method: 'exact', action: 'pay_exact', perCall: i.policy.maxExactPerCall, policy: 'pay one-off exact' };
}

/** Per-run spending: reservations (worst case) before each call, actual charges after. */
export class SpendLedger {
  readonly #policy: SpendPolicy;
  readonly #reservedBySeller = new Map<string, bigint>();
  readonly #chargedBySeller = new Map<string, bigint>();
  readonly #callsBySeller = new Map<string, number>();
  #reserved = 0n;
  #calls = 0;

  constructor(policy: SpendPolicy) {
    this.#policy = policy;
  }

  /** Whether one more call reserving `amount` with `sellerId` fits every cap. */
  hasRoom(sellerId: string, amount: bigint): boolean {
    if (amount < 0n || this.#calls >= this.#policy.maxCalls) return false;
    const seller = this.#reservedBySeller.get(sellerId) ?? 0n;
    return seller + amount <= this.#policy.sellerBudget && this.#reserved + amount <= this.#policy.runBudget;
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

  /** Remaining budget for `sellerId` (the smaller of the seller and run budgets left). */
  remaining(sellerId: string): bigint {
    const seller = this.#policy.sellerBudget - (this.#reservedBySeller.get(sellerId) ?? 0n);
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
