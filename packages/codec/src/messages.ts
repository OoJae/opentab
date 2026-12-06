/**
 * Signed messages, spec §2. Each message is `domain tag ‖ fields`, signed with
 * ed25519 directly (no extra prefix) and hashed with SHA-256. The messages a buyer
 * session key signs (TabAgreementV1, VoucherV1, CloseVoucherV1) also verify under the
 * line's pinned key id with `verifySession`, which takes an EVM key too (spec §2.0).
 *
 * Fixed sizes (tag + body):
 *   LineTermsV1 184, ConsentAttestationV1 267, TabAgreementV1 249, VoucherV1 172,
 *   ReceiptV1 172, CloseVoucherV1 94 + 50 × lanes, CloseAckV1 120, ReportV1 117, LimitV1 96.
 */
import type { ContractAddress } from './address.js';
import { concatBytes, utf8, Writer } from './bytes.js';
import {
  accountAddress,
  agentTokenId,
  amount,
  contractAddressCodec,
  defineMessage,
  type ExternalKeyId,
  encodeExternalKeyId,
  hash,
  type MessageCodec,
  signatureEd25519,
  struct,
  timestamp,
  u8,
  u16,
  u32,
  u64,
  vec,
} from './codec.js';
import { DOMAIN_TAGS } from './constants.js';
import { sha256 } from './crypto.js';
import { defineSessionMessage, type SessionMessageCodec } from './session.js';

/** 32 zero bytes: `prev_receipt_hash` when `seq = 1`, `subject_key` for T0. */
export function zeroHash(): Uint8Array {
  return new Uint8Array(32);
}

// ---------------------------------------------------------------------------
// §2.1 LineTermsV1

export interface LineTermsV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  buyerToken: bigint;
  owner: Uint8Array;
  /** H(serialize(ExternalKeyId of the buyer session key)), see {@link sessionKeyHash}. */
  sessionKeyHash: Uint8Array;
  lineLimit: bigint;
  perSellerMax: bigint;
  maxCycleMs: bigint;
  validUntil: bigint;
  nonce: bigint;
  /** openLine must land before this. */
  expiry: bigint;
}

export const LineTermsV1Codec: MessageCodec<LineTermsV1> = defineMessage<LineTermsV1>(
  'LineTermsV1',
  DOMAIN_TAGS.lineTerms,
  [
    ['genesis', hash],
    ['bureau', contractAddressCodec],
    ['buyerToken', agentTokenId],
    ['owner', accountAddress],
    ['sessionKeyHash', hash],
    ['lineLimit', amount],
    ['perSellerMax', amount],
    ['maxCycleMs', u64],
    ['validUntil', timestamp],
    ['nonce', u64],
    ['expiry', timestamp],
  ],
);

// ---------------------------------------------------------------------------
// §2.2 ConsentAttestationV1

export interface ConsentAttestationV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  owner: Uint8Array;
  termsHash: Uint8Array;
  /** Transaction hash of the CCDVRA anchor. */
  vraTx: Uint8Array;
  /** Transaction hash of the CCDVAA anchor. */
  vaaTx: Uint8Array;
  /** H(JCS of the requested statements), see {@link statementsHash} in handshake.ts. */
  statementsHash: Uint8Array;
  /** 0 = T0, 1 = T1, 2 = T2. */
  tier: number;
  /** HMAC subject key for T1/T2; 32 zero bytes for T0. */
  subjectKey: Uint8Array;
  validUntil: bigint;
}

export const ConsentAttestationV1Codec: MessageCodec<ConsentAttestationV1> = defineMessage<ConsentAttestationV1>(
  'ConsentAttestationV1',
  DOMAIN_TAGS.consent,
  [
    ['genesis', hash],
    ['bureau', contractAddressCodec],
    ['owner', accountAddress],
    ['termsHash', hash],
    ['vraTx', hash],
    ['vaaTx', hash],
    ['statementsHash', hash],
    ['tier', u8],
    ['subjectKey', hash],
    ['validUntil', timestamp],
  ],
);

