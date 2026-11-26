/**
 * `tab_bureau` views (spec §3.8): parameters and result decoders.
 *
 * SpendDecision, Standing, Config and the view parameters are defined by the spec.
 * LineView, TabView and SellerView are not: the spec only lists what the records hold
 * (§3.3). Their layouts below are the contract's `Line`, `Tab` and `Seller` records in
 * contracts/tab_bureau/src/types.rs, which `lineOf`, `tabOf` and `sellerOf` return as
 * `Option<…>`. The Rust golden vectors in spec/vectors/contract-types.json pin every one of
 * them (test/contract-types.test.ts), so a change to those records fails the tests.
 */
import { bytesEqual, CodecError } from './bytes.js';
import {
  accountAddress,
  amount,
  bool,
  decodeWith,
  type ExternalKeyId,
  encodeWith,
  externalKeyId,
  type FieldCodec,
  hash,
  option,
  publicKeyEd25519,
  struct,
  timestamp,
  u8,
  u8Enum,
  u16,
  u32,
  u64,
  vec,
} from './codec.js';
import { type BureauConfig, decodeConfig, type SellerPolicy, sellerPolicy, type StandingKey, standingKey } from './params.js';

// ---------------------------------------------------------------------------
// check_spend(tab_id: u64, amount_after: Amount) -> SpendDecision

export interface CheckSpendParams {
  tabId: bigint;
  amountAfter: bigint;
}

export const checkSpendParams = struct<CheckSpendParams>('CheckSpendParams', [
  ['tabId', u64],
  ['amountAfter', amount],
]);

export const encodeCheckSpendParams = (p: CheckSpendParams): Uint8Array =>
  encodeWith(checkSpendParams, p, 'CheckSpendParams');
export const decodeCheckSpendParams = (b: Uint8Array): CheckSpendParams =>
  decodeWith(checkSpendParams, b, 'CheckSpendParams');

/** NoGo reasons, by code (1..=11). */
export const SPEND_NOGO_REASONS = Object.freeze({
  1: 'TabNotActive',
  2: 'LineNotActive',
  3: 'LineExpired',
  4: 'OwnerDefaulted',
  5: 'AgentRevoked',
  6: 'OwnerChanged',
  7: 'KeyRevokedOrDisplaced',
  8: 'SellerNotActive',
  9: 'OverLimit',
  10: 'PastDue',
  11: 'RegistryChanged',
} as const);

export type SpendNoGoReason = (typeof SPEND_NOGO_REASONS)[keyof typeof SPEND_NOGO_REASONS];

export type SpendDecision =
  | { readonly go: true }
  | { readonly go: false; readonly code: number; readonly reason: SpendNoGoReason };

/** `SpendDecision ::= (0) Go | (1) NoGo(reason: u8)`. Unknown reason codes are rejected. */
export const spendDecision: FieldCodec<SpendDecision> = {
  desc: {
    kind: 'enum',
    name: 'SpendDecision',
    variants: [
      { tag: 0, name: 'Go', payload: null },
      { tag: 1, name: 'NoGo', payload: u8 },
    ],
  },
  size: null,
  write: (w, v, what) => {
    if (v.go) {
      w.u8(0);
    } else {
      w.u8(1).u8(v.code, `${what}.code`);
    }
  },
  read: (r, what) => {
    const tag = r.u8(`${what} tag`);
    if (tag === 0) return { go: true };
    if (tag !== 1) throw new CodecError(`${what}: unknown SpendDecision tag ${tag}`);
    const code = r.u8(`${what}.reason`);
    const reason = (SPEND_NOGO_REASONS as Record<number, SpendNoGoReason | undefined>)[code];
    if (reason === undefined) throw new CodecError(`${what}: unknown NoGo reason ${code}`);
    return { go: false, code, reason };
  },
};

export function noGo(reason: SpendNoGoReason): SpendDecision {
  const entry = Object.entries(SPEND_NOGO_REASONS).find(([, name]) => name === reason);
  if (!entry) throw new CodecError(`unknown NoGo reason ${reason}`);
  return { go: false, code: Number(entry[0]), reason };
}

export const encodeSpendDecision = (d: SpendDecision): Uint8Array => encodeWith(spendDecision, d, 'SpendDecision');
export const decodeSpendDecision = (b: Uint8Array): SpendDecision => decodeWith(spendDecision, b, 'SpendDecision');

// ---------------------------------------------------------------------------
// lineOf / tabOf / sellerOf parameters (u64 ids)

