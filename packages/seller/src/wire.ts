/**
 * HTTP wire formats of spec §4, parsed strictly (size limits, exact shapes, lowercase hex):
 *
 * - `PAYMENT-SIGNATURE` = base64(JSON `{ x402Version: 2, scheme, network, payload: { tabId, lane,
 *   voucher: hex(VoucherV1), sig: hex } }`). The x402 v2 form, which names scheme and network in
 *   `accepted` instead, is accepted too; when both are present they must agree.
 * - `PAYMENT-RESPONSE` = base64(JSON `{ commitmentId, charged, receipt: hex(ReceiptV1), sig }`).
 * - `PAYMENT-REQUIRED` = base64(JSON x402 v2 PaymentRequired) whose `batch-settlement` accept
 *   carries `extra: { binding: "ccd-tab/v1", bureau, sellerToken, termsUrl, maxPricePerCall }`.
 * - `POST /tab/:id/close` body `{ close: hex(CloseVoucherV1), sig }`, answered with
 *   `{ ack: hex(CloseAckV1), sig }` or a corrective lane snapshot.
 */
import {
  CloseVoucherV1Codec,
  type ContractAddress,
  decodeVoucherV1,
  fromHex,
  MAX_LANES,
  toHex,
  VoucherV1Codec,
} from '@opentab/codec';
import type { PaymentRequired, PaymentRequirements, ResourceInfo } from '@x402/core/types';
import { z } from 'zod';
import type { TabPayment } from './engine.js';
import { SellerError } from './errors.js';
import type { SignedReceipt } from './lanes.js';

export const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
export const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';
export const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
/** The x402 scheme a tab call uses (spec §4). */
export const BATCH_SETTLEMENT_SCHEME = 'batch-settlement';
/** `extra.binding` of the batch-settlement accept. */
export const CCD_TAB_BINDING = 'ccd-tab/v1';
/** Native CCD as an x402 asset identifier. */
export const CCD_ASSET = 'CCD';
/** Largest PAYMENT-SIGNATURE header accepted, in characters. */
export const MAX_PAYMENT_HEADER_CHARS = 4096;
/** Largest close request body accepted, in bytes. */
export const MAX_CLOSE_BODY_BYTES = 8192;
/**
 * A response header a paid route (or tab-gate's upstream) sets to charge less than its price for
 * this answer: microCCD as a u64 decimal, `0` for nothing. The seller side reads it, clamps it to
 * the price, and removes it before the answer leaves; buyers never see it.
 */
export const CHARGE_HEADER = 'ccd-tab-charge';

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const U64_DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = (1n << 64n) - 1n;

/**
 * The charge a route stated in {@link CHARGE_HEADER}, or null when it stated none. A value that is
 * not a u64 decimal counts as none (the route's price applies): the header is the seller's own.
 */
export function statedCharge(headers: Headers): bigint | null {
  const value = headers.get(CHARGE_HEADER)?.trim();
  if (value === undefined || !U64_DECIMAL_RE.test(value)) return null;
  const charge = BigInt(value);
  return charge <= U64_MAX ? charge : null;
}

/** Lowercase hex of exactly `bytes` bytes (or at most, with `max`). */
function hex(bytes: number, max = false) {
  const re = max ? new RegExp(`^(?:[0-9a-f]{2}){0,${bytes}}$`) : new RegExp(`^[0-9a-f]{${bytes * 2}}$`);
  return z.string().max(bytes * 2).regex(re, 'lowercase hex');
}

const u64Decimal = z
  .string()
  .regex(U64_DECIMAL_RE, 'a u64 decimal string')
  .transform((s) => BigInt(s))
  .refine((v) => v <= U64_MAX, 'out of u64 range');

const paymentHeaderSchema = z
  .object({
    x402Version: z.literal(2),
    scheme: z.string().min(1).max(64).optional(),
    network: z.string().min(1).max(128).optional(),
    accepted: z
      .object({ scheme: z.string().min(1).max(64), network: z.string().min(1).max(128) })
      .loose()
      .optional(),
    resource: z.object({ url: z.string().max(2048) }).loose().optional(),
    extensions: z.record(z.string().max(128), z.unknown()).optional(),
    payload: z.unknown(),
  })
  .strict();

const tabPayloadSchema = z
  .object({
    tabId: z.union([u64Decimal, z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).transform((n) => BigInt(n))]),
    lane: z.number().int().min(0).max(MAX_LANES - 1),
    voucher: hex(VoucherV1Codec.size ?? 0),
    sig: hex(64),
  })
  .strict();

const closeRequestSchema = z
  .object({
    close: hex(CloseVoucherV1Codec.size ?? 94 + 50 * MAX_LANES, true),
    sig: hex(64),
  })
  .strict();