// ---------------------------------------------------------------------------
// §2.3 TabAgreementV1

export interface TabAgreementV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  lineId: bigint;
  sellerToken: bigint;
  /** Must equal the seller's snapshot wallet. */
  sellerWallet: Uint8Array;
  limit: bigint;
  cycleMs: bigint;
  graceMs: bigint;
  /** 1..=16 */
  maxLanes: number;
  priceScheduleHash: Uint8Array;
  /** H(seller terms document). */
  termsHash: Uint8Array;
  /** Transcript hash from the handshake (spec §5). */
  handshakeHash: Uint8Array;
  nonce: bigint;
  expiry: bigint;
}

export const TabAgreementV1Codec: SessionMessageCodec<TabAgreementV1> = defineSessionMessage<TabAgreementV1>(
  'TabAgreementV1',
  DOMAIN_TAGS.tabAgreement,
  [
    ['genesis', hash],
    ['bureau', contractAddressCodec],
    ['lineId', u64],
    ['sellerToken', agentTokenId],
    ['sellerWallet', accountAddress],
    ['limit', amount],
    ['cycleMs', u64],
    ['graceMs', u64],
    ['maxLanes', u16],
    ['priceScheduleHash', hash],
    ['termsHash', hash],
    ['handshakeHash', hash],
    ['nonce', u64],
    ['expiry', timestamp],
  ],
);

// ---------------------------------------------------------------------------
// §2.4 VoucherV1

export interface VoucherV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  tabId: bigint;
  /** 0 <= lane < max_lanes */
  lane: number;
  /** 1, 2, 3, ... per lane */
  seq: bigint;
  /** Lane total charged by receipts 1..seq-1, as the buyer accepts it. */
  ackedCumulative: bigint;
  /** The most this call may charge. */
  maxPrice: bigint;
  /** H(method ‖ " " ‖ path-and-query ‖ "\n" ‖ body), see {@link requestHash}. */
  requestHash: Uint8Array;
  /** H(ReceiptV1 for seq-1); 32 zero bytes when seq = 1. */
  prevReceiptHash: Uint8Array;
  issuedAt: bigint;
}

export const VoucherV1Codec: SessionMessageCodec<VoucherV1> = defineSessionMessage<VoucherV1>('VoucherV1', DOMAIN_TAGS.voucher, [
  ['genesis', hash],
  ['bureau', contractAddressCodec],
  ['tabId', u64],
  ['lane', u16],
  ['seq', u64],
  ['ackedCumulative', amount],
  ['maxPrice', amount],
  ['requestHash', hash],
  ['prevReceiptHash', hash],
  ['issuedAt', timestamp],
]);

// ---------------------------------------------------------------------------
// §2.5 ReceiptV1

export interface ReceiptV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  tabId: bigint;
  lane: number;
  seq: bigint;
  /** commitment_id of the voucher this answers. */
  voucherHash: Uint8Array;
  /** H(response body). */
  responseHash: Uint8Array;
  /** <= the voucher's max_price */
  charged: bigint;
  /** The voucher's acked_cumulative + charged. */
  chargedCumulative: bigint;
  issuedAt: bigint;
}

export const ReceiptV1Codec: MessageCodec<ReceiptV1> = defineMessage<ReceiptV1>('ReceiptV1', DOMAIN_TAGS.receipt, [
  ['genesis', hash],
  ['bureau', contractAddressCodec],
  ['tabId', u64],
  ['lane', u16],
  ['seq', u64],
  ['voucherHash', hash],
  ['responseHash', hash],
  ['charged', amount],
  ['chargedCumulative', amount],
  ['issuedAt', timestamp],
]);

// ---------------------------------------------------------------------------
// §2.6 CloseVoucherV1

export interface LaneState {
  lane: number;
  /** Highest receipted seq on this lane. */
  seq: bigint;
  /** That receipt's charged_cumulative. */
  chargedCumulative: bigint;
  lastReceiptHash: Uint8Array;
}

