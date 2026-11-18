/**
 * `tab_bureau` parameters: Config (spec §3.2), P0 entrypoints (§3.6) and the
 * P1/P2/admin entrypoints (§3.7).
 *
 * The spec gives no byte layout for clearFlag, pruneExpired, raiseLimit, setParams,
 * setAllowLists and upgrade; those are the contract's own parameter types in
 * contracts/tab_bureau/src/types.rs. Every parameter is pinned by a Rust golden vector in
 * spec/vectors/contract-types.json (test/contract-types.test.ts).
 */
import type { ContractAddress } from './address.js';
import { CodecError, U64_MAX } from './bytes.js';
import {
  accountAddress,
  agentTokenId,
  amount,
  array3,
  bool,
  contractAddressCodec,
  decodeWith,
  type ExternalKeyId,
  encodeWith,
  externalKeyId,
  type FieldCodec,
  hash,
  moduleRef,
  option,
  publicKeyEd25519,
  signatureEd25519,
  string16,
  bytes16,
  struct,
  u8,
  u16,
  u32,
  u64,
  vec,
} from './codec.js';
import { MAX_REPORT_VOUCHERS } from './constants.js';
import { sha256 } from './crypto.js';
import {
  CloseVoucherV1Codec,
  type CloseVoucherV1,
  ConsentAttestationV1Codec,
  type ConsentAttestationV1,
  LimitV1Codec,
  type LimitV1,
  LineTermsV1Codec,
  type LineTermsV1,
  type SignedVoucher,
  signedVoucher,
  TabAgreementV1Codec,
  type TabAgreementV1,
} from './messages.js';

// ---------------------------------------------------------------------------
// StandingKey ::= (0) AccountAddress | (1) Hash

export type StandingKey =
  | { readonly kind: 'account'; readonly account: Uint8Array }
  | { readonly kind: 'subject'; readonly subjectKey: Uint8Array };

export const standingKey: FieldCodec<StandingKey> = {
  desc: {
    kind: 'enum',
    name: 'StandingKey',
    variants: [
      { tag: 0, name: 'account', payload: accountAddress },
      { tag: 1, name: 'subject', payload: hash },
    ],
  },
  size: 33,
  write: (w, v, what) => {
    if (v?.kind === 'account') {
      w.u8(0);
      accountAddress.write(w, v.account, `${what}.account`);
    } else if (v?.kind === 'subject') {
      w.u8(1);
      hash.write(w, v.subjectKey, `${what}.subjectKey`);
    } else {
      throw new CodecError(`${what} must be a StandingKey`);
    }
  },
  read: (r, what) => {
    const tag = r.u8(`${what} tag`);
    if (tag === 0) return { kind: 'account', account: accountAddress.read(r, `${what}.account`) };
    if (tag === 1) return { kind: 'subject', subjectKey: hash.read(r, `${what}.subjectKey`) };
    throw new CodecError(`${what}: unknown StandingKey tag ${tag}`);
  },
};

/** The standing key of a line: the owner account for T0, the subject key for T1/T2. */
export function standingKeyFor(tier: number, owner: Uint8Array, subjectKey: Uint8Array): StandingKey {
  return tier === 0 ? { kind: 'account', account: owner } : { kind: 'subject', subjectKey };
}

export const encodeStandingKey = (key: StandingKey): Uint8Array => encodeWith(standingKey, key, 'StandingKey');
export const decodeStandingKey = (bytes: Uint8Array): StandingKey => decodeWith(standingKey, bytes, 'StandingKey');

// ---------------------------------------------------------------------------
// §3.2 Config (the `init` parameter and the `config()` view)

