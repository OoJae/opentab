/**
 * The x402 `exact` path of a 402 (spec §4, first accept): a one-off CCD payment to the seller's
 * agentWallet, verified and settled by the facilitator (`POST /verify`, `POST /settle`, API.md),
 * whose sponsor pays the fee (`extra.feePayer`). The facilitator also checks
 * `payTo == getAgentWallet(extra.sellerToken)`.
 *
 * Flow: verify the payment, serve the call, read the upstream body in full (bounded), then settle;
 * a call is only answered with the upstream body when the settlement succeeded (otherwise 402).
 * Nothing is settled when the upstream answers an error, states the answer is free
 * (`ccd-tab-charge: 0`, which the buyer then gets unpaid), or its body fails or is too large. Once
 * the payment has settled, every answer carries the settlement in `PAYMENT-RESPONSE` (a delivery
 * failure after settlement is a 502 with it, and is logged), so a caller is never charged by a
 * bare 5xx. A payment the facilitator submitted but could not confirm (`success: false` with a
 * transaction) is answered 402 `settlement_unconfirmed` with that transaction in `PAYMENT-RESPONSE`
 * and is logged, because the transfer may still finalize. An answer the gate did not settle never
 * carries a `PAYMENT-RESPONSE` the upstream set.
 *
 * The body is read before settling, not streamed after it: `/settle` waits for finalization, and
 * an upstream body left unread that long may time out or be cancelled (undici cancels the body of
 * a dropped fetch Response when it is garbage-collected), after the caller has paid.
 *
 * One payment pays for exactly one delivered call. The facilitator is idempotent (API.md): settling
 * a payment again replays the recorded settlement without a second transfer, and `/verify` of a
 * settled payment answers `isValid: true` with `extra.settled`. The gate keeps a delivery state per
 * payment (`ExactDeliveryStore`: pending, settled, delivered; on disk in `main.ts`):
 *
 * - a payment is `pending` from just before `/settle` until the outcome is known. When the answer
 *   is lost (or unconfirmed), the same payment sent again asks `/settle` again, which replays or
 *   resumes the facilitator's record;
 * - a `settled` payment whose call was not delivered (the answer was lost, the gate stopped, the
 *   upstream failed after settlement) is served once when it is sent again, without settling again.
 *   So is a payment the facilitator reports settled that this gate has no record of;
 * - once `delivered`, every replay is refused (`payment_already_used`) with the settlement in
 *   `PAYMENT-RESPONSE`, and nothing reaches the upstream. A settlement transaction pays for at most
 *   one delivered call. A call is recorded delivered only once its whole answer has been handed to
 *   the HTTP server: an answer whose write is dropped first (the buyer, or an edge in front of the
 *   gate, gave up waiting) leaves the payment settled, so the buyer can send it again.
 *
 * A pending or settled payment is resumed or served only for the header its buyer sent (its
 * binding, {@link exactPaymentBinding}): once the transfer is on chain anyone can rebuild the signed
 * payload, and so the payment id, from the block; the buyer's payment identifier is not on chain.
 * Another header with the same signed payload is refused (`payment_mismatch`).
 *
 * A payment must have accepted this gate's offer (network, asset, amount, payTo): the facilitator
 * reports a settlement it recorded without comparing the requirements of the asking seller.
 *
 * Sender nonces: a buyer can sign several transfers with one nonce, and only one of them can
 * execute. The gate reserves the sender account's nonce (every alias of an account is one account)
 * once `/verify` has accepted the payment (its signature included), or at once for a payment it
 * recorded before, until the call ends, so only one payment per nonce is served at a time; the
 * others are answered `409 nonce_in_use` without reaching the upstream or `/settle`. A payment
 * `/verify` refuses (a forged signature naming someone's account and nonce) never holds the nonce.
 * A nonce whose payment settled, or may have settled, stays reserved for {@link NONCE_HOLD_MS}; a
 * payment that settled nothing frees it at once. The same payment sent while it is being served is
 * answered `409 payment_in_flight`.
 */
