/**
 * Pure checks shared by the initiator and the responder. Each mirrors the `tab_bureau` rule it
 * predicts (contracts/tab_bureau/src/contract.rs), so a handshake that passes them yields an
 * agreement `openTab` accepts, barring state that changes in between.
 */
import {
  type AgentView,
  bytesEqual,
  type ExternalKeyId,
  isFlagged,
  isKeyBoundTo,
  KEY_TYPE_ED25519,
  type LineView,
  MAX_LANES,
  type Registration,
  type SellerView,
  SESSION_KEY_NAMESPACE,
  type SessionKeyScheme,
  sessionKeyScheme,
  type SpendNoGoReason,
  type Standing,
  type StandingKey,
} from '@opentab/codec';
import { MAX_HELLO_WINDOW_SEC } from './wire.js';

/** Contract bounds on `cycle_ms` (types.rs `MIN_CYCLE_MS`, `MAX_CYCLE_MS`). */
export const MIN_CYCLE_MS = 60_000n;
export const DAY_MS = 86_400_000n;
export const MAX_CYCLE_MS = 366n * DAY_MS;
/** A line holds at most this many open tabs (types.rs `MAX_OPEN_TABS_PER_LINE`). */
export const MAX_OPEN_TABS_PER_LINE = 32;

/**
 * The 32-byte ed25519 key of a session key id, or `null` unless it is exactly namespace
 * `ccdtab:session-v1`, key type `ed25519` and 32 bytes (the contract's `session_ed25519`). Seller
 * session keys are always of this form; a buyer session key may also be an EVM key
 * ({@link buyerSessionKey}).
 */
export function sessionPublicKey(key: ExternalKeyId): Uint8Array | null {
  if (key.namespace !== SESSION_KEY_NAMESPACE || key.keyType !== KEY_TYPE_ED25519 || key.publicKey.length !== 32) {
    return null;
  }
  return key.publicKey;
}

/**
 * The scheme of a buyer session key id, or `null` unless it is one of the forms the contract's
 * `buyer_session_key` accepts (spec §1.2): `ccdtab:session-v1` / `ed25519` / 32 bytes, or
 * `eip155:<chain id>` / `secp256k1-compressed` / 33 bytes (an EVM key, which signs with EIP-191).
 */
export function buyerSessionKey(key: ExternalKeyId): SessionKeyScheme | null {
  return sessionKeyScheme(key);
}

/**
 * The displacement check (spec §3.5): `ownerOfKey(key)` is Active, owned by `owner`, holds a
 * byte-identical ExternalKeyId, and the key is a session ed25519 key. For a seller key.
 */
export function keyBoundTo(registration: Registration | null, owner: Uint8Array, key: ExternalKeyId): boolean {
  return sessionPublicKey(key) !== null && isKeyBoundTo(registration, owner, key);
}

/**
 * The displacement check for a buyer session key: as {@link keyBoundTo}, for a key of either
 * scheme ({@link buyerSessionKey}), as the contract's `check_spend` reads it.
 */
export function buyerKeyBoundTo(registration: Registration | null, owner: Uint8Array, key: ExternalKeyId): boolean {
  return buyerSessionKey(key) !== null && isKeyBoundTo(registration, owner, key);
}

/** A T1/T2 line also answers for its owner's account key (spec §3.4); a T0 line has no linked key. */
export function linkedStandingKey(line: LineView): StandingKey | null {
  return line.standingKey.kind === 'subject' ? { kind: 'account', account: line.owner } : null;
}

export type LineNoGoReason = Extract<
  SpendNoGoReason,
  | 'LineNotActive'
  | 'LineExpired'
  | 'OwnerDefaulted'
  | 'RegistryChanged'
  | 'AgentRevoked'
  | 'OwnerChanged'
  | 'KeyRevokedOrDisplaced'
  | 'SellerNotActive'
>;

export type LineSpendDecision = { readonly go: true } | { readonly go: false; readonly reason: LineNoGoReason };

export interface LineSpendInput {
  readonly line: LineView;
  readonly nowMs: bigint;
  /** `standingOf(line.standingKey)`. */
  readonly lineStanding: Standing;
  /** `standingOf(linkedStandingKey(line))`, or `null` for a T0 line. */
  readonly linkedStanding: Standing | null;
  readonly registryOk: boolean;
  /** `agentOf(line.buyerToken)`. */
  readonly buyerAgent: AgentView | null;
  /** `ownerOfKey(line.sessionKey)`. */
  readonly buyerKey: Registration | null;
  /** `agentOf(seller token)`. */
  readonly sellerAgent: AgentView | null;
}