export interface BureauConfig {
  genesis: Uint8Array;
  cis8004: ContractAddress;
  /** Pinned CIS-8004 module ref. */
  cis8004Module: Uint8Array;
  cis8: ContractAddress;
  /** Pinned CIS-8 module ref. */
  cis8Module: Uint8Array;
  admin: Uint8Array;
  /** Identity providers accepted in ctx.policies(). */
  allowedIdps: number[];
  attestors: Uint8Array[];
  /** Flagged attestors; their lines are excluded from metrics. */
  ciAttestors: Uint8Array[];
  /** T0, T1, T2 base caps. */
  tierBase: [bigint, bigint, bigint];
  /** Cap ladder ceiling: cap = base * 2^min(k, max_steps). */
  maxSteps: number;
  /** Smallest settlement that can earn a ladder step. */
  minStep: bigint;
  maxLanes: number;
  settleWindowMs: bigint;
  flagTtlMs: bigint;
  /** Per tier; 0 on testnet. */
  minIdentityAgeMs: [bigint, bigint, bigint];
}

export const bureauConfig = struct<BureauConfig>('Config', [
  ['genesis', hash],
  ['cis8004', contractAddressCodec],
  ['cis8004Module', moduleRef],
  ['cis8', contractAddressCodec],
  ['cis8Module', moduleRef],
  ['admin', accountAddress],
  ['allowedIdps', vec(u32, 2)],
  ['attestors', vec(publicKeyEd25519, 2)],
  ['ciAttestors', vec(publicKeyEd25519, 2)],
  ['tierBase', array3(amount)],
  ['maxSteps', u8],
  ['minStep', amount],
  ['maxLanes', u16],
  ['settleWindowMs', u64],
  ['flagTtlMs', u64],
  ['minIdentityAgeMs', array3(u64)],
]);

/** `init` takes Config as its parameter. */
export const encodeInitParams = (config: BureauConfig): Uint8Array => encodeWith(bureauConfig, config, 'Config');
export const decodeConfig = (bytes: Uint8Array): BureauConfig => decodeWith(bureauConfig, bytes, 'Config');

/**
 * `cap = tier_base[tier] * 2^min(k, max_steps)` (spec §3.2, §3.6 openLine), saturating at
 * u64::MAX microCCD exactly like the contract's `cap_for` (what the `capOf` view returns).
 * `tier` must index `tierBase` (the contract rejects other tiers); `k` and `maxSteps` are u8.
 */
export function ladderCap(tierBase: readonly bigint[], maxSteps: number, tier: number, k: number): bigint {
  const base = tierBase[tier];
  if (base === undefined) throw new CodecError(`unknown tier ${tier}`);
  for (const [name, v] of [['k', k], ['maxSteps', maxSteps]] as const) {
    if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new CodecError(`${name} must be a u8, got ${v}`);
  }
  const cap = base * (1n << BigInt(Math.min(k, maxSteps)));
  return cap > U64_MAX ? U64_MAX : cap;
}

// ---------------------------------------------------------------------------
// §3.6 registerSeller

export interface SellerPolicy {
  maxTabLimit: bigint;
  minBuyerTier: number;
  minBuyerK: number;
  minCycleMs: bigint;
  maxCycleMs: bigint;
  maxNewTabsPerDay: number;
  priceScheduleHash: Uint8Array;
  /** Serialized as a u8, 0 or 1 (informational for tab-gate). */
  admitBadgeInvalid: boolean;
}

export const sellerPolicy = struct<SellerPolicy>('SellerPolicy', [
  ['maxTabLimit', amount],
  ['minBuyerTier', u8],
  ['minBuyerK', u8],
  ['minCycleMs', u64],
  ['maxCycleMs', u64],
  ['maxNewTabsPerDay', u32],
  ['priceScheduleHash', hash],
  ['admitBadgeInvalid', bool],
]);

export const encodeSellerPolicy = (p: SellerPolicy): Uint8Array => encodeWith(sellerPolicy, p, 'SellerPolicy');
export const decodeSellerPolicy = (b: Uint8Array): SellerPolicy => decodeWith(sellerPolicy, b, 'SellerPolicy');

