/**
 * `raiseLimit` (spec §3.8, P2) from the seller's side: how far the contract would let a tab be
 * raised, the seller's own condition for raising it, the LimitV1 grant the seller's key signs in
 * keyd (`signLimit`), and the parameter of the transaction.
 *
 * The ceiling repeats the contract's checks in its order, so a refused raise costs no fee and no
 * signature: the tab Active without a close request, its line Active and unexpired, neither of the
 * line's standing keys flagged, the seller record of the tab's token still owned by the tab's
 * seller owner and pinning the key that signs, then `new_limit` above the current limit and at
 * most the seller policy's `max_tab_limit`, the line's headroom (`line_limit` less the other open
 * tabs, the line limit itself bounded by the cap ladder when the line opened), and
 * `per_seller_max` less the seller's other open tabs on the line (same owner or same token).
 *
 * The contract does not look at a tab's payment history. A seller should, because a raise is more
 * credit to the same buyer: by default a raise needs the tab's last settlement to have been on time
 * and acknowledged with the seller's own CloseAck (`requireAckedSettlement`).
 *
 * Sending: the facilitator does not sponsor raiseLimit (/sponsor/submit takes openTab and closeTab,
 * /sponsor/build openLine, registerSeller and closeLine, /relay reportDefault and pruneExpired). The
 * contract does not check the sender, so the seller's owner or wallet account sends it and pays the
 * fee (`RaiseSubmitter`; the scripts use @opentab/onboard's `submitUpdate`, which dry-runs first).
 */
import { randomBytes } from 'node:crypto';
import {
  bytesEqual,
  type ContractAddress,
  encodeRaiseLimitParams,
  isFlagged,
  type LimitV1,
  type LineView,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabView,
} from '@opentab/codec';
import { type KeyIdentity, type LimitSigner, MAX_LIMIT_TTL_MS } from '@opentab/keyd';

/** Why a raise is not possible (or not wise) now. */
export const RAISE_REFUSALS = [
  'tab_not_found',
  'tab_not_active',
  'line_not_found',
  'line_not_active',
  'line_expired',
  'owner_flagged',
  'unknown_seller',
  'key_not_pinned',
  'no_acked_settlement',
  'not_a_raise',
  'over_ceiling',
] as const;
export type RaiseRefusal = (typeof RAISE_REFUSALS)[number];

export class RaiseRefused extends Error {
  override readonly name = 'RaiseRefused';
  readonly refusal: RaiseRefusal;

  constructor(refusal: RaiseRefusal, message: string) {
    super(message);
    this.refusal = refusal;
  }
}

/** The chain state one raise depends on, as the views return it. */
export interface RaiseFacts {
  readonly tabId: bigint;
  readonly tab: TabView | null;
  readonly line: LineView | null;
  /** `sellerOf(tab.seller_token)`: the record whose pinned key `raiseLimit` verifies against. */
  readonly seller: SellerView | null;
  /** The line's other open tabs (its `open_tabs` without this one). */
  readonly otherTabs: readonly TabView[];
  /** `standingOf` of the line's standing key and, for a T1/T2 line, of the owner's account key. */
  readonly standings: readonly Standing[];
  /** The public key that will sign the LimitV1. */
  readonly signingKey: Uint8Array;
  /** Block time the raise is judged at (ms). */
  readonly nowMs: bigint;
}

export interface RaisePolicy {
  /** Raise only a tab whose last settlement was on time and carried the seller's CloseAck. Default true. */
  readonly requireAckedSettlement?: boolean;
}

/** The parts of the ceiling, each an upper bound on `new_limit` (microCCD). */
export interface RaiseCeiling {
  /** The seller policy's `max_tab_limit`. */
  readonly policyMax: bigint;
  /** `line_limit` less the limits of the line's other open tabs. */
  readonly lineHeadroom: bigint;
  /** `per_seller_max` less the seller's other open tabs on the line. */
  readonly perSellerRoom: bigint;
  /** The smallest of the three. */
  readonly ceiling: bigint;
}

export type RaisePlan =
  | { readonly ok: true; readonly tabId: bigint; readonly current: bigint; readonly newLimit: bigint; readonly bounds: RaiseCeiling }
  | { readonly ok: false; readonly tabId: bigint; readonly refusal: RaiseRefusal; readonly message: string };