/**
 * `check_spend` for a line that has no tab with this seller yet. The contract's `check_spend`
 * needs a tab id, so a handshake evaluates the line-level part of it from the same reads, with the
 * same reasons in the same order; `TabNotActive` and `OverLimit` are tab-specific and do not apply.
 */
export function lineSpendDecision(input: LineSpendInput): LineSpendDecision {
  const { line, nowMs } = input;
  if (line.status !== 'Active') return { go: false, reason: 'LineNotActive' };
  if (nowMs >= line.validUntil) return { go: false, reason: 'LineExpired' };
  if (isFlagged(input.lineStanding, nowMs) || (input.linkedStanding !== null && isFlagged(input.linkedStanding, nowMs))) {
    return { go: false, reason: 'OwnerDefaulted' };
  }
  if (!input.registryOk) return { go: false, reason: 'RegistryChanged' };
  if (input.buyerAgent === null || input.buyerAgent.status !== 'Active') return { go: false, reason: 'AgentRevoked' };
  if (!bytesEqual(input.buyerAgent.ownerAccount, line.owner)) return { go: false, reason: 'OwnerChanged' };
  if (!buyerKeyBoundTo(input.buyerKey, line.owner, line.sessionKey)) return { go: false, reason: 'KeyRevokedOrDisplaced' };
  if (input.sellerAgent === null || input.sellerAgent.status !== 'Active') return { go: false, reason: 'SellerNotActive' };
  return { go: true };
}

/**
 * `openTab` check 6 (`SameOwner`): a tab may not pay the buyer's own accounts. `sellerAgentOwner`
 * is the seller agent's current owner from `agentOf`.
 */
export function isSameOwner(line: LineView, seller: SellerView, sellerAgentOwner: Uint8Array): boolean {
  const buyerWallet = line.buyerWallet;
  return (
    bytesEqual(seller.owner, line.owner) ||
    bytesEqual(sellerAgentOwner, line.owner) ||
    (buyerWallet !== null && bytesEqual(seller.owner, buyerWallet)) ||
    bytesEqual(seller.wallet, line.owner) ||
    (buyerWallet !== null && bytesEqual(seller.wallet, buyerWallet))
  );
}

/** The terms a hello proposes, as numbers. */
export interface ProposedTerms {
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
}

/** Optional seller-side limits stricter than the on-chain `SellerPolicy`. */
export interface LocalPolicy {
  readonly minBuyerTier?: number;
  readonly minBuyerK?: number;
  /**
   * The smallest tab limit accepted, microCCD. The contract accepts any limit above 0, and every new
   * tab takes one of the seller's `max_new_tabs_per_day` whatever its limit, so without a floor a
   * line can spend that daily allowance on tabs of 1 microCCD. Default: 1 microCCD (no floor).
   */
  readonly minTabLimit?: bigint;
  readonly maxTabLimit?: bigint;
  readonly minCycleMs?: bigint;
  readonly maxCycleMs?: bigint;
  readonly maxLanes?: number;
  /**
   * Most new tabs a line owner (and, for a T1/T2 line, the line's identity) may open with this
   * seller per UTC day, counted by the responder as it signs agreements (every accepted handshake
   * counts, whether or not its tab is opened), in the responder's `ownerBudgetStore`
   * (`DailyOwnerBudget`). {@link checkTerms} does not read it. Default: no cap beyond the seller's
   * on-chain `max_new_tabs_per_day`.
   */
  readonly maxNewTabsPerOwnerPerDay?: number;
}

export interface TermsCheckInput {
  readonly terms: ProposedTerms;
  readonly line: LineView;
  /** `standingOf(line.standingKey)`: its `k` is what `min_buyer_k` is compared with. */
  readonly lineStanding: Standing;
  readonly seller: SellerView;
  readonly nowMs: bigint;
  /** The bureau's `Config.max_lanes`. Default 16. */
  readonly maxLanes?: number;
  readonly local?: LocalPolicy;
}

export type TermsProblemCode =
  | 'lanes_out_of_range'
  | 'cycle_out_of_range'
  | 'tier_too_low'
  | 'standing_too_low'
  | 'daily_budget_exhausted'
  | 'line_full'
  | 'limit_out_of_range';

