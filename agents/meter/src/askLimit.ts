/**
 * The per-buyer limit on `POST /v1/ask` model calls, applied at Meter's public edge.
 *
 * Who the buyer is: the tab of a ccd-tab/v1 voucher (`tab:<id>`) or the sender of an x402 exact
 * payment (`payer:<account>`), read from the `PAYMENT-SIGNATURE` header the edge forwards. A
 * Concordium account has 2^24 aliases (addresses that share its first 29 bytes), and any of them can
 * send its transfers, so a payer is named by its alias whose last three bytes are zero: every alias
 * of one account shares one budget. The edge
 * reads it unverified, but nothing reaches the model unless tab-gate verified that same header:
 * tab-gate refuses a voucher whose `tabId` disagrees with the signed voucher, and the facilitator
 * verifies the exact payment's sender signature. A call without a payment header is not limited
 * here; tab-gate answers it with the 402 offer, which calls no model.
 *
 * The edge fails closed: a payment header that names no buyer it can read is refused (400, nothing
 * charged) and never reaches tab-gate, over HTTP as over MCP (`mcpEdge.ts`). {@link payerOf} reads a
 * header the way tab-gate's two decoders do, so every payment tab-gate could serve names its buyer
 * (the test checks it against both); the ones it refuses are the ones tab-gate refuses too.
 *
 * What is counted: only answers that called the model. Meter's paid API marks them with
 * {@link MODEL_CALL_HEADER} (tab-gate passes upstream headers on); the edge consumes one call for
 * each marked answer and removes the mark. A forged payment never reaches the API, so it is never
 * marked and cannot use up another buyer's budget; cached answers and pre-check refusals are not
 * marked either.
 *
 * The limit is a token bucket per buyer (`burst` calls, refilled at `perMinute`). The edge checks
 * the bucket before forwarding: an empty bucket answers `429 rate_limited` with `Retry-After`, and
 * the payment never reaches tab-gate (the buyer's client rewinds its lane; nothing is charged).
 * Calls already in flight when the bucket empties are still served and counted, so the balance can
 * go below zero and the next call waits longer: the overshoot is bounded by the calls a buyer has
 * in flight at once (at most one per lane of a tab).
 */
import { accountAddressFromBase58, accountAddressToBase58 } from '@opentab/codec';
import { z } from 'zod';

/** Set by the paid API on an `ask` answer that called the model; the edge counts and removes it. */
export const MODEL_CALL_HEADER = 'x-meter-model-call';

/** tab-gate's `exactPayload` reads headers up to this length (the seller SDK's tab path stops at 4096). */
const MAX_HEADER_CHARS = 16 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const U64_MAX = (1n << 64n) - 1n;

const tabId = z.union([
  z
    .string()
    .regex(U64_RE)
    .refine((s) => BigInt(s) <= U64_MAX),
  z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
]);
/** What sends a header down tab-gate's exact path (`exactPayload` in services/tab-gate/src/exact.ts). */
const exactHeaderSchema = z.object({ x402Version: z.literal(2), accepted: z.object({ scheme: z.literal('exact') }).loose(), payload: z.unknown() }).loose();
/** The least a header on the tab path carries (the seller SDK's `decodePaymentHeader` is stricter). */
const tabHeaderSchema = z.object({ x402Version: z.literal(2), payload: z.object({ tabId }).loose() }).loose();
/** The sender of an exact payment's transaction (tab-gate's `exactNonceKey` reads the same member). */
const exactSenderSchema = z.object({ signedTransaction: z.object({ header: z.object({ sender: z.string().max(64) }).loose() }).loose() }).loose();

function base64Json(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Aliases share an account's first 29 bytes: the alias whose last three bytes are zero names them all. Null for no account address. */
export function accountKey(address: string): string | null {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(accountAddressFromBase58(address));
  } catch {
    return null;
  }
  bytes.fill(0, 29);
  return accountAddressToBase58(bytes);
}

/** Whether two account addresses are one account: equal, or aliases of each other (the same first 29 bytes). */
export function sameAccount(a: string, b: string): boolean {
  if (a === b) return true;
  const k = accountKey(a);
  return k !== null && k === accountKey(b);
}

