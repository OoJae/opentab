/**
 * The x402 `exact` path of a 402 (spec §4, first accept): a one-off CCD payment to the seller's
 * agentWallet, verified and settled by the facilitator (`POST /verify`, `POST /settle`, API.md),
 * whose sponsor pays the fee (`extra.feePayer`). The facilitator also checks
 * `payTo == getAgentWallet(extra.sellerToken)`.
 *
 * Flow: verify the payment, serve the call, read the upstream body in full (bounded), then settle;
 * a call is only answered with the upstream body when the settlement succeeded (otherwise 402).
 * Nothing is settled when the upstream answers an error, its body fails or it is too large. Once
 * the payment has settled, every answer carries the settlement in `PAYMENT-RESPONSE` (a delivery
 * failure after settlement is a 502 with it, and is logged), so a caller is never charged by a
 * bare 5xx. A payment the facilitator submitted but could not confirm (`success: false` with a
 * transaction) is answered 402 `settlement_unconfirmed` with that transaction in `PAYMENT-RESPONSE`,
 * stays used and is logged, because the transfer may still finalize. An answer the gate did not
 * settle never carries a `PAYMENT-RESPONSE` the upstream set.
 *
 * The body is read before settling, not streamed after it: `/settle` waits for finalization, and
 * an upstream body left unread that long may time out or be cancelled (undici cancels the body of
 * a dropped fetch Response when it is garbage-collected), after the caller has paid.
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
import { readBounded } from './proxy.js';

/** Log sink of the exact path: one line per event, never the signed payment itself. */
export type ExactLog = (level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown>) => void;

export interface ExactOffer {
  /** CCD per call in microCCD (at least the €0.05 equivalent). */
  readonly priceMicroCcd: bigint;
  /** The facilitator's sponsor (`GET /supported` → kinds[0].extra.feePayer). */
  readonly feePayer: string;
  readonly facilitatorUrl: string;
  readonly fetch: typeof fetch;
  /** Default 300. */
  readonly maxTimeoutSeconds?: number;
  /** Largest upstream body one exact payment pays for, read in full before settling. Default 8 MiB. */
  readonly maxResponseBytes?: number;
  /** Settlement events. Default: warnings and errors as JSON lines on stderr. */
  readonly log?: ExactLog;
}

/** Default bound on an exact-paid upstream body (the tab middleware's default too). */
export const DEFAULT_EXACT_MAX_RESPONSE_BYTES = 8 << 20;

const stderrLog: ExactLog = (level, msg, fields) => {
  if (level !== 'info') process.stderr.write(`${JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields })}\n`);
};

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
// errorReason is not length-bounded here (the whole answer is, by `post`): a long reason must not
// hide the transaction of a payment that reached the chain. It is cut where it is echoed.
const settleSchema = z
  .object({ success: z.boolean(), errorReason: z.string().optional(), transaction: z.unknown().optional() })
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

/**
 * Removes a `PAYMENT-RESPONSE` the upstream set on an answer the gate did not settle: the caller
 * reads that header as the gate's settlement. The body is kept as it is (still streamed).
 */
function dropUpstreamPaymentResponse(c: Context): void {
  if (!c.res.headers.has('PAYMENT-RESPONSE')) return;
  try {
    c.res.headers.delete('PAYMENT-RESPONSE');
  } catch {
    // Immutable headers (a fetch Response passed on as it is): the same body under copied headers.
    const res = c.res;
    const headers = new Headers(res.headers);
    headers.delete('PAYMENT-RESPONSE');
    (c as unknown as { res: Response | undefined }).res = undefined;
    c.res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function refuse(reason: string): Response {
  return json(402, { error: 'exact_payment_refused', message: reason });
}

/** Statuses whose responses carry no body (fetch spec "null body status"). */
const NULL_BODY_STATUS: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/**
 * Reads the routed (upstream) response in full, bounded, into a fresh Response that holds the bytes:
 * nothing is left to read from the upstream while the payment settles. Null when the body is over
 * the bound (its stream is cancelled); throws when the body fails.
 */
async function buffered(routed: Response, limit: number): Promise<Response | null> {
  // Status, text and headers first: they must not depend on the body once it has been read.
  const { status, statusText } = routed;
  const headers = new Headers(routed.headers);
  headers.delete('content-length');
  const stream = routed.body;
  const bytes = await readBounded(stream, limit);
  if (bytes === null) return null;
  // No body stays no body (a HEAD answer, a null-body status).
  return new Response(stream === null || NULL_BODY_STATUS.has(status) ? null : bytes, { status, statusText, headers });
}

function errorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 256);
}

/**
 * The SettleResponse of a submitted but unconfirmed payment as the caller gets it: the x402 fields
 * only, each string bounded, so a long facilitator reason cannot make the header unreadable.
 */