/** lineOf(line_id: u64) */
export const encodeLineOfParams = (lineId: bigint): Uint8Array => encodeWith(u64, lineId, 'line_id');
/** tabOf(tab_id: u64) */
export const encodeTabOfParams = (tabId: bigint): Uint8Array => encodeWith(u64, tabId, 'tab_id');
/** sellerOf(token_id: u64): a plain u64, not the AgentTokenId wire form. */
export const encodeSellerOfParams = (tokenId: bigint): Uint8Array => encodeWith(u64, tokenId, 'token_id');

// ---------------------------------------------------------------------------
// lineOf -> Option<LineView>   (contract `Line`)

export interface LineView {
  /** Plain u64 here (not the AgentTokenId wire form). */
  buyerToken: bigint;
  /** Owner snapshot. */
  owner: Uint8Array;
  /** agent_wallet snapshot of the buyer agent at openLine. */
  buyerWallet: Uint8Array | null;
  /** Pinned buyer session key. */
  sessionKey: ExternalKeyId;
  tier: number;
  standingKey: StandingKey;
  lineLimit: bigint;
  perSellerMax: bigint;
  maxCycleMs: bigint;
  validUntil: bigint;
  /** Sum of the limits of this line's Active or Defaulted tabs. */
  openTotal: bigint;
  /** Opened with a flagged CI attestor. */
  ci: boolean;
  status: 'Active' | 'Closed';
  /**
   * Seller owners that have earned a ladder step through this line (at most 8, for display).
   * The ladder itself counts each seller owner once per standing key, across all its lines.
   */
  steppedBy: Uint8Array[];
  /** Ids of this line's tabs that are not Closed (at most 32). */
  openTabs: bigint[];
  termsHash: Uint8Array;
  openedAt: bigint;
}

export const lineView = struct<LineView>('LineView', [
  ['buyerToken', u64],
  ['owner', accountAddress],
  ['buyerWallet', option(accountAddress)],
  ['sessionKey', externalKeyId],
  ['tier', u8],
  ['standingKey', standingKey],
  ['lineLimit', amount],
  ['perSellerMax', amount],
  ['maxCycleMs', u64],
  ['validUntil', timestamp],
  ['openTotal', amount],
  ['ci', bool],
  ['status', u8Enum('LineStatus', ['Active', 'Closed'] as const)],
  ['steppedBy', vec(accountAddress, 2)],
  ['openTabs', vec(u64, 2)],
  ['termsHash', hash],
  ['openedAt', timestamp],
]);

export const encodeLineOfResult = (v: LineView | null): Uint8Array =>
  encodeWith(option(lineView), v, 'lineOf result');
export const decodeLineOfResult = (b: Uint8Array): LineView | null =>
  decodeWith(option(lineView), b, 'lineOf result');

// ---------------------------------------------------------------------------
// tabOf -> Option<TabView>   (contract `Tab`)

export interface LaneRecord {
  seq: bigint;
  chargedCumulative: bigint;
}

export const laneRecord = struct<LaneRecord>('LaneRecord', [
  ['seq', u64],
  ['chargedCumulative', amount],
]);

export interface TabView {
  lineId: bigint;
  /** Plain u64 here (not the AgentTokenId wire form). */
  sellerToken: bigint;
  /** Seller owner snapshot: only this account or `sellerWallet` acts for the seller side. */
  sellerOwner: Uint8Array;
  /** Seller wallet snapshot: every settlement of this tab pays it. */
  sellerWallet: Uint8Array;
  /**
   * Seller session key at openTab. CloseAckV1 and ReportV1 signatures for this tab are checked
   * against the seller's current pinned key while the seller record still belongs to
   * `sellerOwner`, and against this snapshot once the seller agent has changed hands.
   */
  sellerKey: Uint8Array;
  limit: bigint;
  cycleMs: bigint;
  graceMs: bigint;
  /** Config.settle_window_ms when the tab was opened (later setParams calls do not change it). */
  settleWindowMs: bigint;
  maxLanes: number;
  openedAt: bigint;
  /** Exactly `maxLanes` entries, indexed by lane number. */
  lanes: LaneRecord[];
  /** Equals the sum of `lanes[*].chargedCumulative`. */
  settledTotal: bigint;
  /** Cycle named by the last settlement, or null before the first one. */
  lastSettledCycle: number | null;
  /** Block time of the last settlement. */
  lastSettledAt: bigint | null;
  /** Whether the last settlement carried a valid seller CloseAckV1. */
  lastAcked: boolean;
  /** Whether the last settlement was OnTime. */
  lastOnTime: boolean;
  /** Lane total proven by the default reports so far (0 if never reported). */
  reportedTotal: bigint;
  status: 'Active' | 'Defaulted' | 'Closed';
  /**
   * Set by a buyer-side closeTab or closeLine. From then on the tab takes no new credit
   * (check_spend answers NoGo TabNotActive); a later buyer-side closeTab completes the close
   * once the seller has had a full report window (TooEarly before that).
   */
  closeRequestedAt: bigint | null;
  /** Block time of the last cure or resolveDefault; it restarts the buyer-side close window. */
  curedAt: bigint | null;
  /** H(TabAgreementV1) of the agreement that opened the tab. */
  agreementHash: Uint8Array;
}