/**
 * `SellerRegistered.policy_hash` = H(serialize(SellerPolicy)). The spec names the field but
 * not its preimage; this is what the contract draft hashes.
 */
export const policyHash = (p: SellerPolicy): Uint8Array => sha256(encodeSellerPolicy(p));

export interface RegisterSellerParams {
  sellerToken: bigint;
  sessionKey: ExternalKeyId;
  policy: SellerPolicy;
}

export const registerSellerParams = struct<RegisterSellerParams>('RegisterSellerParams', [
  ['sellerToken', agentTokenId],
  ['sessionKey', externalKeyId],
  ['policy', sellerPolicy],
]);

export const encodeRegisterSellerParams = (p: RegisterSellerParams): Uint8Array =>
  encodeWith(registerSellerParams, p, 'RegisterSellerParams');
export const decodeRegisterSellerParams = (b: Uint8Array): RegisterSellerParams =>
  decodeWith(registerSellerParams, b, 'RegisterSellerParams');

// ---------------------------------------------------------------------------
// §3.6 openLine

export interface OpenLineParams {
  /** LineTermsV1 body (all fields after the tag). */
  terms: LineTermsV1;
  sessionKey: ExternalKeyId;
  /** ConsentAttestationV1 body (all fields after the tag). */
  attestation: ConsentAttestationV1;
  attestorKey: Uint8Array;
  attestationSig: Uint8Array;
}

export const openLineParams = struct<OpenLineParams>('OpenLineParams', [
  ['terms', LineTermsV1Codec.body],
  ['sessionKey', externalKeyId],
  ['attestation', ConsentAttestationV1Codec.body],
  ['attestorKey', publicKeyEd25519],
  ['attestationSig', signatureEd25519],
]);

export const encodeOpenLineParams = (p: OpenLineParams): Uint8Array => encodeWith(openLineParams, p, 'OpenLineParams');
export const decodeOpenLineParams = (b: Uint8Array): OpenLineParams => decodeWith(openLineParams, b, 'OpenLineParams');

// ---------------------------------------------------------------------------
// §3.6 openTab

export interface OpenTabParams {
  /** TabAgreementV1 body. */
  agreement: TabAgreementV1;
  /** By the line's pinned session key. */
  buyerSig: Uint8Array;
  /** By the seller's pinned session key. */
  sellerSig: Uint8Array;
}

export const openTabParams = struct<OpenTabParams>('OpenTabParams', [
  ['agreement', TabAgreementV1Codec.body],
  ['buyerSig', signatureEd25519],
  ['sellerSig', signatureEd25519],
]);

export const encodeOpenTabParams = (p: OpenTabParams): Uint8Array => encodeWith(openTabParams, p, 'OpenTabParams');
export const decodeOpenTabParams = (b: Uint8Array): OpenTabParams => decodeWith(openTabParams, b, 'OpenTabParams');

// ---------------------------------------------------------------------------
// §3.6 settleTab (payable)

export interface SettleTabParams {
  /** CloseVoucherV1 body. */
  close: CloseVoucherV1;
  buyerSig: Uint8Array;
  /** CloseAckV1 signature by the seller key, or null. */
  ackSig: Uint8Array | null;
}

export const settleTabParams = struct<SettleTabParams>('SettleTabParams', [
  ['close', CloseVoucherV1Codec.body],
  ['buyerSig', signatureEd25519],
  ['ackSig', option(signatureEd25519)],
]);

export const encodeSettleTabParams = (p: SettleTabParams): Uint8Array =>
  encodeWith(settleTabParams, p, 'SettleTabParams');
export const decodeSettleTabParams = (b: Uint8Array): SettleTabParams =>
  decodeWith(settleTabParams, b, 'SettleTabParams');

// ---------------------------------------------------------------------------
// §3.6 reportDefault