export interface TermsProblem {
  readonly code: TermsProblemCode;
  readonly message: string;
}

const minBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));
const maxBig = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b > a ? b : a));

/**
 * The proposed terms against the seller's policy and the line, in `openTab` order (checks 10 to
 * 13). The per-seller sum over the line's open tabs with this seller's owner or token is not
 * checked here: it needs a `tabOf` read per open tab. The buyer client checks it before the
 * handshake (`@opentab/client` `planOpenTab`, codec `tabLimitBounds`); the initiator and the
 * responder leave it to the contract.
 */
export function checkTerms(input: TermsCheckInput): TermsProblem | null {
  const { terms, line, seller, local } = input;
  const policy = seller.policy;

  const laneCap = Math.min(input.maxLanes ?? MAX_LANES, MAX_LANES, local?.maxLanes ?? MAX_LANES);
  if (!Number.isInteger(terms.maxLanes) || terms.maxLanes < 1 || terms.maxLanes > laneCap) {
    return { code: 'lanes_out_of_range', message: `maxLanes must be 1..${laneCap}` };
  }

  const minCycle = maxBig(MIN_CYCLE_MS, policy.minCycleMs, local?.minCycleMs ?? 0n);
  const maxCycle = minBig(MAX_CYCLE_MS, policy.maxCycleMs, line.maxCycleMs, local?.maxCycleMs ?? MAX_CYCLE_MS);
  if (terms.cycleMs < minCycle || terms.cycleMs > maxCycle) {
    return { code: 'cycle_out_of_range', message: `cycleMs must be ${minCycle}..${maxCycle}` };
  }

  const minTier = Math.max(policy.minBuyerTier, local?.minBuyerTier ?? 0);
  if (line.tier < minTier) return { code: 'tier_too_low', message: `the seller requires tier ${minTier} or higher` };
  const minK = Math.max(policy.minBuyerK, local?.minBuyerK ?? 0);
  if (input.lineStanding.k < minK) return { code: 'standing_too_low', message: `the seller requires k >= ${minK}` };

  const today = input.nowMs / DAY_MS;
  const usedToday = seller.day === today ? seller.tabsToday : 0;
  if (usedToday >= policy.maxNewTabsPerDay) {
    return { code: 'daily_budget_exhausted', message: 'the seller opened its daily maximum of new tabs' };
  }

  if (line.openTabs.length >= MAX_OPEN_TABS_PER_LINE) {
    return { code: 'line_full', message: `the line already has ${MAX_OPEN_TABS_PER_LINE} open tabs` };
  }
  const headroom = line.lineLimit > line.openTotal ? line.lineLimit - line.openTotal : 0n;
  const maxLimit = minBig(policy.maxTabLimit, local?.maxTabLimit ?? policy.maxTabLimit, line.perSellerMax, headroom);
  const minLimit = maxBig(1n, local?.minTabLimit ?? 1n);
  if (terms.limit < minLimit || terms.limit > maxLimit) {
    // A floor above what the line leaves: say both, not an empty range.
    const message =
      minLimit > 1n && minLimit > maxLimit
        ? `limit must be at least ${minLimit} microCCD, and this line leaves at most ${maxLimit}`
        : `limit must be ${minLimit}..${maxLimit} microCCD`;
    return { code: 'limit_out_of_range', message };
  }
  return null;
}

/** Whole seconds from `nowMs` to the next 00:00 UTC, at least 1: when a daily allowance renews. */
export function secondsToNextUtcDay(nowMs: bigint): number {
  const left = DAY_MS - (((nowMs % DAY_MS) + DAY_MS) % DAY_MS);
  return Math.max(1, Number((left + 999n) / 1000n));
}

export type HelloTimeProblem = 'invalid_window' | 'iat_in_future' | 'expired';

/**
 * `0 < exp - iat <= 60` (spec §5), `iat <= now + skew` and `now <= exp + skew`, all in Unix seconds.
 */
export function checkHelloTimes(iat: number, exp: number, nowSec: number, skewSec: number): HelloTimeProblem | null {
  if (exp <= iat || exp - iat > MAX_HELLO_WINDOW_SEC) return 'invalid_window';
  if (iat > nowSec + skewSec) return 'iat_in_future';
  if (nowSec > exp + skewSec) return 'expired';
  return null;
}
