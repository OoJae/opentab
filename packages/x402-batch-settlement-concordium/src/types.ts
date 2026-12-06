/**
 * Wire shapes of the binding (spec/scheme_batch_settlement_concordium.md): the requirement's
 * `extra`, the voucher and redemption payloads, the receipt carried by `PAYMENT-RESPONSE` and the
 * corrective lane snapshot of a `lane_out_of_sync` 402. Everything a counterparty sends is parsed
 * strictly; the byte formats themselves are @opentab/codec's.
 */
import { type ContractAddress, contractAddressEqual, MAX_LANES } from '@opentab/codec';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { z } from 'zod';
import { BATCH_SETTLEMENT, CCD_ASSET, CCD_TAB_BINDING, REDEEM_PAYLOAD_TYPE } from './constants.js';

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = (1n << 64n) - 1n;

/** A u64 decimal string (no sign, no leading zeros), as every amount and id on the x402 wire. */
export const u64String = z
  .string()
  .regex(U64_RE, 'a u64 decimal string')
  .transform((s) => BigInt(s))
  .refine((v) => v <= U64_MAX, 'out of u64 range');

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`), `${bytes} bytes of lowercase hex`);

function issues(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

/** Thrown for a requirement or payload this binding cannot use. */
export class BindingError extends Error {
  override readonly name = 'BindingError';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const batchExtraSchema = z
  .object({
    binding: z.literal(CCD_TAB_BINDING),
    bureau: z.object({ index: u64String, subindex: u64String }).strict(),
    sellerToken: u64String,
    termsUrl: z.string().min(1).max(2048),
    maxPricePerCall: u64String,
  })
  // A corrective 402 adds `corrective`; other additive keys are ignored.
  .loose();

/** The ccd-tab/v1 `extra` of a `batch-settlement` requirement. */
export interface BatchExtra {
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  readonly termsUrl: string;
  readonly maxPricePerCall: bigint;
}

/** A validated `batch-settlement` requirement of this binding. */
export interface BatchOffer extends BatchExtra {
  readonly network: string;
  /** `amount`: the most one call may charge (the voucher's `max_price`). */
  readonly amount: bigint;
  readonly payTo: string;
}

/**
 * Checks that `requirements` is a ccd-tab/v1 `batch-settlement` requirement on `network` naming
 * `bureau`, and returns its fields. Throws {@link BindingError}.
 */
export function parseBatchRequirement(requirements: Pick<PaymentRequirements, 'scheme' | 'network' | 'asset' | 'amount' | 'payTo' | 'extra'>, network: string, bureau: ContractAddress): BatchOffer {
  if (requirements.scheme !== BATCH_SETTLEMENT) {
    throw new BindingError('unsupported_scheme', `scheme ${JSON.stringify(requirements.scheme)} is not ${BATCH_SETTLEMENT}`);
  }
  if (requirements.network !== network) throw new BindingError('wrong_network', `network ${requirements.network} is not ${network}`);
  if (requirements.asset !== CCD_ASSET) throw new BindingError('wrong_asset', `ccd-tab/v1 settles native CCD, not ${requirements.asset}`);
  const amount = u64String.safeParse(requirements.amount);
  if (!amount.success) throw new BindingError('invalid_amount', `amount: ${issues(amount.error)}`);
  const extra = batchExtraSchema.safeParse(requirements.extra);
  if (!extra.success) throw new BindingError('invalid_extra', `extra: ${issues(extra.error)}`);
  const e = extra.data;
  const named: ContractAddress = { index: e.bureau.index, subindex: e.bureau.subindex };
  if (!contractAddressEqual(named, bureau)) throw new BindingError('wrong_bureau', 'the requirement names another tab_bureau instance');
  if (amount.data > e.maxPricePerCall) throw new BindingError('invalid_amount', 'amount exceeds extra.maxPricePerCall');
  return {
    network: requirements.network,
    amount: amount.data,
    payTo: requirements.payTo,
    bureau: named,
    sellerToken: e.sellerToken,
    termsUrl: e.termsUrl,
    maxPricePerCall: e.maxPricePerCall,
  };
}

/** The `payload` of a voucher payment, exactly as @opentab/client's PAYMENT-SIGNATURE carries it. */
export interface VoucherPayload {
  /** u64 decimal. */
  readonly tabId: string;
  readonly lane: number;
  /** hex(VoucherV1) */
  readonly voucher: string;
  /** hex(64-byte signature by the line's pinned session key, in its scheme: ed25519, or EIP-191 `r‖s` for an EVM key; spec §2.0) */
  readonly sig: string;
}

/** The `payload` of a redemption: a buyer-signed sponsored `tab_bureau.settleTab` (facilitator API.md, /redeem). */
export interface RedeemPayload {
  readonly type: typeof REDEEM_PAYLOAD_TYPE;
  /** u64 decimal. */
  readonly tabId: string;
  /** Lowercase hex of web-sdk 12 `AccountTransactionV1.serialize` (sender signature only). */
  readonly transaction: string;
}

/** Largest redemption transaction accepted (the facilitator's 8 KiB, as hex). */
export const MAX_REDEEM_TRANSACTION_HEX = 16 * 1024;

const redeemPayloadSchema = z
  .object({
    type: z.literal(REDEEM_PAYLOAD_TYPE),
    tabId: u64String,
    transaction: z.string().max(MAX_REDEEM_TRANSACTION_HEX).regex(/^(?:[0-9a-f]{2})+$/, 'lowercase hex'),
  })
  .strict();

/** True when `payload` claims to be a redemption (it may still be malformed). */
export function isRedeemPayload(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && (payload as { type?: unknown }).type === REDEEM_PAYLOAD_TYPE;
}

export function parseRedeemPayload(payload: unknown): { tabId: bigint; transaction: string } {
  const parsed = redeemPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new BindingError('invalid_redeem_payload', issues(parsed.error));
  return { tabId: parsed.data.tabId, transaction: parsed.data.transaction };
}

const receiptObjectSchema = z
  .object({ commitmentId: hex(32), charged: z.string().regex(U64_RE), receipt: z.string().regex(/^[0-9a-f]+$/), sig: hex(64) })
  .loose();

/**
 * The receipt object `{ commitmentId, charged, receipt, sig }`: the whole `PAYMENT-RESPONSE` of
 * tab-gate (@opentab/seller), or the `extra` of the x402 `SettleResponse` this package's resource
 * server scheme returns.
 */
export interface ReceiptObject {
  readonly commitmentId: string;
  readonly charged: string;
  readonly receipt: string;
  readonly sig: string;
}

export type DecodedPaymentResponse =
  /** A receipt. `retained` is false when the seller replayed a receipt without its original body. */
  | { readonly kind: 'receipt'; readonly form: 'ccd-tab' | 'x402'; readonly receipt: ReceiptObject; readonly retained: boolean | null }
  /** An x402 SettleResponse with `success: false` (the call may be on the seller's books). */
  | { readonly kind: 'failed'; readonly errorReason: string }
  | { readonly kind: 'malformed'; readonly message: string };

const MAX_HEADER_CHARS = 8192;

/** Decodes a `PAYMENT-RESPONSE` header in either form. */
export function decodePaymentResponse(value: string): DecodedPaymentResponse {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_HEADER_CHARS || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) {
    return { kind: 'malformed', message: 'PAYMENT-RESPONSE is not bounded base64' };
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8')) as unknown;
  } catch {
    return { kind: 'malformed', message: 'PAYMENT-RESPONSE is not base64 JSON' };
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return { kind: 'malformed', message: 'PAYMENT-RESPONSE is not an object' };
  const o = json as Record<string, unknown>;
  if ('success' in o) {
    if (o['success'] !== true) {
      return { kind: 'failed', errorReason: typeof o['errorReason'] === 'string' ? o['errorReason'] : 'settle_failed' };
    }
    const extra = receiptObjectSchema.safeParse(o['extra']);
    if (!extra.success) return { kind: 'malformed', message: `SettleResponse.extra: ${issues(extra.error)}` };
    const retained = (o['extra'] as Record<string, unknown>)['retained'];
    return { kind: 'receipt', form: 'x402', receipt: pick(extra.data), retained: typeof retained === 'boolean' ? retained : null };
  }
  const bare = receiptObjectSchema.safeParse(o);
  if (!bare.success) return { kind: 'malformed', message: `PAYMENT-RESPONSE: ${issues(bare.error)}` };
  return { kind: 'receipt', form: 'ccd-tab', receipt: pick(bare.data), retained: null };
}

function pick(r: ReceiptObject): ReceiptObject {
  return { commitmentId: r.commitmentId, charged: r.charged, receipt: r.receipt, sig: r.sig };
}

/** base64(JSON) of a receipt object, the form @opentab/client's `parsePaymentResponse` reads. */
export function encodeReceiptObject(r: ReceiptObject): string {
  return Buffer.from(JSON.stringify(pick(r)), 'utf8').toString('base64');
}

// Sellers may add fields to a lane; these six are used. A lane moves only on a receipt sent with the
// buyer-signed voucher it answers (`voucher`, `voucherSig`), which keyd is given too.
const laneReceiptSchema = z
  .object({
    lane: z.number().int().min(0).max(MAX_LANES - 1),
    seq: z.string().regex(U64_RE),
    receipt: z.string(),
    sig: z.string(),
    voucher: z.string().optional(),
    voucherSig: z.string().optional(),
  })
  .loose();
const correctiveSchema = z.object({ tabId: z.string().regex(U64_RE), lanes: z.array(laneReceiptSchema).max(MAX_LANES) }).loose();

/** One lane of a corrective snapshot: the seller's receipt and, when sent, the voucher it answers. */
export interface CorrectiveLane {
  lane: number;
  seq: string;
  receipt: string;
  sig: string;
  voucher?: string;
  voucherSig?: string;
}

/** A seller-signed corrective lane snapshot `{ tabId, lanes: [{ lane, seq, receipt, sig, voucher, voucherSig }] }`. */
export interface Corrective {
  readonly tabId: bigint;
  /** In the `{ lanes }` shape @opentab/client's `parseLaneSnapshot` reads. */
  readonly snapshot: { readonly lanes: readonly CorrectiveLane[] };
}

/**
 * The corrective snapshot of a `lane_out_of_sync` 402: tab-gate puts it in
 * `extensions["ccd-tab/v1"].corrective`, this package's resource server scheme in the
 * batch-settlement accept's `extra.corrective`. Null when there is none.
 */
export function correctiveOf(pr: PaymentRequired, network: string): Corrective | null {
  const candidates: unknown[] = [];
  const ext = pr.extensions?.[CCD_TAB_BINDING];
  if (typeof ext === 'object' && ext !== null) candidates.push((ext as Record<string, unknown>)['corrective']);
  for (const a of pr.accepts) {
    if (a.scheme === BATCH_SETTLEMENT && a.network === network) candidates.push(a.extra?.['corrective']);
  }
  for (const c of candidates) {
    if (c === undefined) continue;
    const parsed = correctiveSchema.safeParse(c);
    if (parsed.success) {
      const lanes = parsed.data.lanes.map(
        (l): CorrectiveLane => ({
          lane: l.lane,
          seq: l.seq,
          receipt: l.receipt,
          sig: l.sig,
          ...(l.voucher === undefined || l.voucherSig === undefined ? {} : { voucher: l.voucher, voucherSig: l.voucherSig }),
        }),
      );
      return { tabId: BigInt(parsed.data.tabId), snapshot: { lanes } };
    }
  }
  return null;
}