export interface ReportDefaultParams {
  tabId: bigint;
  cycle: number;
  /** At most 16, one per lane, increasing lanes. */
  vouchers: SignedVoucher[];
  /** ReportV1 signature by the seller key, or null when the seller owner or wallet sends it. */
  reportSig: Uint8Array | null;
}

export const reportDefaultParams = struct<ReportDefaultParams>('ReportDefaultParams', [
  ['tabId', u64],
  ['cycle', u32],
  ['vouchers', vec(signedVoucher, 2, MAX_REPORT_VOUCHERS)],
  ['reportSig', option(signatureEd25519)],
]);

export const encodeReportDefaultParams = (p: ReportDefaultParams): Uint8Array =>
  encodeWith(reportDefaultParams, p, 'ReportDefaultParams');
export const decodeReportDefaultParams = (b: Uint8Array): ReportDefaultParams =>
  decodeWith(reportDefaultParams, b, 'ReportDefaultParams');

// ---------------------------------------------------------------------------
// §3.7 P1: closeTab(tab_id), closeLine(line_id), clearFlag, pruneExpired

/** closeTab(tab_id: u64) */
export const encodeCloseTabParams = (tabId: bigint): Uint8Array => encodeWith(u64, tabId, 'tab_id');
/** closeLine(line_id: u64) */
export const encodeCloseLineParams = (lineId: bigint): Uint8Array => encodeWith(u64, lineId, 'line_id');
/** The u64 id parameter of closeTab, closeLine, lineOf, tabOf and sellerOf. */
export const decodeIdParams = (b: Uint8Array): bigint => decodeWith(u64, b, 'id');

/**
 * clearFlag(StandingKey, evidence_hash) by the admin; logs FlagCleared(evidence_hash). The flag
 * expires at once (flag_until = now); a Defaulted tab stays Defaulted (see resolveDefault).
 */
export interface ClearFlagParams {
  key: StandingKey;
  evidenceHash: Uint8Array;
}

export const clearFlagParams = struct<ClearFlagParams>('ClearFlagParams', [
  ['key', standingKey],
  ['evidenceHash', hash],
]);

export const encodeClearFlagParams = (p: ClearFlagParams): Uint8Array =>
  encodeWith(clearFlagParams, p, 'ClearFlagParams');
export const decodeClearFlagParams = (b: Uint8Array): ClearFlagParams =>
  decodeWith(clearFlagParams, b, 'ClearFlagParams');

/**
 * Not in the spec: resolveDefault(tab_id, evidence_hash) by the admin after human review (the
 * contract's `ResolveDefaultParams`). A Defaulted tab returns to Active without payment and its
 * standing key's open_defaults drops by one; logs DefaultCured(tab_id) then
 * FlagCleared(evidence_hash).
 */
export interface ResolveDefaultParams {
  tabId: bigint;
  evidenceHash: Uint8Array;
}

export const resolveDefaultParams = struct<ResolveDefaultParams>('ResolveDefaultParams', [
  ['tabId', u64],
  ['evidenceHash', hash],
]);

export const encodeResolveDefaultParams = (p: ResolveDefaultParams): Uint8Array =>
  encodeWith(resolveDefaultParams, p, 'ResolveDefaultParams');
export const decodeResolveDefaultParams = (b: Uint8Array): ResolveDefaultParams =>
  decodeWith(resolveDefaultParams, b, 'ResolveDefaultParams');

/** pruneExpired(Vec<StandingKey>) with a u16 count (the contract's `PruneParams { keys }`). */
export const pruneExpiredParams = vec(standingKey, 2);
export const encodePruneExpiredParams = (keys: StandingKey[]): Uint8Array =>
  encodeWith(pruneExpiredParams, keys, 'pruneExpired');
export const decodePruneExpiredParams = (b: Uint8Array): StandingKey[] =>
  decodeWith(pruneExpiredParams, b, 'pruneExpired');

// ---------------------------------------------------------------------------
// §3.7 P2: raiseLimit(tab_id, LimitV1 body, seller_sig)