export const laneState = struct<LaneState>('LaneState', [
  ['lane', u16],
  ['seq', u64],
  ['chargedCumulative', amount],
  ['lastReceiptHash', hash],
]);

export interface CloseVoucherV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  tabId: bigint;
  cycle: number;
  /** Strictly increasing lane numbers; serialized as `lane_count: u16` then the lanes. */
  lanes: LaneState[];
  /** Sum of charged_cumulative over all lanes ever used. */
  total: bigint;
  issuedAt: bigint;
}

export const CloseVoucherV1Codec: SessionMessageCodec<CloseVoucherV1> = defineSessionMessage<CloseVoucherV1>(
  'CloseVoucherV1',
  DOMAIN_TAGS.close,
  [
    ['genesis', hash],
    ['bureau', contractAddressCodec],
    ['tabId', u64],
    ['cycle', u32],
    ['lanes', vec(laneState, 2)],
    ['total', amount],
    ['issuedAt', timestamp],
  ],
);

// ---------------------------------------------------------------------------
// §2.7 CloseAckV1

export interface CloseAckV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  tabId: bigint;
  cycle: number;
  /** H(CloseVoucherV1). */
  closeHash: Uint8Array;
  issuedAt: bigint;
}

export const CloseAckV1Codec: MessageCodec<CloseAckV1> = defineMessage<CloseAckV1>('CloseAckV1', DOMAIN_TAGS.closeAck, [
  ['genesis', hash],
  ['bureau', contractAddressCodec],
  ['tabId', u64],
  ['cycle', u32],
  ['closeHash', hash],
  ['issuedAt', timestamp],
]);

// ---------------------------------------------------------------------------
// §2.8 ReportV1

export interface ReportV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  tabId: bigint;
  cycle: number;
  /** H(serialized vouchers exactly as in ReportDefaultParams), see {@link vouchersHash}. */
  vouchersHash: Uint8Array;
  issuedAt: bigint;
}

export const ReportV1Codec: MessageCodec<ReportV1> = defineMessage<ReportV1>('ReportV1', DOMAIN_TAGS.report, [
  ['genesis', hash],
  ['bureau', contractAddressCodec],
  ['tabId', u64],
  ['cycle', u32],
  ['vouchersHash', hash],
  ['issuedAt', timestamp],
]);

// ---------------------------------------------------------------------------
// §2.9 LimitV1 (P2)

export interface LimitV1 {
  genesis: Uint8Array;
  bureau: ContractAddress;
  tabId: bigint;
  newLimit: bigint;
  nonce: bigint;
  expiry: bigint;
}

export const LimitV1Codec: MessageCodec<LimitV1> = defineMessage<LimitV1>('LimitV1', DOMAIN_TAGS.limit, [
  ['genesis', hash],
  ['bureau', contractAddressCodec],
  ['tabId', u64],
  ['newLimit', amount],
  ['nonce', u64],
  ['expiry', timestamp],
]);

/** Every §2 message codec, keyed by message name. */
export const MESSAGE_CODECS = Object.freeze({
  LineTermsV1: LineTermsV1Codec,
  ConsentAttestationV1: ConsentAttestationV1Codec,
  TabAgreementV1: TabAgreementV1Codec,
  VoucherV1: VoucherV1Codec,
  ReceiptV1: ReceiptV1Codec,
  CloseVoucherV1: CloseVoucherV1Codec,
  CloseAckV1: CloseAckV1Codec,
  ReportV1: ReportV1Codec,
  LimitV1: LimitV1Codec,
});
export type MessageName = keyof typeof MESSAGE_CODECS;

// ---------------------------------------------------------------------------
// Plain function API

export const encodeLineTermsV1 = (v: LineTermsV1): Uint8Array => LineTermsV1Codec.encode(v);
export const decodeLineTermsV1 = (b: Uint8Array): LineTermsV1 => LineTermsV1Codec.decode(b);
/** `terms_hash = H(LineTermsV1)`; its hex is the V1 proof's contextString. */
export const termsHash = (v: LineTermsV1): Uint8Array => LineTermsV1Codec.hash(v);

