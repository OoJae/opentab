/**
 * The x402 `exact` path of a 402 (spec §4, first accept): a one-off CCD payment to the seller's
 * agentWallet, verified and settled by the facilitator (`POST /verify`, `POST /settle`, API.md),
 * whose sponsor pays the fee (`extra.feePayer`). The facilitator also checks
 * `payTo == getAgentWallet(extra.sellerToken)`.
 *
 * Flow: verify the payment, serve the call, then settle; a call is only answered with the upstream
 * body when the settlement succeeded (otherwise 402).
 *
 * One payment pays for one call. The facilitator is idempotent (API.md): settling a payment again
 * replays the recorded success, and `/verify` of a settled payment answers `isValid: true` with
 * `extra.settled: true`. So the gate itself makes each payment single-use: a payment the
 * facilitator reports as settled is refused before the upstream, a payment already being served is
 * refused, and a settlement whose transaction already paid for a delivered call is refused (its
 * body withheld).
 */
import { jcs, sha256, toHex } from '@opentab/codec';
import type { PaymentRequirements } from '@x402/core/types';
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';

export interface ExactOffer {
  /** CCD per call in microCCD (at least the €0.05 equivalent). */
  readonly priceMicroCcd: bigint;
  /** The facilitator's sponsor (`GET /supported` → kinds[0].extra.feePayer). */
  readonly feePayer: string;
  readonly facilitatorUrl: string;
  readonly fetch: typeof fetch;
  /** Default 300. */
  readonly maxTimeoutSeconds?: number;
}

/** The `exact` accept of a 402. */
export function exactRequirement(offer: ExactOffer, network: string, payTo: string, sellerToken: bigint): PaymentRequirements {
  return {
    scheme: 'exact',
    network: network as PaymentRequirements['network'],
    asset: 'CCD',
    amount: offer.priceMicroCcd.toString(),
    payTo,
    maxTimeoutSeconds: offer.maxTimeoutSeconds ?? 300,
    extra: { feePayer: offer.feePayer, sellerToken: sellerToken.toString() },
  };
}

const headerSchema = z
  .object({ x402Version: z.literal(2), accepted: z.object({ scheme: z.literal('exact') }).loose(), payload: z.unknown() })
  .loose();
const verifySchema = z
  .object({
    isValid: z.boolean(),
    invalidReason: z.string().max(256).optional(),
    extra: z.unknown().optional(),
  })
  .loose();
const settleSchema = z
  .object({ success: z.boolean(), errorReason: z.string().max(256).optional(), transaction: z.unknown().optional() })
  .loose();

/** How long a delivered payment is remembered in this process (the facilitator's ledger remembers it for good). */
const USED_RETENTION_MS = 3_600_000;
const MAX_USED = 100_000;

/**
 * Which exact payments this gate is serving or has delivered. A payment is identified by the
 * SHA-256 of the JCS form of its signed payload, and a settled one also by its transaction hash.
 */
export class ExactPaymentLog {
  readonly #serving = new Set<string>();
  readonly #used = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Claims a payment for one call; false when it is being served or was delivered. */
  claim(id: string): boolean {
    this.#prune();
    if (this.#serving.has(id) || this.#used.has(id)) return false;
    this.#serving.add(id);
    return true;
  }

  /** Gives a claim back (nothing was settled, so the payment may be retried). */
  release(id: string): void {
    this.#serving.delete(id);
  }

  /** Records a delivered call; false when its settlement transaction already paid for another one. */
  consume(id: string, transaction: string | undefined): boolean {
    this.#serving.delete(id);
    const tx = transaction === undefined || transaction === '' ? null : `tx:${transaction.toLowerCase()}`;
    if (tx !== null && this.#used.has(tx)) return false;
    const at = this.#now();
    this.#used.set(id, at);
    if (tx !== null) this.#used.set(tx, at);
    return true;
  }

  #prune(): void {
    const cutoff = this.#now() - USED_RETENTION_MS;
    for (const [key, at] of this.#used) {
      if (at > cutoff && this.#used.size <= MAX_USED) break;
      this.#used.delete(key);
    }
  }
}

/** The single-use id of an exact payment: hex SHA-256 of the JCS form of its `payload`, or null. */
export function exactPaymentId(payment: Record<string, unknown>): string | null {
  try {
    return toHex(sha256(jcs(payment['payload'] ?? null)));
  } catch {
    return null;
  }
}

const MAX_HEADER_CHARS = 16 * 1024;

/** The decoded x402 PaymentPayload of an exact payment, or null when the header is not one. */
export function exactPayload(header: string | undefined): Record<string, unknown> | null {
  if (header === undefined || header.length > MAX_HEADER_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(header.trim())) return null;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(header.trim(), 'base64').toString('utf8'));
  } catch {
    return null;
  }
  return headerSchema.safeParse(json).success ? (json as Record<string, unknown>) : null;
}

