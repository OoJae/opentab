/**
 * HTTP wire formats of spec §4 from the buyer's side. Everything a seller sends is untrusted and is
 * parsed strictly (size limits, exact shapes, lowercase hex); a malformed answer is a ClientError.
 *
 * - `PAYMENT-SIGNATURE` = base64(JSON `{ x402Version: 2, scheme: "batch-settlement", network,
 *   payload: { tabId, lane, voucher: hex(VoucherV1), sig: hex } }`).
 * - `PAYMENT-RESPONSE` = base64(JSON `{ commitmentId, charged, receipt: hex(ReceiptV1), sig }`).
 * - A corrective `402`, a close mismatch (`409`) and `GET /tab/:id` carry lane snapshots
 *   `lanes: [{ lane, seq, receipt, sig, voucher?, voucherSig? }]` (the voucher a receipt answers lets
 *   the buyer date the call by its issued_at, after checking its hash and its own signature).
 * - `POST /tab/:id/close` answers `{ ack: hex(CloseAckV1), sig }`.
 * - `PAYMENT-REQUIRED` = base64(JSON x402 v2 PaymentRequired); its `batch-settlement` accept carries
 *   `extra: { binding: "ccd-tab/v1", bureau, sellerToken, termsUrl, maxPricePerCall }`.
 */
import {
  CloseAckV1Codec,
  type ContractAddress,
  fromHex,
  MAX_LANES,
  ReceiptV1Codec,
  toHex,
  VoucherV1Codec,
} from '@opentab/codec';
import { z } from 'zod';
import { untilAborted } from './deadline.js';
import { ClientError } from './errors.js';

export const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
export const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';
export const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
/** The x402 scheme a tab call uses. */
export const BATCH_SETTLEMENT_SCHEME = 'batch-settlement';
/** `extra.binding` of a ccd-tab/v1 batch-settlement accept. */
export const CCD_TAB_BINDING = 'ccd-tab/v1';
/** The seller's terms document (its SHA-256 is the agreement's `terms_hash`). */
export const TERMS_PATH = '/.well-known/ccd-tab/terms';

/** Largest seller header the client decodes, in characters. */
export const MAX_HEADER_CHARS = 8192;
/** Largest JSON error or close body the client reads, in bytes. */
export const MAX_CONTROL_BODY_BYTES = 64 * 1024;

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = (1n << 64n) - 1n;
const u64 = z
  .string()
  .regex(U64_RE, 'a u64 decimal string')
  .transform((s) => BigInt(s))
  .refine((v) => v <= U64_MAX, 'out of u64 range');