export const encodeConsentAttestationV1 = (v: ConsentAttestationV1): Uint8Array => ConsentAttestationV1Codec.encode(v);
export const decodeConsentAttestationV1 = (b: Uint8Array): ConsentAttestationV1 => ConsentAttestationV1Codec.decode(b);
export const attestationHash = (v: ConsentAttestationV1): Uint8Array => ConsentAttestationV1Codec.hash(v);

export const encodeTabAgreementV1 = (v: TabAgreementV1): Uint8Array => TabAgreementV1Codec.encode(v);
export const decodeTabAgreementV1 = (b: Uint8Array): TabAgreementV1 => TabAgreementV1Codec.decode(b);
/** The agreement hash that `openTab` records in `used_agreements`. */
export const agreementHash = (v: TabAgreementV1): Uint8Array => TabAgreementV1Codec.hash(v);

export const encodeVoucherV1 = (v: VoucherV1): Uint8Array => VoucherV1Codec.encode(v);
export const decodeVoucherV1 = (b: Uint8Array): VoucherV1 => VoucherV1Codec.decode(b);
/** `commitment_id = H(VoucherV1)`. */
export const commitmentId = (v: VoucherV1): Uint8Array => VoucherV1Codec.hash(v);

export const encodeReceiptV1 = (v: ReceiptV1): Uint8Array => ReceiptV1Codec.encode(v);
export const decodeReceiptV1 = (b: Uint8Array): ReceiptV1 => ReceiptV1Codec.decode(b);
/** H(ReceiptV1): the next voucher's `prev_receipt_hash` and a lane's `last_receipt_hash`. */
export const receiptHash = (v: ReceiptV1): Uint8Array => ReceiptV1Codec.hash(v);

export const encodeCloseVoucherV1 = (v: CloseVoucherV1): Uint8Array => CloseVoucherV1Codec.encode(v);
export const decodeCloseVoucherV1 = (b: Uint8Array): CloseVoucherV1 => CloseVoucherV1Codec.decode(b);
/** `close_hash = H(CloseVoucherV1)`. */
export const closeHash = (v: CloseVoucherV1): Uint8Array => CloseVoucherV1Codec.hash(v);

export const encodeCloseAckV1 = (v: CloseAckV1): Uint8Array => CloseAckV1Codec.encode(v);
export const decodeCloseAckV1 = (b: Uint8Array): CloseAckV1 => CloseAckV1Codec.decode(b);

export const encodeReportV1 = (v: ReportV1): Uint8Array => ReportV1Codec.encode(v);
export const decodeReportV1 = (b: Uint8Array): ReportV1 => ReportV1Codec.decode(b);

export const encodeLimitV1 = (v: LimitV1): Uint8Array => LimitV1Codec.encode(v);
export const decodeLimitV1 = (b: Uint8Array): LimitV1 => LimitV1Codec.decode(b);

// ---------------------------------------------------------------------------
// Hash helpers

/** `session_key_hash = H(serialize(ExternalKeyId))`. */
export function sessionKeyHash(key: ExternalKeyId): Uint8Array {
  return sha256(encodeExternalKeyId(key));
}

/**
 * `request_hash = H(method ‖ " " ‖ path-and-query ‖ "\n" ‖ body)`. The method and the
 * path-and-query are hashed exactly as given (UTF-8, no normalisation); an absent
 * body is the empty byte string.
 */
export function requestHash(method: string, pathAndQuery: string, body: Uint8Array | string = new Uint8Array()): Uint8Array {
  const bodyBytes = typeof body === 'string' ? utf8(body) : body;
  return sha256(utf8(method), utf8(' '), utf8(pathAndQuery), utf8('\n'), bodyBytes);
}