export const tabView = struct<TabView>('TabView', [
  ['lineId', u64],
  ['sellerToken', u64],
  ['sellerOwner', accountAddress],
  ['sellerWallet', accountAddress],
  ['sellerKey', publicKeyEd25519],
  ['limit', amount],
  ['cycleMs', u64],
  ['graceMs', u64],
  ['settleWindowMs', u64],
  ['maxLanes', u16],
  ['openedAt', timestamp],
  ['lanes', vec(laneRecord, 2)],
  ['settledTotal', amount],
  ['lastSettledCycle', option(u32)],
  ['lastSettledAt', option(timestamp)],
  ['lastAcked', bool],
  ['lastOnTime', bool],
  ['reportedTotal', amount],
  ['status', u8Enum('TabStatus', ['Active', 'Defaulted', 'Closed'] as const)],
  ['closeRequestedAt', option(timestamp)],
  ['curedAt', option(timestamp)],
  ['agreementHash', hash],
]);

export const encodeTabOfResult = (v: TabView | null): Uint8Array => encodeWith(option(tabView), v, 'tabOf result');
export const decodeTabOfResult = (b: Uint8Array): TabView | null => decodeWith(option(tabView), b, 'tabOf result');

// ---------------------------------------------------------------------------
// sellerOf -> Option<SellerView>   (contract `Seller`)

export interface SellerView {
  /** Owner snapshot (the registering account). */
  owner: Uint8Array;
  /** agent_wallet snapshot at registration; each tab pays the wallet snapshotted at openTab. */
  wallet: Uint8Array;
  /** Identity provider of the owner's credential. */
  idp: number;
  /** created_at of the owner's credential. */
  createdAt: bigint;
  /** Pinned seller session key. */
  sessionKey: ExternalKeyId;
  policy: SellerPolicy;
  registeredAt: bigint;
  /** Day index (block time / 86_400_000) of `tabsToday`. */
  day: bigint;
  /** New tabs opened on `day`. */
  tabsToday: number;
}

export const sellerView = struct<SellerView>('SellerView', [
  ['owner', accountAddress],
  ['wallet', accountAddress],
  ['idp', u32],
  ['createdAt', timestamp],
  ['sessionKey', externalKeyId],
  ['policy', sellerPolicy],
  ['registeredAt', timestamp],
  ['day', u64],
  ['tabsToday', u32],
]);

export const encodeSellerOfResult = (v: SellerView | null): Uint8Array =>
  encodeWith(option(sellerView), v, 'sellerOf result');
export const decodeSellerOfResult = (b: Uint8Array): SellerView | null =>
  decodeWith(option(sellerView), b, 'sellerOf result');

// ---------------------------------------------------------------------------
// The bound on a tab's limit (contract `openTab`, `raiseLimit` and `seller_exposure`)

/**
 * Whether an open tab counts against a seller's per-seller room on its line: it has the same
 * seller owner or the same seller token (contract `seller_exposure`). Sellers with one owner share
 * the room.
 */
export function countsAgainstSeller(tab: Pick<TabView, 'sellerOwner' | 'sellerToken'>, sellerOwner: Uint8Array, sellerToken: bigint): boolean {
  return bytesEqual(tab.sellerOwner, sellerOwner) || tab.sellerToken === sellerToken;
}