/**
 * The buyer a `PAYMENT-SIGNATURE` header names (`tab:<id>` or `payer:<account>`, every alias of an
 * account as one), or null when it names none, read the way tab-gate reads it:
 *
 * - tab-gate's exact path takes the header when its `exactPayload` reads it: at most 16 KiB, base64
 *   (padding optional, as Node decodes it), JSON with `x402Version: 2` and `accepted.scheme` =
 *   `"exact"`. That path serves only a transaction whose header names a sender account
 *   (`exactNonceKey`; `invalid_transaction_format` otherwise), so the payer is that sender.
 * - Every other header goes to the seller SDK's tab path (`decodePaymentHeader`, `parseTabPayment`:
 *   padded base64 of at most 4096 characters, scheme `batch-settlement`, a u64 `tabId` that the
 *   signed voucher repeats), so the buyer is that tab.
 *
 * The checks here are the same as tab-gate's where they choose the path and looser where they only
 * refuse, so a header tab-gate would serve always names its buyer. A null header names nobody.
 */
export function payerOf(header: string | undefined): string | null {
  // Both of tab-gate's paths measure the header before trimming it and refuse one this long, so it
  // is refused here before any decoding.
  if (header === undefined || header.length > MAX_HEADER_CHARS) return null;
  const value = header.trim();
  if (value.length === 0 || !BASE64_RE.test(value)) return null;
  const json = base64Json(value);
  if (exactHeaderSchema.safeParse(json).success) {
    const p = exactSenderSchema.safeParse((json as { payload: unknown }).payload);
    const key = p.success ? accountKey(p.data.signedTransaction.header.sender) : null;
    return key === null ? null : `payer:${key}`;
  }
  // The tab path wants padded base64 of at most 4096 characters: unpadded headers are refused there.
  if (value.length % 4 !== 0) return null;
  const h = tabHeaderSchema.safeParse(json);
  return h.success ? `tab:${BigInt(h.data.payload.tabId)}` : null;
}

export interface BuyerRateLimitOptions {
  /** Calls a buyer regains per minute. */
  readonly perMinute: number;
  /** Calls a buyer may make at once after a quiet spell. */
  readonly burst: number;
  /** Buyers kept in memory (default 10 000); beyond it, refilled buckets go first, then the oldest. */
  readonly maxKeys?: number;
  readonly now?: () => number;
}

interface Bucket {
  tokens: number;
  at: number;
}

export type RateCheck = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };

/** A token bucket per buyer. {@link check} never consumes; {@link consume} does, and may go below zero. */
export class BuyerRateLimit {
  readonly perMinute: number;
  readonly burst: number;
  readonly #perMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(opts: BuyerRateLimitOptions) {
    if (!(opts.perMinute > 0) || !(opts.burst >= 1)) throw new RangeError('perMinute must be above 0 and burst at least 1');
    this.perMinute = opts.perMinute;
    this.burst = opts.burst;
    this.#perMs = opts.perMinute / 60_000;
    this.#maxKeys = opts.maxKeys ?? 10_000;
    this.#now = opts.now ?? Date.now;
  }

  /** Buyers currently tracked. */
  get size(): number {
    return this.#buckets.size;
  }

  #tokens(b: Bucket | undefined, now: number): number {
    return b === undefined ? this.burst : Math.min(this.burst, b.tokens + (now - b.at) * this.#perMs);
  }

  /** Whether `key` may make a call now, and if not, in how many seconds it may. */
  check(key: string): RateCheck {
    const tokens = this.#tokens(this.#buckets.get(key), this.#now());
    if (tokens >= 1) return { ok: true };
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / this.#perMs / 1000)) };
  }

  /** Counts one call by `key`. */
  consume(key: string): void {
    const now = this.#now();
    const tokens = this.#tokens(this.#buckets.get(key), now);
    this.#buckets.delete(key);
    this.#buckets.set(key, { tokens: tokens - 1, at: now });
    if (this.#buckets.size > this.#maxKeys) this.#prune(now);
  }

  #prune(now: number): void {
    for (const [k, b] of this.#buckets) if (this.#tokens(b, now) >= this.burst) this.#buckets.delete(k);
    // Oldest first (insertion order follows the last call).
    for (const k of this.#buckets.keys()) {
      if (this.#buckets.size <= this.#maxKeys) break;
      this.#buckets.delete(k);
    }
  }
}