/** `response_hash = H(response body)`. */
export function responseHash(body: Uint8Array | string): Uint8Array {
  return sha256(typeof body === 'string' ? utf8(body) : body);
}

/**
 * `LineOpened.commitment = H(terms_hash ‖ attestation hash)`. An unkeyed hash: anyone holding the
 * `openLine` parameter (public on chain) recomputes it, so it hides nothing that transaction shows.
 */
export function lineCommitment(termsHashBytes: Uint8Array, attestationHashBytes: Uint8Array): Uint8Array {
  return sha256(concatBytes(termsHashBytes, attestationHashBytes));
}

// ---------------------------------------------------------------------------
// SignedVoucher and the report evidence (shared by ReportDefaultParams and ReportV1)

/** `SignedVoucher ::= voucher: VoucherV1 body, sig: SessionSignature` (64 bytes, in the pinned key's scheme). */
export interface SignedVoucher {
  voucher: VoucherV1;
  sig: Uint8Array;
}

export const signedVoucher = struct<SignedVoucher>('SignedVoucher', [
  ['voucher', VoucherV1Codec.body],
  ['sig', signatureEd25519],
]);

/** `vouchers: Vec<SignedVoucher>` with a u16 count, at most 16 entries. */
export const signedVoucherVec = vec(signedVoucher, 2, 16);

/** The `vouchers` field of ReportDefaultParams, serialized: u16 count, then each body ‖ sig. */
export function encodeSignedVouchers(vouchers: SignedVoucher[]): Uint8Array {
  const w = new Writer();
  signedVoucherVec.write(w, vouchers, 'vouchers');
  return w.toBytes();
}

/**
 * `vouchers_hash` (ReportV1) and `DefaultReported.evidence_hash`:
 * H(serialized vouchers exactly as in ReportDefaultParams), i.e. including the u16 count.
 */
export function vouchersHash(vouchers: SignedVoucher[]): Uint8Array {
  return sha256(encodeSignedVouchers(vouchers));
}

// ---------------------------------------------------------------------------
// Messages the contract rebuilds from a bare signature

/** End of cycle `cycle` (0-based): `opened_at + (cycle + 1) * cycle_ms` (spec §2.8, §3.7). */
export function cycleEnd(openedAt: bigint, cycle: number, cycleMs: bigint): bigint {
  return openedAt + BigInt(cycle + 1) * cycleMs;
}

/**
 * The CloseAckV1 a seller signs for `close`. `settleTab` carries only `ack_sig`, so the
 * contract rebuilds the ack from the close (spec §2.7): same domain, tab and cycle,
 * `close_hash = H(CloseVoucherV1)` and `issued_at` = the close's `issued_at`.
 */
export function closeAckFor(close: CloseVoucherV1): CloseAckV1 {
  return {
    genesis: close.genesis,
    bureau: close.bureau,
    tabId: close.tabId,
    cycle: close.cycle,
    closeHash: CloseVoucherV1Codec.hash(close),
    issuedAt: close.issuedAt,
  };
}

export interface ReportForInput {
  genesis: Uint8Array;
  bureau: ContractAddress;
  tabId: bigint;
  cycle: number;
  /** Exactly the vouchers of the ReportDefaultParams. */
  vouchers: SignedVoucher[];
  /** The tab's `opened_at` and `cycle_ms` (from tabOf). */
  openedAt: bigint;
  cycleMs: bigint;
}

/**
 * The ReportV1 a seller signs so a relay can submit `reportDefault`. The contract rebuilds it
 * (spec §2.8) with `vouchers_hash` = H(serialized vouchers) and `issued_at` = the end of `cycle`.
 */
export function reportFor(input: ReportForInput): ReportV1 {
  return {
    genesis: input.genesis,
    bureau: input.bureau,
    tabId: input.tabId,
    cycle: input.cycle,
    vouchersHash: vouchersHash(input.vouchers),
    issuedAt: cycleEnd(input.openedAt, input.cycle, input.cycleMs),
  };
}