/**
 * The arguments in the order the spec lists them (the contract's `RaiseLimitParams`). LimitV1
 * also carries tab_id; the contract rejects a mismatch with WrongDomain.
 */
export interface RaiseLimitParams {
  tabId: bigint;
  /** LimitV1 body. */
  limit: LimitV1;
  sellerSig: Uint8Array;
}

export const raiseLimitParams = struct<RaiseLimitParams>('RaiseLimitParams', [
  ['tabId', u64],
  ['limit', LimitV1Codec.body],
  ['sellerSig', signatureEd25519],
]);

export const encodeRaiseLimitParams = (p: RaiseLimitParams): Uint8Array =>
  encodeWith(raiseLimitParams, p, 'RaiseLimitParams');
export const decodeRaiseLimitParams = (b: Uint8Array): RaiseLimitParams =>
  decodeWith(raiseLimitParams, b, 'RaiseLimitParams');

// ---------------------------------------------------------------------------
// §3.7 admin: setParams, setAllowLists, repinRegistry, upgrade

/**
 * Not in the spec: every numeric Config field in Config order, then the admin (the contract's
 * `SetParamsParams`). settle_window_ms must be 1 minute to 7 days and flag_ttl_ms 1 minute to
 * 366 days (CycleOutOfRange otherwise); open tabs keep the settle window they were opened with.
 * An `admin` other than the current one is only proposed: that account takes over when it calls
 * acceptAdmin (no parameter). Naming the current admin withdraws a pending proposal.
 */
export interface SetParamsParams {
  tierBase: [bigint, bigint, bigint];
  maxSteps: number;
  minStep: bigint;
  maxLanes: number;
  settleWindowMs: bigint;
  flagTtlMs: bigint;
  minIdentityAgeMs: [bigint, bigint, bigint];
  admin: Uint8Array;
}

export const setParamsParams = struct<SetParamsParams>('SetParamsParams', [
  ['tierBase', array3(amount)],
  ['maxSteps', u8],
  ['minStep', amount],
  ['maxLanes', u16],
  ['settleWindowMs', u64],
  ['flagTtlMs', u64],
  ['minIdentityAgeMs', array3(u64)],
  ['admin', accountAddress],
]);

export const encodeSetParamsParams = (p: SetParamsParams): Uint8Array =>
  encodeWith(setParamsParams, p, 'SetParamsParams');
export const decodeSetParamsParams = (b: Uint8Array): SetParamsParams =>
  decodeWith(setParamsParams, b, 'SetParamsParams');

/** Not in the spec: the three allow-lists of Config, in Config order (the contract's `SetAllowListsParams`). */
export interface SetAllowListsParams {
  allowedIdps: number[];
  attestors: Uint8Array[];
  ciAttestors: Uint8Array[];
}

export const setAllowListsParams = struct<SetAllowListsParams>('SetAllowListsParams', [
  ['allowedIdps', vec(u32, 2)],
  ['attestors', vec(publicKeyEd25519, 2)],
  ['ciAttestors', vec(publicKeyEd25519, 2)],
]);

export const encodeSetAllowListsParams = (p: SetAllowListsParams): Uint8Array =>
  encodeWith(setAllowListsParams, p, 'SetAllowListsParams');
export const decodeSetAllowListsParams = (b: Uint8Array): SetAllowListsParams =>
  decodeWith(setAllowListsParams, b, 'SetAllowListsParams');

/** repinRegistry(cis8004_module, cis8_module) (the contract's `RepinParams`). */
export interface RepinRegistryParams {
  cis8004Module: Uint8Array;
  cis8Module: Uint8Array;
}

export const repinRegistryParams = struct<RepinRegistryParams>('RepinRegistryParams', [
  ['cis8004Module', moduleRef],
  ['cis8Module', moduleRef],
]);