export interface TabLimitInput {
  readonly line: Pick<LineView, 'lineLimit' | 'openTotal' | 'perSellerMax'>;
  /** The seller policy's `max_tab_limit`. */
  readonly policyMax: bigint;
  /**
   * The seller owner the contract compares: the seller record's `owner` (`sellerOf`) at `openTab`,
   * the tab's `seller_owner` at `raiseLimit`.
   */
  readonly sellerOwner: Uint8Array;
  readonly sellerToken: bigint;
  /** `tabOf` of the line's `open_tabs` (ids that read nothing are skipped), without the tab raised. */
  readonly otherTabs: readonly Pick<TabView, 'sellerOwner' | 'sellerToken' | 'limit'>[];
  /** The limit of the tab being raised; 0 (the default) for a new tab. */
  readonly currentLimit?: bigint;
}

/** The parts of the bound on a tab's limit, microCCD. */
export interface TabLimitBounds {
  /** The seller policy's `max_tab_limit`. */
  readonly policyMax: bigint;
  /** The line's `per_seller_max`. */
  readonly perSellerMax: bigint;
  /** `line_limit` less the limits of the line's other open tabs. */
  readonly lineHeadroom: bigint;
  /** Sum of the limits of the other open tabs that count against this seller. */
  readonly exposure: bigint;
  /** `per_seller_max` less `exposure`. */
  readonly perSellerRoom: bigint;
  /** The smallest of the bounds: the highest limit the contract accepts. */
  readonly ceiling: bigint;
}

const subOrZero = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n);

/**
 * The highest limit `openTab` accepts for a new tab, or `raiseLimit` for an open one: at most the
 * policy's `max_tab_limit`, `per_seller_max` and the line's headroom, and `exposure + limit` at most
 * `per_seller_max`. The contract's arithmetic saturates at zero; so does this.
 */
export function tabLimitBounds(i: TabLimitInput): TabLimitBounds {
  const exposure = i.otherTabs.filter((t) => countsAgainstSeller(t, i.sellerOwner, i.sellerToken)).reduce((sum, t) => sum + t.limit, 0n);
  const lineHeadroom = subOrZero(i.line.lineLimit, subOrZero(i.line.openTotal, i.currentLimit ?? 0n));
  const perSellerRoom = subOrZero(i.line.perSellerMax, exposure);
  const ceiling = [i.policyMax, i.line.perSellerMax, lineHeadroom, perSellerRoom].reduce((m, x) => (x < m ? x : m));
  return { policyMax: i.policyMax, perSellerMax: i.line.perSellerMax, lineHeadroom, exposure, perSellerRoom, ceiling };
}

// ---------------------------------------------------------------------------
// standingOf(StandingKey) -> Standing

export interface Standing {
  k: number;
  openLimits: bigint;
  openDefaults: number;
  flagUntil: bigint;
  defaultsTotal: number;
  onTimeCycles: number;
}

/** Field order as listed in spec §3.3. */
export const standing = struct<Standing>('Standing', [
  ['k', u8],
  ['openLimits', amount],
  ['openDefaults', u16],
  ['flagUntil', timestamp],
  ['defaultsTotal', u32],
  ['onTimeCycles', u32],
]);

export const encodeStandingOfParams = (key: StandingKey): Uint8Array => encodeWith(standingKey, key, 'StandingKey');
export const encodeStanding = (s: Standing): Uint8Array => encodeWith(standing, s, 'Standing');
export const decodeStandingOfResult = (b: Uint8Array): Standing => decodeWith(standing, b, 'Standing');

/** A standing key is flagged while `open_defaults > 0 && now < flag_until`. */
export function isFlagged(s: Standing, nowMs: bigint): boolean {
  return s.openDefaults > 0 && nowMs < s.flagUntil;
}

// ---------------------------------------------------------------------------
// capOf(StandingKey, tier: u8) -> Amount

export interface CapOfParams {
  key: StandingKey;
  tier: number;
}

export const capOfParams = struct<CapOfParams>('CapOfParams', [
  ['key', standingKey],
  ['tier', u8],
]);

export const encodeCapOfParams = (p: CapOfParams): Uint8Array => encodeWith(capOfParams, p, 'CapOfParams');
export const decodeCapOfParams = (b: Uint8Array): CapOfParams => decodeWith(capOfParams, b, 'CapOfParams');
export const encodeCapOfResult = (cap: bigint): Uint8Array => encodeWith(amount, cap, 'capOf result');
export const decodeCapOfResult = (b: Uint8Array): bigint => decodeWith(amount, b, 'capOf result');

// ---------------------------------------------------------------------------
// config() -> Config

export const decodeConfigResult = (b: Uint8Array): BureauConfig => decodeConfig(b);