import { accountAddressFromBase58, jcs, sha256, toHex } from '@opentab/codec';
import { statedCharge } from '@opentab/seller';
import type { PaymentRequirements } from '@x402/core/types';
import type { Context, MiddlewareHandler, Next } from 'hono';
import { z } from 'zod';
import { type ExactDeliveryRecord, type ExactDeliveryStore, MemoryExactDeliveryStore } from './exactStore.js';
import { readBounded } from './proxy.js';

/** Log sink of the exact path: one line per event, never the signed payment itself. */
export type ExactLog = (level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown>) => void;

export interface ExactOffer {
  /** CCD per call in microCCD (at least the €0.05 equivalent, {@link exactFloorMicroCcd}). */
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

/**
 * The least an exact accept should ask, in microEUR: €0.05 (spec §4). The facilitator's sponsor pays
 * each exact transfer's fee (about €0.013 on testnet), and a smaller payment would cost the
 * operator a large share of what it pays the seller. The facilitator itself enforces no amount.
 */
export const EXACT_FLOOR_MICRO_EUR = 50_000n;

/**
 * {@link EXACT_FLOOR_MICRO_EUR} in microCCD at a CCD/EUR rate (the chain's `microGTUPerEuro`, which
 * the facilitator's EUR ledger uses too), rounded up.
 */
export function exactFloorMicroCcd(microCcdPerEuro: { readonly numerator: bigint; readonly denominator: bigint }, floorMicroEur: bigint = EXACT_FLOOR_MICRO_EUR): bigint {
  const per = microCcdPerEuro.denominator * 1_000_000n;
  if (per <= 0n) throw new RangeError('the CCD/EUR rate has no denominator');
  return (floorMicroEur * microCcdPerEuro.numerator + per - 1n) / per;
}

/**
 * How long a sender nonce stays reserved after a call whose payment settled, or may have settled
 * (no answer, or unconfirmed): longer than the latest transaction expiry the facilitator accepts
 * (600 s), so no other transfer with that nonce is served while the first may still execute.
 */
export const NONCE_HOLD_MS = 15 * 60_000;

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
    payer: z.string().optional(),
    extra: z.unknown().optional(),
  })
  .loose();
// errorReason is not length-bounded here (the whole answer is, by `post`): a long reason must not
// hide the transaction of a payment that reached the chain. It is cut where it is echoed.
const settleSchema = z
  .object({ success: z.boolean(), errorReason: z.string().optional(), transaction: z.unknown().optional() })
  .loose();
// What the transaction JSON of @x402/concordium's client carries (web-sdk `Transaction.toJSON`):
// the sender as Base58Check, the nonce as a number (a decimal string above 2^53).
const nonceSchema = z
  .object({
    signedTransaction: z.object({ header: z.object({ sender: z.string().max(64), nonce: z.union([z.number(), z.string().max(40)]) }).loose() }).loose(),
  })
  .loose();

export interface ExactPaymentLogOptions {
  /** The delivery state of each payment. Default in memory (lost on restart); `main.ts` passes SQLite. */
  readonly store?: ExactDeliveryStore;
  readonly now?: () => number;
}

/**
 * Which exact payments this gate is serving, their delivery state, and the sender nonces they
 * reserve. A payment is identified by the SHA-256 of the JCS form of its signed payload
 * ({@link exactPaymentId}); a nonce by the sender account and the nonce ({@link exactNonceKey}).
 */
export class ExactPaymentLog {
  readonly #store: ExactDeliveryStore;
  readonly #now: () => number;
  readonly #serving = new Set<string>();
  /** Nonces of calls in flight: nonce → payment id. */
  readonly #inFlight = new Map<string, string>();
  /** Nonces held after their call ended, in order of expiry: nonce → payment id and expiry. */
  readonly #held = new Map<string, { readonly id: string; readonly until: number }>();

  constructor(opts: ExactPaymentLogOptions = {}) {
    this.#store = opts.store ?? new MemoryExactDeliveryStore();
    this.#now = opts.now ?? Date.now;
  }

  /** The payment's delivery record, or null when this gate never sent it to `/settle`. */
  record(id: string): ExactDeliveryRecord | null {
    return this.#store.get(id);
  }