function unconfirmedSettlement(data: Record<string, unknown>, transaction: string): Record<string, unknown> {
  const out: Record<string, unknown> = { success: false, transaction: transaction.slice(0, 128) };
  for (const key of ['errorReason', 'errorMessage', 'network', 'payer'] as const) {
    const value = data[key];
    if (typeof value === 'string') out[key] = value.slice(0, 256);
  }
  return out;
}

/** A facilitator field for a log line: a bounded string, or null. */
function logField(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 128) : null;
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
  const maxResponse = offer.maxResponseBytes ?? DEFAULT_EXACT_MAX_RESPONSE_BYTES;
  const sink = offer.log ?? stderrLog;
  const emit: ExactLog = (level, msg, fields) => {
    try {
      sink(level, msg, fields);
    } catch {
      // A failing log sink must not change the answer to a paid call.
    }
  };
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
      return json(503, { error: 'facilitator_unavailable', message: 'the facilitator did not answer' });
    }
    if (!verified.success || !verified.data.isValid) return refuse(verified.success ? (verified.data.invalidReason ?? 'invalid') : 'invalid');
    // A settled payment already paid for its call; the facilitator would only replay that settlement.
    const extra = verified.data.extra;
    if (typeof extra === 'object' && extra !== null && (extra as { settled?: unknown }).settled === true) {
      return refuse('payment_already_used');
    }
    if (!log.claim(id)) return refuse('payment_already_used');
    /** The PAYMENT-RESPONSE value once the facilitator reported the payment settled. */
    let settlement: string | null = null;
    let transaction: string | undefined;
    try {
      await next();
      // An upstream error is passed on and nothing is settled (the claim is released below).
      if (c.res.status >= 400) {
        dropUpstreamPaymentResponse(c);
        return;
      }
      let answer: Response | null;
      try {
        answer = await buffered(c.res, maxResponse);
      } catch {
        replaceResponse(c, json(502, { error: 'upstream_failed', message: 'the upstream response failed; the payment was not settled' }));
        return;
      }
      if (answer === null) {
        replaceResponse(c, json(502, { error: 'response_too_large', message: `the upstream response exceeded ${maxResponse} bytes; the payment was not settled` }));
        return;
      }
      let settled;
      try {
        settled = settleSchema.safeParse(await post(offer, '/settle', body));
      } catch (e) {
        // The facilitator may still settle it; its ledger has the outcome (`/verify` reports `extra.settled`).
        emit('warn', 'exact settlement did not answer', { paymentId: id, error: errorText(e) });
        replaceResponse(c, refuse('settlement_unavailable'));
        return;
      }
      if (!settled.success) {
        replaceResponse(c, refuse('settlement_failed'));
        return;
      }
      if (!settled.data.success) {
        const submitted = settled.data.transaction;
        if (typeof submitted === 'string' && submitted !== '') {
          // The scheme submitted the transfer but could not confirm it (finalization timed out, or
          // it finalized but did not match): it may still have moved the CCD. The caller learns the
          // transaction, the payment stays used here, and the operator sees it.
          log.consume(id, submitted);
          emit('error', 'exact payment submitted but not confirmed; the call was not delivered', {
            paymentId: id,
            transaction: logField(submitted),
            reason: logField(settled.data.errorReason),
          });
          replaceResponse(
            c,
            json(
              402,
              { error: 'exact_payment_refused', message: 'settlement_unconfirmed', transaction: submitted.slice(0, 128) },
              { 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(unconfirmedSettlement(settled.data, submitted)), 'utf8').toString('base64') },
            ),
          );
          return;
        }
        replaceResponse(c, refuse((settled.data.errorReason ?? 'settlement_failed').slice(0, 256)));
        return;
      }
      settlement = Buffer.from(JSON.stringify(settled.data), 'utf8').toString('base64');
      const tx = settled.data.transaction;
      transaction = typeof tx === 'string' ? tx : undefined;
      emit('info', 'exact payment settled', {
        paymentId: id,
        transaction: logField(transaction),
        network: logField(settled.data['network']),
        payer: logField(settled.data['payer']),
      });
      if (!log.consume(id, transaction)) {
        emit('warn', 'exact settlement already paid for a delivered call', { paymentId: id, transaction: transaction ?? null });
        replaceResponse(c, refuse('payment_already_used'));
        return;
      }
      answer.headers.set('PAYMENT-RESPONSE', settlement);
      replaceResponse(c, answer);
    } catch (e) {
      if (settlement === null) throw e;
      // Settled but not delivered: the caller learns it was charged, and the operator sees it.
      emit('error', 'exact payment settled but the call was not delivered', { paymentId: id, transaction: transaction ?? null, error: errorText(e) });
      replaceResponse(
        c,
        json(502, { error: 'delivery_failed', message: 'the payment settled (see PAYMENT-RESPONSE) but the response could not be delivered' }, { 'PAYMENT-RESPONSE': settlement }),
      );
    } finally {
      // A settled payment stays claimed: it paid for this call, delivered or not.
      if (settlement === null) log.release(id);
    }
  };
}