function issues(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

/** Strict base64 to UTF-8 JSON. */
function base64Json(value: string, what: string): unknown {
  if (value.length > MAX_PAYMENT_HEADER_CHARS) throw new SellerError(400, 'malformed_payment', `${what} is too large`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length % 4 !== 0 || !BASE64_RE.test(trimmed)) {
    throw new SellerError(400, 'malformed_payment', `${what} is not base64`);
  }
  try {
    return JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8')) as unknown;
  } catch {
    throw new SellerError(400, 'malformed_payment', `${what} is not base64 JSON`);
  }
}

/** A decoded PAYMENT-SIGNATURE header: the chosen scheme and network, and the unparsed payload. */
export interface PaymentHeader {
  readonly scheme: string;
  readonly network: string;
  readonly payload: unknown;
}

/** Decodes a PAYMENT-SIGNATURE header. Throws a 400 {@link SellerError} when it is malformed. */
export function decodePaymentHeader(value: string): PaymentHeader {
  const parsed = paymentHeaderSchema.safeParse(base64Json(value, PAYMENT_SIGNATURE_HEADER));
  if (!parsed.success) throw new SellerError(400, 'malformed_payment', issues(parsed.error));
  const h = parsed.data;
  const scheme = h.scheme ?? h.accepted?.scheme;
  const network = h.network ?? h.accepted?.network;
  if (scheme === undefined || network === undefined) {
    throw new SellerError(400, 'malformed_payment', 'the payment names no scheme or network');
  }
  if (h.accepted !== undefined && (h.accepted.scheme !== scheme || h.accepted.network !== network)) {
    throw new SellerError(400, 'malformed_payment', 'scheme or network disagrees with accepted');
  }
  return { scheme, network, payload: h.payload };
}

/** Parses the batch-settlement payload `{ tabId, lane, voucher, sig }` into a decoded voucher. */
export function parseTabPayment(payload: unknown): TabPayment {
  const parsed = tabPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new SellerError(400, 'malformed_payment', issues(parsed.error));
  const voucherBytes = fromHex(parsed.data.voucher);
  let voucher;
  try {
    voucher = decodeVoucherV1(voucherBytes);
  } catch (e) {
    throw new SellerError(400, 'malformed_payment', `not a VoucherV1: ${(e as Error).message}`);
  }
  if (voucher.tabId !== parsed.data.tabId || voucher.lane !== parsed.data.lane) {
    throw new SellerError(400, 'malformed_payment', 'tabId or lane disagrees with the voucher');
  }
  return { voucher, voucherBytes, sig: fromHex(parsed.data.sig) };
}

/** `PAYMENT-RESPONSE` JSON. */
export interface PaymentResponseJSON {
  commitmentId: string;
  /** microCCD, decimal. */
  charged: string;
  receipt: string;
  sig: string;
}

export function paymentResponseJSON(receipt: SignedReceipt): PaymentResponseJSON {
  return {
    commitmentId: toHex(receipt.receipt.voucherHash),
    charged: receipt.receipt.charged.toString(),
    receipt: toHex(receipt.bytes),
    sig: toHex(receipt.sig),
  };
}

/** base64(JSON) of the PAYMENT-RESPONSE for a receipt. */
export function encodePaymentResponse(receipt: SignedReceipt): string {
  return Buffer.from(JSON.stringify(paymentResponseJSON(receipt)), 'utf8').toString('base64');
}

export interface BatchSettlementOffer {
  /** CAIP-2 network, e.g. `ccd:4221332d34e1694168c2a0c0b3fd0f27`. */
  readonly network: string;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  /** The seller's registry agentWallet (Base58Check). */
  readonly payTo: string;
  /** Where the seller's terms document is served. */
  readonly termsUrl: string;
  /** The most one call costs, in microCCD. */
  readonly maxPricePerCall: bigint;
  /** Default 60. */
  readonly maxTimeoutSeconds?: number;
}

/** The `batch-settlement` accept of a 402 (spec §4). */
export function batchSettlementRequirement(offer: BatchSettlementOffer): PaymentRequirements {
  return {
    scheme: BATCH_SETTLEMENT_SCHEME,
    network: offer.network as PaymentRequirements['network'],
    asset: CCD_ASSET,
    amount: offer.maxPricePerCall.toString(),
    payTo: offer.payTo,
    maxTimeoutSeconds: offer.maxTimeoutSeconds ?? 60,
    extra: {
      binding: CCD_TAB_BINDING,
      bureau: { index: offer.bureau.index.toString(), subindex: offer.bureau.subindex.toString() },
      sellerToken: offer.sellerToken.toString(),
      termsUrl: offer.termsUrl,
      maxPricePerCall: offer.maxPricePerCall.toString(),
    },
  };
}

/** An x402 v2 PaymentRequired. */
export function paymentRequired(
  resource: ResourceInfo,
  accepts: PaymentRequirements[],
  error?: string,
  extensions?: Record<string, unknown>,
): PaymentRequired {
  return {
    x402Version: 2,
    ...(error === undefined ? {} : { error }),
    resource,
    accepts,
    ...(extensions === undefined ? {} : { extensions }),
  };
}

/** base64(JSON) of a PaymentRequired, for the PAYMENT-REQUIRED header. */
export function encodePaymentRequired(pr: PaymentRequired): string {
  return Buffer.from(JSON.stringify(pr), 'utf8').toString('base64');
}

/** Parses a close request body `{ close, sig }`. */
export function parseCloseRequest(body: unknown): { close: Uint8Array; sig: Uint8Array } {
  const parsed = closeRequestSchema.safeParse(body);
  if (!parsed.success) throw new SellerError(400, 'malformed_close', issues(parsed.error));
  return { close: fromHex(parsed.data.close), sig: fromHex(parsed.data.sig) };
}

/** A u64 decimal path parameter (`/tab/:id`). */
export function parseU64Param(value: string | undefined, what: string): bigint {
  if (value === undefined || !U64_DECIMAL_RE.test(value) || BigInt(value) > U64_MAX) {
    throw new SellerError(400, 'malformed_request', `${what} must be a u64 decimal`);
  }
  return BigInt(value);
}