  /** Claims a payment for one request; false while another request is serving it. */
  claim(id: string): boolean {
    if (this.#serving.has(id)) return false;
    this.#serving.add(id);
    return true;
  }

  /** Ends a request's claim. */
  release(id: string): void {
    this.#serving.delete(id);
  }

  /** Reserves a sender nonce for a payment's call; false while another payment holds it. */
  reserveNonce(nonce: string, id: string): boolean {
    const now = this.#now();
    for (const [key, held] of this.#held) {
      if (held.until > now) break;
      this.#held.delete(key);
    }
    const owner = this.#inFlight.get(nonce) ?? this.#held.get(nonce)?.id;
    if (owner !== undefined && owner !== id) return false;
    this.#inFlight.set(nonce, id);
    return true;
  }

  /** Frees a payment's nonce: nothing of it reached the chain. */
  releaseNonce(nonce: string, id: string): void {
    if (this.#inFlight.get(nonce) === id) this.#inFlight.delete(nonce);
    if (this.#held.get(nonce)?.id === id) this.#held.delete(nonce);
  }

  /** Keeps a payment's nonce reserved for {@link NONCE_HOLD_MS} after its call: it is, or may be, on chain. */
  holdNonce(nonce: string, id: string): void {
    if (this.#inFlight.get(nonce) === id) this.#inFlight.delete(nonce);
    const owner = this.#held.get(nonce)?.id;
    if (owner !== undefined && owner !== id) return;
    this.#held.delete(nonce);
    this.#held.set(nonce, { id, until: this.#now() + NONCE_HOLD_MS });
  }

  /** The payment goes (or went) to `/settle`, and its outcome is not known. `binding`: of the header sent ({@link exactPaymentBinding}). */
  pending(id: string, transaction: string | null, binding: string | null = null): void {
    this.#store.pending(id, transaction, this.#now(), binding);
  }

  /** The facilitator settled the payment; its call is not delivered yet. `binding`: of the header sent. */
  settled(id: string, transaction: string | null, settlement: string, binding: string | null = null): void {
    this.#store.settled(id, transaction, settlement, this.#now(), binding);
  }

  /** The facilitator refused the payment before anything reached the chain: it may be sent again. */
  forget(id: string): void {
    this.#store.forget(id);
  }

  /** Whether a settled payment's call may be delivered: not delivered, and its transaction paid for no other call. */
  deliverable(id: string): boolean {
    return this.#store.deliverable(id);
  }

  /** Records a settled payment's call as delivered; false when it was delivered, or its transaction paid for another call. */
  consume(id: string): boolean {
    return this.#store.deliver(id, this.#now());
  }
}

/**
 * Longest a request keeps its claim on a payment while the payment's answer is being written: the
 * claim goes when the last byte is handed to the HTTP server or the write is dropped, and this
 * bounds it for an answer nothing ever reads.
 */
export const DELIVERY_CLAIM_MAX_MS = NONCE_HOLD_MS;

/** A body stream that reports whether it was written in full ({@link onceWritten}). */
interface WrittenBody {
  readonly stream: ReadableStream<Uint8Array>;
  /**
   * Cuts the write off: the stream fails (the HTTP server drops the connection) and neither
   * `written` nor `dropped` is called any more. Nothing once the stream has ended.
   */
  abort(reason: string): void;
}

/**
 * `body` as a stream that calls `written` once its last chunk has been read (the HTTP server took
 * every byte), or `dropped` when it is cancelled or fails first (the client went away, the edge in
 * front timed out). Each is called at most once, and only one of them, and neither after `abort`.
 */
function onceWritten(body: ReadableStream<Uint8Array>, written: () => void, dropped: () => void): WrittenBody {
  const reader = body.getReader();
  let ended = false;
  let controlled: ReadableStreamDefaultController<Uint8Array> | undefined;
  const end = (then: () => void): void => {
    if (ended) return;
    ended = true;
    then();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controlled = controller;
      },
      async pull(controller) {
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch (e) {
          end(dropped);
          throw e;
        }
        // Cancelled or aborted while reading: the stream is already over.
        if (ended) return;
        if (next.done) {
          end(written);
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      },
      cancel(reason) {
        end(dropped);
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    abort(reason) {
      if (ended) return;
      ended = true;
      try {
        controlled?.error(new Error(reason));
      } catch {
        // Already closed or failed.
      }
      reader.cancel(reason).catch(() => {});
    },
  };
}

/** What the exact middleware reports besides its answers. */
export interface ExactPaymentHooks {
  /** A paid call's answer was written in full and recorded delivered (e.g. to count paid calls). */
  readonly onDelivered?: (c: Context) => void;
}

/** The single-use id of an exact payment: hex SHA-256 of the JCS form of its `payload`, or null. */
export function exactPaymentId(payment: Record<string, unknown>): string | null {
  try {
    return toHex(sha256(jcs(payment['payload'] ?? null)));
  } catch {
    return null;
  }
}

/**
 * What a recorded payment is redeemed for: hex SHA-256 of the JCS form of the whole payment header
 * (its accepted offer, signed payload and extensions, the buyer's payment identifier among them), or
 * null. The signed payload alone is public once the transfer is on chain; the whole header is not.
 */
export function exactPaymentBinding(payment: Record<string, unknown>): string | null {
  try {
    return toHex(sha256(jcs(payment)));
  } catch {
    return null;
  }
}

/**
 * The sender nonce an exact payment uses: `<hex of the sender's first 29 bytes>:<nonce>`. Every
 * alias of an account (the same first 29 bytes) shares its nonces, and the nonce is read as
 * web-sdk reads it (`BigInt` of the JSON number or string). Null when the payment names no
 * readable sender and nonce.
 */
export function exactNonceKey(payment: Record<string, unknown>): string | null {
  const parsed = nonceSchema.safeParse(payment['payload']);
  if (!parsed.success) return null;
  const { sender, nonce } = parsed.data.signedTransaction.header;
  try {
    return `${toHex(accountAddressFromBase58(sender).subarray(0, 29))}:${BigInt(nonce)}`;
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

/**
 * Whether the payment accepted this offer. The facilitator checks the transfer against what the
 * buyer accepted, and reports a recorded settlement without comparing it to the asking seller's
 * requirements; so a payment for another payee or price is refused here before anything else.
 */
function acceptedOffer(payment: Record<string, unknown>, req: PaymentRequirements): boolean {
  const a = payment['accepted'] as Record<string, unknown>;
  return a['scheme'] === req.scheme && a['network'] === req.network && a['asset'] === req.asset && a['amount'] === req.amount && a['payTo'] === req.payTo;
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
 * Sets the `PAYMENT-RESPONSE` of an upstream answer passed on as it is: the gate's settlement, or
 * none (an upstream must not hand the caller a settlement the gate did not make). The body is kept
 * as it is (still streamed).
 */
function setPaymentResponse(c: Context, settlement: string | null): void {
  if (settlement === null && !c.res.headers.has('PAYMENT-RESPONSE')) return;
  const set = (headers: Headers): void => {
    if (settlement === null) headers.delete('PAYMENT-RESPONSE');
    else headers.set('PAYMENT-RESPONSE', settlement);
  };
  try {
    set(c.res.headers);
  } catch {
    // Immutable headers (a fetch Response passed on as it is): the same body under copied headers.
    const res = c.res;
    const headers = new Headers(res.headers);
    set(headers);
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

/** A request that conflicts with one being served (the same payment, or the same sender nonce). */
function conflict(reason: 'payment_in_flight' | 'nonce_in_use'): Response {
  return json(409, { error: 'exact_payment_refused', message: reason });
}

/** A payment whose one call was delivered: refused, with the settlement it paid. */
function alreadyUsed(settlement: string | null, transaction: string | null): Response {
  return json(
    402,
    { error: 'exact_payment_refused', message: 'payment_already_used', ...(transaction === null ? {} : { transaction }) },
    settlement === null ? {} : { 'PAYMENT-RESPONSE': settlement },
  );
}

function base64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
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

/** A payment the facilitator settled: the `PAYMENT-RESPONSE` value and its transaction. */
interface Settled {
  readonly settlement: string;
  readonly transaction: string | null;
}

/** What `/settle` said: settled, or an answer to send (`onChain`: the transfer is, or may be, on chain). */
type SettleOutcome = ({ readonly kind: 'settled' } & Settled) | { readonly kind: 'refused'; readonly res: Response; readonly onChain: boolean };

/**
 * Handles requests paid with `exact`; anything else goes to `next`. `requirement` is the exact
 * accept this route offers (the price of the route).
 */
export function exactPayment(
  offer: ExactOffer,
  requirement: (c: Context) => PaymentRequirements | null,
  log: ExactPaymentLog = new ExactPaymentLog(),
  hooks: ExactPaymentHooks = {},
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

  /**
   * Asks the facilitator to settle. The payment is recorded `pending` first, so a lost answer or a
   * stop of this process leaves a record that makes the next request with it ask again.
   */
  async function settle(id: string, binding: string, body: unknown): Promise<SettleOutcome> {
    log.pending(id, null, binding);
    let settled;
    try {
      settled = settleSchema.safeParse(await post(offer, '/settle', body));
    } catch (e) {
      // The facilitator may still settle it; its ledger has the outcome, and asking again gets it.
      emit('warn', 'exact settlement did not answer', { paymentId: id, error: errorText(e) });
      return { kind: 'refused', res: refuse('settlement_unavailable'), onChain: true };
    }
    if (!settled.success) return { kind: 'refused', res: refuse('settlement_failed'), onChain: true };
    if (!settled.data.success) {
      const submitted = settled.data.transaction;
      if (typeof submitted === 'string' && submitted !== '') {
        // The scheme submitted the transfer but could not confirm it (finalization timed out, or
        // it finalized but did not match): it may still have moved the CCD. The caller learns the
        // transaction, the payment stays pending here, and the operator sees it.
        log.pending(id, submitted.slice(0, 128), binding);
        emit('error', 'exact payment submitted but not confirmed; the call was not delivered', {
          paymentId: id,
          transaction: logField(submitted),
          reason: logField(settled.data.errorReason),
        });
        const res = json(
          402,
          { error: 'exact_payment_refused', message: 'settlement_unconfirmed', transaction: submitted.slice(0, 128) },
          { 'PAYMENT-RESPONSE': base64Json(unconfirmedSettlement(settled.data, submitted)) },
        );
        return { kind: 'refused', res, onChain: true };
      }
      log.forget(id);
      return { kind: 'refused', res: refuse((settled.data.errorReason ?? 'settlement_failed').slice(0, 256)), onChain: false };
    }
    const tx = settled.data.transaction;
    const transaction = typeof tx === 'string' && tx !== '' ? tx.slice(0, 128) : null;
    const settlement = base64Json(settled.data);
    log.settled(id, transaction, settlement, binding);
    emit('info', 'exact payment settled', {
      paymentId: id,
      transaction: logField(tx),
      network: logField(settled.data['network']),
      payer: logField(settled.data['payer']),
    });
    return { kind: 'settled', settlement, transaction };
  }

  function delivered(c: Context): void {
    try {
      hooks.onDelivered?.(c);
    } catch {
      // Metrics never change an answer.
    }
  }

  /**
   * Sends a settled payment's answer; its call is recorded delivered (once per payment and per
   * transaction) only once the whole answer has been handed to the HTTP server. If the write is
   * dropped first (the client or the edge in front went away), the payment stays settled and the
   * same payment sent again is served. Until then this request keeps its claim on the payment, so a
   * replay meanwhile is answered `payment_in_flight`. Returns true when the claim went with the
   * answer's body (it is released when the body is written or dropped), false when the caller
   * releases it.
   */
  function deliver(c: Context, id: string, answer: Response, s: Settled): boolean {
    answer.headers.set('PAYMENT-RESPONSE', s.settlement);
    if (!log.deliverable(id)) {
      emit('warn', 'exact settlement already paid for a delivered call', { paymentId: id, transaction: s.transaction });
      replaceResponse(c, alreadyUsed(s.settlement, s.transaction));
      return false;
    }
    const body = answer.body;
    if (body === null) {
      // Nothing to write but the head: recorded at once, as an answer with a body is once written.
      if (!log.consume(id)) {
        replaceResponse(c, alreadyUsed(s.settlement, s.transaction));
        return false;
      }
      delivered(c);
      replaceResponse(c, answer);
      return false;
    }
    let held = true;
    const releaseClaim = (): void => {
      if (!held) return;
      held = false;
      clearTimeout(timer);
      log.release(id);
    };
    // An answer nothing reads for this long is cut off before its claim goes, so it can never be
    // recorded delivered after a replay of the payment was served again.
    const timer = setTimeout(() => {
      if (!held) return;
      out.abort('the answer was not written in time');
      emit('warn', 'exact payment answer not written within the claim time; the write was cut off, and the payment stays settled and is served when sent again', {
        paymentId: id,
        transaction: s.transaction,
      });
      releaseClaim();
    }, DELIVERY_CLAIM_MAX_MS);
    timer.unref?.();
    const written = (): void => {
      try {
        if (log.consume(id)) delivered(c);
        else emit('error', 'exact payment answer written, but its transaction already paid for another delivered call', { paymentId: id, transaction: s.transaction });
      } catch (e) {
        emit('error', 'exact payment answer written but not recorded delivered; the same payment sent again would be served again', {
          paymentId: id,
          transaction: s.transaction,
          error: errorText(e),
        });
      } finally {
        releaseClaim();
      }
    };
    const dropped = (): void => {
      emit('warn', 'exact payment answer not written in full; the payment stays settled and is served when sent again', { paymentId: id, transaction: s.transaction });
      releaseClaim();
    };
    const out = onceWritten(body, written, dropped);
    replaceResponse(c, new Response(out.stream, { status: answer.status, statusText: answer.statusText, headers: answer.headers }));
    return true;
  }

  /**
   * Serves the call of a payment that is already settled: the upstream, a bounded read, then the
   * answer. Until it is delivered the payment stays settled, so a failed attempt can be repeated.
   * Returns {@link deliver}'s answer (false when nothing was delivered).
   */
  async function redeem(c: Context, next: Next, id: string, s: Settled): Promise<boolean> {
    await next();
    if (c.res.status >= 400) {
      setPaymentResponse(c, s.settlement);
      return false;
    }
    let answer: Response | null;
    try {
      answer = await buffered(c.res, maxResponse);
    } catch {
      replaceResponse(
        c,
        json(502, { error: 'upstream_failed', message: 'the upstream response failed; the payment is settled and can be sent again' }, { 'PAYMENT-RESPONSE': s.settlement }),
      );
      return false;
    }
    if (answer === null) {
      const message = `the upstream response exceeded ${maxResponse} bytes; the payment is settled and can be sent again`;
      replaceResponse(c, json(502, { error: 'response_too_large', message }, { 'PAYMENT-RESPONSE': s.settlement }));
      return false;
    }
    return deliver(c, id, answer, s);
  }

  /** A settlement `/verify` reports for this payment (`extra.settled` with its transaction), or null. */
  function reportedSettlement(data: { payer?: string | undefined; extra?: unknown }, req: PaymentRequirements): Settled | 'no_transaction' | null {
    const extra = data.extra;
    if (typeof extra !== 'object' || extra === null || (extra as { settled?: unknown }).settled !== true) return null;
    const tx = (extra as { transaction?: unknown }).transaction;
    if (typeof tx !== 'string' || tx === '') return 'no_transaction';
    const transaction = tx.slice(0, 128);
    const payer = data.payer === undefined ? {} : { payer: data.payer.slice(0, 128) };
    return { transaction, settlement: base64Json({ success: true, transaction, network: req.network, ...payer }) };
  }

  return async (c, next) => {
    const payload = exactPayload(c.req.header('PAYMENT-SIGNATURE'));
    if (payload === null) return next();
    const req = requirement(c);
    if (req === null) return next();
    const id = exactPaymentId(payload);
    const binding = exactPaymentBinding(payload);
    if (id === null || binding === null) return refuse('invalid');
    if (!acceptedOffer(payload, req)) return refuse('accepted_mismatch');
    const nonce = exactNonceKey(payload);
    if (nonce === null) return refuse('invalid_transaction_format');
    const known = log.record(id);
    if (known?.state === 'delivered') return alreadyUsed(known.settlement, known.transaction);
    // Recorded here: resumed or served only for the header the buyer sent, not for one rebuilt from
    // the public transaction (a record without a binding is never redeemed).
    if (known !== null && known.binding !== binding) return refuse('payment_mismatch');
    if (!log.claim(id)) return conflict('payment_in_flight');
    // A payment recorded here was verified before and takes its nonce at once; a new one only once
    // /verify accepted it (below), so a forgery naming an account and nonce never holds them.
    let reserved = false;
    if (known !== null) {
      if (!log.reserveNonce(nonce, id)) {
        log.release(id);
        return conflict('nonce_in_use');
      }
      reserved = true;
    }
    const body = { x402Version: 2, paymentPayload: payload, paymentRequirements: req };
    /** Whether the payment is, or may be, on chain when this request ends (its nonce stays reserved). */
    let onChain = known !== null;
    /** The settlement, once known: from here on every answer carries it. */
    let settled: Settled | null = null;
    /** The answer's body holds the claim on the payment until it is written (see `deliver`). */
    let handedOff = false;
    try {
      if (known?.state === 'settled' && known.settlement !== null) {
        // Settled earlier, call not delivered (a lost answer, a stopped process, a failed upstream).
        settled = { settlement: known.settlement, transaction: known.transaction };
        emit('warn', 'serving the call of an exact payment settled earlier', { paymentId: id, transaction: known.transaction });
        handedOff = await redeem(c, next, id, settled);
        return;
      }
      if (known?.state === 'pending') {
        // Sent to /settle before, outcome unknown here: ask again (the facilitator replays or
        // resumes its record; the transfer executes at most once).
        const outcome = await settle(id, binding, body);
        if (outcome.kind === 'refused') {
          onChain = outcome.onChain;
          return outcome.res;
        }
        settled = outcome;
        handedOff = await redeem(c, next, id, settled);
        return;
      }
      let verified;
      try {
        verified = verifySchema.safeParse(await post(offer, '/verify', body));
      } catch {
        return json(503, { error: 'facilitator_unavailable', message: 'the facilitator did not answer' });
      }
      if (!verified.success || !verified.data.isValid) return refuse(verified.success ? (verified.data.invalidReason ?? 'invalid') : 'invalid');
      // Verified (its signature included): from here on it holds the sender nonce, or is refused.
      if (!log.reserveNonce(nonce, id)) return conflict('nonce_in_use');
      reserved = true;
      const reported = reportedSettlement(verified.data, req);
      if (reported === 'no_transaction') return refuse('payment_already_used');
      if (reported !== null) {
        // The facilitator settled this payment and this gate holds no record of it (an in-memory or
        // lost store, or a payment settled at the facilitator directly), so it never delivered its
        // call: serve it once, without settling again. It accepted this gate's offer (checked above).
        onChain = true;
        settled = reported;
        log.settled(id, reported.transaction, reported.settlement, binding);
        emit('warn', 'serving the call of an exact payment settled earlier', { paymentId: id, transaction: reported.transaction });
        handedOff = await redeem(c, next, id, settled);
        return;
      }
      await next();
      // An upstream error is passed on and nothing is settled (the nonce is freed below); so is an
      // answer the upstream states is free (`ccd-tab-charge: 0`). An exact payment moves its whole
      // amount or nothing, so any other stated charge settles in full.
      if (c.res.status >= 400 || statedCharge(c.res.headers) === 0n) {
        setPaymentResponse(c, null);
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
      onChain = true;
      const outcome = await settle(id, binding, body);
      if (outcome.kind === 'refused') {
        onChain = outcome.onChain;
        replaceResponse(c, outcome.res);
        return;
      }
      settled = outcome;
      handedOff = deliver(c, id, answer, settled);
    } catch (e) {
      if (settled === null) throw e;
      // Settled but not delivered: the caller learns it was charged, and the operator sees it.
      let redeemable = false;
      try {
        redeemable = log.record(id)?.state === 'settled';
      } catch {
        // The store failed too; the settlement in PAYMENT-RESPONSE is what the caller needs.
      }
      emit('error', 'exact payment settled but the call was not delivered', { paymentId: id, transaction: settled.transaction, error: errorText(e) });
      const message = `the payment settled (see PAYMENT-RESPONSE) but the response could not be delivered${redeemable ? '; send the same payment again for its call' : ''}`;
      replaceResponse(c, json(502, { error: 'delivery_failed', message }, { 'PAYMENT-RESPONSE': settled.settlement }));
    } finally {
      if (!handedOff) log.release(id);
      if (reserved) {
        if (onChain) log.holdNonce(nonce, id);
        else log.releaseNonce(nonce, id);
      }
    }
  };
}