async function post(offer: ExactOffer, path: string, body: unknown): Promise<unknown> {
  const res = await offer.fetch(`${offer.facilitatorUrl.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  if (text.length > 64 * 1024) throw new Error('facilitator answer too large');
  return JSON.parse(text) as unknown;
}

/**
 * Replaces the context response without inheriting the upstream response's headers. The upstream
 * body is streamed, so the withheld one is cancelled (the upstream connection is released and
 * nothing more is read from it).
 */
function replaceResponse(c: Context, res: Response): void {
  const withheld = c.res.body;
  if (withheld !== null && !withheld.locked) void withheld.cancel().catch(() => undefined);
  (c as unknown as { res: Response | undefined }).res = undefined;
  c.res = res;
}

function refuse(reason: string): Response {
  return new Response(JSON.stringify({ error: 'exact_payment_refused', message: reason }), {
    status: 402,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Handles requests paid with `exact`; anything else goes to `next`. `requirement` is the exact
 * accept this route offers (the price of the route).
 */
export function exactPayment(
  offer: ExactOffer,
  requirement: (c: Context) => PaymentRequirements | null,
  log: ExactPaymentLog = new ExactPaymentLog(),
): MiddlewareHandler {
  return async (c, next) => {
    const payload = exactPayload(c.req.header('PAYMENT-SIGNATURE'));
    if (payload === null) return next();
    const req = requirement(c);
    if (req === null) return next();
    const id = exactPaymentId(payload);
    if (id === null) return refuse('invalid');
    const body = { x402Version: 2, paymentPayload: payload, paymentRequirements: req };
    let verified;
    try {
      verified = verifySchema.safeParse(await post(offer, '/verify', body));
    } catch {
      return new Response(JSON.stringify({ error: 'facilitator_unavailable', message: 'the facilitator did not answer' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (!verified.success || !verified.data.isValid) return refuse(verified.success ? (verified.data.invalidReason ?? 'invalid') : 'invalid');
    // A settled payment already paid for its call; the facilitator would only replay that settlement.
    const extra = verified.data.extra;
    if (typeof extra === 'object' && extra !== null && (extra as { settled?: unknown }).settled === true) {
      return refuse('payment_already_used');
    }
    if (!log.claim(id)) return refuse('payment_already_used');
    let delivered = false;
    try {
      await next();
      if (c.res.status >= 400) return;
      let settled;
      try {
        settled = settleSchema.safeParse(await post(offer, '/settle', body));
      } catch {
        replaceResponse(c, refuse('settlement_unavailable'));
        return;
      }
      if (!settled.success || !settled.data.success) {
        replaceResponse(c, refuse(settled.success ? (settled.data.errorReason ?? 'settlement_failed') : 'settlement_failed'));
        return;
      }
      delivered = true;
      const tx = settled.data.transaction;
      if (!log.consume(id, typeof tx === 'string' ? tx : undefined)) {
        replaceResponse(c, refuse('payment_already_used'));
        return;
      }
      c.header('PAYMENT-RESPONSE', Buffer.from(JSON.stringify(settled.data), 'utf8').toString('base64'));
    } finally {
      if (!delivered) log.release(id);
    }
  };
}