const sub = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n);
const min = (...xs: bigint[]): bigint => xs.reduce((m, x) => (x < m ? x : m));

/** The highest limit the contract accepts for `tab` (spec §3.8 raiseLimit; `seller_exposure`). */
export function raiseCeiling(tab: TabView, line: LineView, seller: SellerView, otherTabs: readonly TabView[]): RaiseCeiling {
  const exposure = otherTabs
    .filter((t) => bytesEqual(t.sellerOwner, tab.sellerOwner) || t.sellerToken === tab.sellerToken)
    .reduce((sum, t) => sum + t.limit, 0n);
  const policyMax = seller.policy.maxTabLimit;
  const lineHeadroom = sub(line.lineLimit, sub(line.openTotal, tab.limit));
  const perSellerRoom = sub(line.perSellerMax, exposure);
  return { policyMax, lineHeadroom, perSellerRoom, ceiling: min(policyMax, line.perSellerMax, lineHeadroom, perSellerRoom) };
}

/**
 * Whether tab `facts.tabId` can be raised to `newLimit` now: the contract's checks in its order,
 * then the seller's own policy, then the amount. Pass `newLimit = null` to learn the ceiling only.
 */
export function planLimitRaise(facts: RaiseFacts, newLimit: bigint | null, policy: RaisePolicy = {}): RaisePlan {
  const { tabId, tab, line, seller } = facts;
  const no = (refusal: RaiseRefusal, message: string): RaisePlan => ({ ok: false, tabId, refusal, message });
  if (tab === null) return no('tab_not_found', `tab ${tabId} does not exist`);
  if (tab.status !== 'Active' || tab.closeRequestedAt !== null) {
    return no('tab_not_active', `tab ${tabId} is ${tab.status}${tab.closeRequestedAt === null ? '' : ' with a close request'}`);
  }
  if (line === null) return no('line_not_found', `line ${tab.lineId} does not exist`);
  if (line.status !== 'Active') return no('line_not_active', `line ${tab.lineId} is ${line.status}`);
  if (facts.nowMs >= line.validUntil) return no('line_expired', `line ${tab.lineId} expired at ${new Date(Number(line.validUntil)).toISOString()}`);
  if (facts.standings.some((s) => isFlagged(s, facts.nowMs))) return no('owner_flagged', `the owner of line ${tab.lineId} is flagged`);
  if (seller === null || !bytesEqual(seller.owner, tab.sellerOwner)) {
    return no('unknown_seller', `seller ${tab.sellerToken} is not registered by the tab's seller owner`);
  }
  if (!bytesEqual(seller.sessionKey.publicKey, facts.signingKey)) {
    return no('key_not_pinned', `seller ${tab.sellerToken} pins another session key than the one that would sign`);
  }
  if ((policy.requireAckedSettlement ?? true) && !(tab.lastSettledAt !== null && tab.lastOnTime && tab.lastAcked)) {
    return no('no_acked_settlement', `tab ${tabId} has no settlement that was on time and acked by the seller`);
  }
  const bounds = raiseCeiling(tab, line, seller, facts.otherTabs);
  const target = newLimit ?? bounds.ceiling;
  if (target <= tab.limit) return no('not_a_raise', `tab ${tabId}'s limit is ${tab.limit}; ${target} does not raise it`);
  if (target > bounds.ceiling) {
    return no(
      'over_ceiling',
      `tab ${tabId} can be raised to at most ${bounds.ceiling} (policy ${bounds.policyMax}, line headroom ${bounds.lineHeadroom}, per-seller room ${bounds.perSellerRoom})`,
    );
  }
  return { ok: true, tabId, current: tab.limit, newLimit: target, bounds };
}

/** The reads a raise needs (the seller SDK's BureauPort plus `standingOf`). */
export interface RaiseReads {
  tabOf(tabId: bigint): Promise<TabView | null>;
  lineOf(lineId: bigint): Promise<LineView | null>;
  sellerOf(tokenId: bigint): Promise<SellerView | null>;
  standingOf(key: StandingKey): Promise<Standing>;
}