export const encodeRepinRegistryParams = (p: RepinRegistryParams): Uint8Array =>
  encodeWith(repinRegistryParams, p, 'RepinRegistryParams');
export const decodeRepinRegistryParams = (b: Uint8Array): RepinRegistryParams =>
  decodeWith(repinRegistryParams, b, 'RepinRegistryParams');

/** concordium-std `MAX_FUNC_NAME_SIZE`: an entrypoint name has fewer bytes than this. */
export const MAX_ENTRYPOINT_NAME_BYTES = 100;
const ENTRYPOINT_NAME_RE = /^[\x21-\x7e]*$/;

function checkEntrypointName(name: string, what: string): void {
  if (typeof name !== 'string') throw new CodecError(`${what} must be a string`);
  if (name.length >= MAX_ENTRYPOINT_NAME_BYTES) {
    throw new CodecError(`${what}: entrypoint names have fewer than ${MAX_ENTRYPOINT_NAME_BYTES} bytes`);
  }
  if (!ENTRYPOINT_NAME_RE.test(name)) {
    throw new CodecError(`${what}: entrypoint names are ASCII letters, digits and punctuation only`);
  }
}

/**
 * concordium-std `OwnedEntrypointName`: a u16 byte length, then the name. Deserializing one
 * checks the name (fewer than 100 bytes, ASCII alphanumerics and punctuation only), so an
 * invalid name makes the whole parameter fail to parse; this codec refuses it up front.
 */
export const entrypointName: FieldCodec<string> = {
  desc: string16.desc,
  size: null,
  write: (w, v, what) => {
    checkEntrypointName(v, what);
    string16.write(w, v, what);
  },
  read: (r, what) => {
    const v = string16.read(r, what);
    checkEntrypointName(v, what);
    return v;
  },
};

/**
 * upgrade: the concordium-std `UpgradeParams` convention (also used by CIS-8004 and CIS-8):
 * module ref, then Option<(OwnedEntrypointName, OwnedParameter)>, both with u16 lengths.
 */
export interface UpgradeParams {
  module: Uint8Array;
  /** An entrypoint of the upgraded instance to call right after the upgrade, or null. */
  migrate: { entrypoint: string; parameter: Uint8Array } | null;
}

export const upgradeParams = struct<UpgradeParams>('UpgradeParams', [
  ['module', moduleRef],
  [
    'migrate',
    option(
      struct<{ entrypoint: string; parameter: Uint8Array }>('Migrate', [
        ['entrypoint', entrypointName],
        ['parameter', bytes16],
      ]),
    ),
  ],
]);

export const encodeUpgradeParams = (p: UpgradeParams): Uint8Array => encodeWith(upgradeParams, p, 'UpgradeParams');
export const decodeUpgradeParams = (b: Uint8Array): UpgradeParams => decodeWith(upgradeParams, b, 'UpgradeParams');

/** Receive-function names, `tab_bureau.<entrypoint>`. */
export const BUREAU_ENTRYPOINTS = Object.freeze({
  registerSeller: 'registerSeller',
  openLine: 'openLine',
  openTab: 'openTab',
  settleTab: 'settleTab',
  reportDefault: 'reportDefault',
  closeTab: 'closeTab',
  closeLine: 'closeLine',
  clearFlag: 'clearFlag',
  resolveDefault: 'resolveDefault',
  pruneExpired: 'pruneExpired',
  raiseLimit: 'raiseLimit',
  setParams: 'setParams',
  /** Takes no parameter: the account proposed by setParams accepts the admin role. */
  acceptAdmin: 'acceptAdmin',
  setAllowLists: 'setAllowLists',
  repinRegistry: 'repinRegistry',
  upgrade: 'upgrade',
  checkSpend: 'check_spend',
  lineOf: 'lineOf',
  tabOf: 'tabOf',
  sellerOf: 'sellerOf',
  standingOf: 'standingOf',
  capOf: 'capOf',
  config: 'config',
} as const);