function hexOf(bytes: number) {
  return z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`), `${bytes} bytes of lowercase hex`);
}

const RECEIPT_HEX = hexOf(ReceiptV1Codec.size ?? 0);
const SIG_HEX = hexOf(64);

function issues(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

function base64Json(value: string, what: string): unknown {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_HEADER_CHARS || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) {
    throw new ClientError('malformed_response', `${what} is not bounded base64`);
  }
  try {
    return JSON.parse(Buffer.from(trimmed, 'base64').toString('utf8')) as unknown;
  } catch {
    throw new ClientError('malformed_response', `${what} is not base64 JSON`);
  }
}

/** The PAYMENT-SIGNATURE header value of a tab call. */
export function encodePaymentSignature(network: string, tabId: bigint, lane: number, voucher: Uint8Array, sig: Uint8Array): string {
  const json = {
    x402Version: 2,
    scheme: BATCH_SETTLEMENT_SCHEME,
    network,
    payload: { tabId: tabId.toString(), lane, voucher: toHex(voucher), sig: toHex(sig) },
  };
  return Buffer.from(JSON.stringify(json), 'utf8').toString('base64');
}

const paymentResponseSchema = z
  .object({ commitmentId: hexOf(32), charged: u64, receipt: RECEIPT_HEX, sig: SIG_HEX })
  .strict();

/** A decoded PAYMENT-RESPONSE: the seller's signed receipt for one voucher. */
export interface PaymentResponse {
  readonly commitmentId: Uint8Array;
  readonly charged: bigint;
  /** ReceiptV1 bytes (domain tag ‖ body). */
  readonly receipt: Uint8Array;
  readonly sig: Uint8Array;
}

export function parsePaymentResponse(value: string): PaymentResponse {
  const parsed = paymentResponseSchema.safeParse(base64Json(value, PAYMENT_RESPONSE_HEADER));
  if (!parsed.success) throw new ClientError('malformed_response', `PAYMENT-RESPONSE: ${issues(parsed.error)}`);
  const p = parsed.data;
  return { commitmentId: fromHex(p.commitmentId), charged: p.charged, receipt: fromHex(p.receipt), sig: fromHex(p.sig) };
}

const laneReceiptSchema = z
  .object({
    lane: z.number().int().min(0).max(MAX_LANES - 1),
    seq: u64,
    receipt: RECEIPT_HEX,
    sig: SIG_HEX,
    voucher: hexOf(VoucherV1Codec.size ?? 0).optional(),
    voucherSig: SIG_HEX.optional(),
  })
  .strict();

/** One lane of a seller-signed lane snapshot. */
export interface LaneReceipt {
  readonly lane: number;
  readonly seq: bigint;
  /** ReceiptV1 bytes. */
  readonly receipt: Uint8Array;
  readonly sig: Uint8Array;
  /** The VoucherV1 the receipt answers and the buyer's signature, when the seller sent them (unverified). */
  readonly voucher?: Uint8Array;
  readonly voucherSig?: Uint8Array;
}

/** The `lanes` of a corrective 402, a close mismatch or a tab status body (other fields are ignored). */
export function parseLaneSnapshot(body: unknown): LaneReceipt[] {
  const parsed = z
    .object({ lanes: z.array(laneReceiptSchema).max(MAX_LANES) })
    .loose()
    .safeParse(body);
  if (!parsed.success) throw new ClientError('malformed_response', `lane snapshot: ${issues(parsed.error)}`);
  return parsed.data.lanes.map((l) => ({
    lane: l.lane,
    seq: l.seq,
    receipt: fromHex(l.receipt),
    sig: fromHex(l.sig),
    ...(l.voucher === undefined || l.voucherSig === undefined ? {} : { voucher: fromHex(l.voucher), voucherSig: fromHex(l.voucherSig) }),
  }));
}

const closeAckSchema = z.object({ ack: hexOf(CloseAckV1Codec.size ?? 0), sig: SIG_HEX }).strict();

/** A `POST /tab/:id/close` acknowledgement. */
export function parseCloseAck(body: unknown): { ack: Uint8Array; sig: Uint8Array } {
  const parsed = closeAckSchema.safeParse(body);
  if (!parsed.success) throw new ClientError('malformed_response', `close ack: ${issues(parsed.error)}`);
  return { ack: fromHex(parsed.data.ack), sig: fromHex(parsed.data.sig) };
}

/** The `{ error, message }` of a JSON error body, when it has one. */
export function errorCodeOf(body: unknown): { error: string; message: string } | null {
  const parsed = z.object({ error: z.string().max(128), message: z.string().max(4096).optional() }).loose().safeParse(body);
  return parsed.success ? { error: parsed.data.error, message: parsed.data.message ?? '' } : null;
}

const acceptSchema = z
  .object({
    scheme: z.string().max(64),
    network: z.string().max(128),
    amount: z.string().max(40).optional(),
    asset: z.string().max(256).optional(),
    payTo: z.string().max(128).optional(),
    extra: z.record(z.string().max(64), z.unknown()).optional(),
  })
  .loose();

const paymentRequiredSchema = z
  .object({ x402Version: z.literal(2), error: z.string().max(256).optional(), accepts: z.array(acceptSchema).max(16) })
  .loose();

const batchExtraSchema = z
  .object({
    binding: z.literal(CCD_TAB_BINDING),
    bureau: z.object({ index: u64, subindex: u64 }).strict(),
    sellerToken: u64,
    termsUrl: z.string().max(2048),
    maxPricePerCall: u64,
  })
  .loose();

/** A seller's ccd-tab/v1 batch-settlement offer, read from its 402. */
export interface BatchSettlementOffer {
  readonly network: string;
  /** The seller's registry agentWallet (Base58Check). */
  readonly payTo: string;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  readonly termsUrl: string;
  readonly maxPricePerCall: bigint;
}

/** The scheme names a PAYMENT-REQUIRED header offers, and its ccd-tab/v1 batch-settlement offer if any. */
export function parsePaymentRequired(value: string): { schemes: string[]; batch: BatchSettlementOffer | null } {
  const parsed = paymentRequiredSchema.safeParse(base64Json(value, PAYMENT_REQUIRED_HEADER));
  if (!parsed.success) throw new ClientError('malformed_response', `PAYMENT-REQUIRED: ${issues(parsed.error)}`);
  let batch: BatchSettlementOffer | null = null;
  for (const a of parsed.data.accepts) {
    if (a.scheme !== BATCH_SETTLEMENT_SCHEME || batch !== null) continue;
    const extra = batchExtraSchema.safeParse(a.extra);
    if (!extra.success || a.payTo === undefined) continue;
    batch = {
      network: a.network,
      payTo: a.payTo,
      bureau: { index: extra.data.bureau.index, subindex: extra.data.bureau.subindex },
      sellerToken: extra.data.sellerToken,
      termsUrl: extra.data.termsUrl,
      maxPricePerCall: extra.data.maxPricePerCall,
    };
  }
  return { schemes: parsed.data.accepts.map((a) => a.scheme), batch };
}

/**
 * Reads a response body up to `limit` bytes; null when it is larger. With `signal`, the whole read
 * stops when it aborts (a deadline over the full body, not just between chunks) and throws its
 * reason; the body is cancelled.
 */
export async function readBody(res: Response, limit: number, signal?: AbortSignal): Promise<Uint8Array | null> {
  if (res.body === null) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let chunk: Awaited<ReturnType<typeof reader.read>>;
    try {
      chunk = await (signal === undefined ? reader.read() : untilAborted(reader.read(), signal));
    } catch (e) {
      void reader.cancel().catch(() => undefined);
      throw e;
    }
    const { done, value } = chunk;
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Parses a bounded JSON control body (error, close, status); null when it is not JSON. `signal` bounds the read (see {@link readBody}). */
export async function readJson(res: Response, signal?: AbortSignal): Promise<unknown> {
  const bytes = await readBody(res, MAX_CONTROL_BODY_BYTES, signal);
  if (bytes === null) throw new ClientError('malformed_response', `the ${res.status} body exceeds ${MAX_CONTROL_BODY_BYTES} bytes`);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return null;
  }
}