/** Reads the facts of a raise of `tabId` (each view once; the line's other open tabs in parallel). */
export async function readRaiseFacts(reads: RaiseReads, tabId: bigint, signingKey: Uint8Array, nowMs: bigint): Promise<RaiseFacts> {
  const tab = await reads.tabOf(tabId);
  if (tab === null) return { tabId, tab, line: null, seller: null, otherTabs: [], standings: [], signingKey, nowMs };
  const [line, seller] = await Promise.all([reads.lineOf(tab.lineId), reads.sellerOf(tab.sellerToken)]);
  if (line === null) return { tabId, tab, line, seller, otherTabs: [], standings: [], signingKey, nowMs };
  const keys: StandingKey[] = [line.standingKey];
  if (line.standingKey.kind === 'subject') keys.push({ kind: 'account', account: line.owner });
  const [others, standings] = await Promise.all([
    Promise.all(line.openTabs.filter((id) => id !== tabId).map((id) => reads.tabOf(id))),
    Promise.all(keys.map((k) => reads.standingOf(k))),
  ]);
  return { tabId, tab, line, seller, otherTabs: others.filter((t): t is TabView => t !== null), standings, signingKey, nowMs };
}

/** How long a new grant stays valid by default: time for a dry run, the send and finalization. */
export const DEFAULT_LIMIT_TTL_MS = 10 * 60_000;

/** A LimitV1 for one raise, with a random nonce and an expiry `ttlMs` (at most keyd's 15 minutes) from `nowMs`. */
export function newLimitRaise(o: {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly tabId: bigint;
  readonly newLimit: bigint;
  readonly nowMs: bigint;
  readonly ttlMs?: number;
  readonly nonce?: bigint;
}): LimitV1 {
  const ttl = o.ttlMs ?? DEFAULT_LIMIT_TTL_MS;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > MAX_LIMIT_TTL_MS) throw new RangeError(`ttlMs must be 1..${MAX_LIMIT_TTL_MS}`);
  return {
    genesis: o.genesis,
    bureau: o.bureau,
    tabId: o.tabId,
    newLimit: o.newLimit,
    // The contract keeps each grant's hash once (with the agreements): a fresh nonce makes a second
    // raise to the same amount a different grant.
    nonce: o.nonce ?? randomBytes(8).readBigUInt64LE(0),
    expiry: o.nowMs + BigInt(ttl),
  };
}

/** The signed grant and the `raiseLimit` parameter (spec §3.8: tab_id ‖ LimitV1 body ‖ seller_sig). */
export interface SignedRaise {
  readonly limit: LimitV1;
  readonly sellerSig: Uint8Array;
  readonly parameter: Uint8Array;
}

export async function signRaise(signer: LimitSigner, limit: LimitV1): Promise<SignedRaise> {
  const sellerSig = await signer.signLimit(limit);
  return { limit, sellerSig, parameter: encodeRaiseLimitParams({ tabId: limit.tabId, limit, sellerSig }) };
}

/** Sends a `tab_bureau.raiseLimit` parameter from the seller's account and waits for finalization. */
export type RaiseSubmitter = (parameter: Uint8Array) => Promise<{ readonly txHash: string }>;

export interface RaiseTabLimitOptions {
  readonly reads: RaiseReads;
  readonly signer: LimitSigner & Pick<KeyIdentity, 'publicKey'>;
  readonly submit: RaiseSubmitter;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly tabId: bigint;
  /** The limit to raise to; null raises to the ceiling. */
  readonly newLimit: bigint | null;
  readonly policy?: RaisePolicy;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

export interface RaiseOutcome {
  readonly plan: Extract<RaisePlan, { ok: true }>;
  readonly signed: SignedRaise;
  readonly txHash: string;
}

/**
 * Plans, signs and sends one raise. Throws {@link RaiseRefused} (nothing signed, nothing sent) when
 * the plan refuses it.
 */
export async function raiseTabLimit(o: RaiseTabLimitOptions): Promise<RaiseOutcome> {
  const nowMs = BigInt((o.now ?? Date.now)());
  const facts = await readRaiseFacts(o.reads, o.tabId, await o.signer.publicKey(), nowMs);
  const plan = planLimitRaise(facts, o.newLimit, o.policy);
  if (!plan.ok) throw new RaiseRefused(plan.refusal, plan.message);
  const limit = newLimitRaise({ genesis: o.genesis, bureau: o.bureau, tabId: o.tabId, newLimit: plan.newLimit, nowMs, ...(o.ttlMs === undefined ? {} : { ttlMs: o.ttlMs }) });
  const signed = await signRaise(o.signer, limit);
  const { txHash } = await o.submit(signed.parameter);
  return { plan, signed, txHash };
}
