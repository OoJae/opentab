/**
 * x402 `exact`-only payment for one route (the repair API), with @x402/core's resource server,
 * @x402/concordium's `exact` server scheme and our facilitator (services/facilitator API.md).
 *
 * Why not tab-gate: tab-gate offers one exact price for every priced route and accepts vouchers on
 * all of them, so a 30 CCD exact-only route next to 2 CCD tab-paid lint cannot be configured there.
 * This middleware follows tab-gate's exact path where the two share a rule (services/tab-gate
 * src/exact.ts): the sender nonce reservation and the per-header binding below are the same.
 *
 * Flow: verify (facilitator `/verify`), run the handler, then settle (`/settle`) only when the
 * handler answered below 400 and the buyer is still connected; the body is released only once the
 * settlement succeeded. One payment pays for one call: the facilitator replays a recorded
 * settlement idempotently, so a payment it reports as already settled is refused (but see
 * **Restarts** below), a payment already being served is refused, and a settlement whose transaction
 * already paid for a delivered call has its body withheld.
 *
 * - **Sender nonces.** A buyer can sign several transfers with one nonce, and only one of them can
 *   execute. Once `/verify` accepted a payment (its signature included), it reserves its sender
 *   account's nonce (every alias of an account is one account) until the call ends, so only one
 *   payment per nonce is served at a time; the others are answered `409 nonce_in_use` before the
 *   repair runs. A nonce whose payment settled, or may have settled, stays reserved for
 *   {@link NONCE_HOLD_MS}; a payment that settled nothing frees it at once.
 * - **Unsettled model calls.** A repair that asked the model and was not settled moves no CCD, so
 *   the same signed payment, or another one from the same account, could pay for it again and
 *   again. The repair route marks an answer whose repair asked the model ({@link MODEL_CALL_HEADER},
 *   removed here); each such answer that is not settled counts against its payer account, and a
 *   payer with {@link UNSETTLED_ATTEMPTS} of them in {@link ATTEMPT_WINDOW_MS} is answered
 *   `429 too_many_attempts` with `Retry-After` before anything runs. Many accounts each settling
 *   nothing could still keep every repair slot busy, so all payers together may have at most
 *   {@link UNSETTLED_GLOBAL_ATTEMPTS} in {@link GLOBAL_ATTEMPT_WINDOW_MS}: past that, a payer with
 *   no settled repair here yet is answered `429 too_many_attempts` too, while payers that have
 *   settled one are served. A refusal that never reached the model (a bad request, an unknown
 *   agent, a card that cannot be repaired, busy slots) does not count.
 * - **Delivery.** A repair is kept with the payment that bought it, bound to the exact header its
 *   buyer sent ({@link exactPaymentBinding}; the signed payload alone is public once the transfer is
 *   on chain), for {@link DELIVERY_RETENTION_MS}. The same header sent again gets the same repair,
 *   with its `PAYMENT-RESPONSE`, without settling again or running the repair again; another header
 *   with the same signed payload is refused. A repair whose settlement did not answer, or was
 *   submitted but not confirmed, is kept `pending`: the same header sent again asks `/settle` again
 *   (the facilitator replays or resumes its record) and is served the kept repair once it settled.
 * - **Aborted requests.** When the buyer disconnects before the repair is ready, nothing is settled.
 * - **Unanswered settlements.** @x402/core reports a `/settle` that failed in transit (no answer, a
 *   timeout, a body that is not a SettleResponse) as a failure with no transaction, like one the
 *   facilitator refused; the facilitator client is watched per settlement so that such a payment
 *   is kept pending, its nonce reserved, rather than freed while it may have settled.
 *
 * - **Restarts.** Records are in memory, at most {@link MAX_KEPT_REPAIRS} repairs and
 *   {@link MAX_KEPT_BYTES} bytes (the oldest go first; their payments stay used), so a restart
 *   forgets them. As tab-gate does, a payment the facilitator reports settled that this process
 *   holds no record of never had its repair delivered here: it is served once, without settling
 *   again, and then kept and bound to its header as any delivered repair. Only a payment that
 *   carries the buyer's payment identifier (not on chain, so a header rebuilt from the public
 *   transaction does not carry it; the facilitator reports a settlement only for the identifier
 *   and the requirements it settled) and whose transaction expired at most
 *   {@link SETTLED_REDEEM_MS} ago is served this way; any other settled payment is refused as
 *   already used. A payment this process delivered stays used for {@link DELIVERY_RETENTION_MS},
 *   longer than that window lasts, so it is never served twice by one process.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { accountAddressFromBase58, jcs, sha256, toHex } from '@opentab/codec';
import { ExactConcordiumScheme } from '@x402/concordium/exact/server';
import type { HTTPAdapter, HTTPRequestContext, HTTPResponseInstructions } from '@x402/core/http';
import { decodePaymentSignatureHeader, encodePaymentResponseHeader, x402HTTPResourceServer } from '@x402/core/http';
import { type FacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { type Network, type PaymentPayload, type PaymentRequirements, SettleError } from '@x402/core/types';
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';

export interface ExactOnlyOptions {
  /** `HTTPFacilitatorClient` over FACILITATOR_URL in production. */
  readonly facilitator: FacilitatorClient;
  /** CAIP-2 network, e.g. `ccd:4221332d34e1694168c2a0c0b3fd0f27`. */
  readonly network: string;
  /** The seller's registry agentWallet (the facilitator checks it against `sellerToken`). */
  readonly payTo: string;
  readonly sellerToken: bigint;
  readonly priceMicroCcd: bigint;
  /** `"METHOD /path"`. */
  readonly route: string;
  /** The absolute public URL of the resource. */
  readonly resourceUrl: string;
  readonly description: string;
  /** Default 300. */
  readonly maxTimeoutSeconds?: number;
  /** Default `Date.now` (the restart rule reads the payment's expiry against it). */
  readonly now?: () => number;
}

/**
 * How long a sender nonce stays reserved after a call whose payment settled, or may have settled:
 * longer than the latest transaction expiry the facilitator accepts (600 s), as in tab-gate.
 */
export const NONCE_HOLD_MS = 15 * 60_000;
/** Unsettled answers that asked the model a payer account may have per {@link ATTEMPT_WINDOW_MS}. */
export const UNSETTLED_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_MS = 15 * 60_000;
/**
 * Unsettled answers that asked the model all payers together may have per
 * {@link GLOBAL_ATTEMPT_WINDOW_MS}, past which only payers with a settled repair are served.
 */
export const UNSETTLED_GLOBAL_ATTEMPTS = 20;
export const GLOBAL_ATTEMPT_WINDOW_MS = 3_600_000;
/** How long a payment id stays used, and a delivered repair is kept for its buyer's re-sends. */
export const DELIVERY_RETENTION_MS = 3_600_000;
/**
 * How long after its transaction's expiry a payment the facilitator settled, and this process has
 * no record of, is still served once (a restart). Shorter than {@link DELIVERY_RETENTION_MS} less
 * the facilitator's longest expiry (600 s), so a payment delivered here is still recorded as used.
 */
export const SETTLED_REDEEM_MS = 30 * 60_000;
/** Repairs kept at most (the oldest go first; their payments stay used). */
export const MAX_KEPT_REPAIRS = 256;
/** Bytes of kept repair bodies at most (the oldest go first). */
export const MAX_KEPT_BYTES = 16 << 20;
/** Payer accounts whose unsettled attempts are tracked at most (the oldest go first). */
const MAX_PAYERS = 10_000;
/**
 * Set by the repair route on an answer whose repair asked the model; the middleware counts an
 * unsettled one against its payer and removes the header, so the buyer never sees it.
 */
export const MODEL_CALL_HEADER = 'x-notary-model-call';

/** A repair kept with the payment that bought it. */
export interface KeptRepair {
  /** {@link exactPaymentBinding} of the header the buyer sent. */
  readonly binding: string;
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
  /** `pending`: settlement outcome unknown; `delivered`: settled, with its headers. */
  readonly state: 'pending' | 'delivered';
  readonly headers: Readonly<Record<string, string>>;
  /** What to settle again (pending only). */
  readonly settle: { readonly payload: PaymentPayload; readonly requirements: PaymentRequirements; readonly extensions: Record<string, unknown> | undefined } | null;
}

/**
 * Whether a repair may run: refused because the payer had {@link UNSETTLED_ATTEMPTS} (`payer`), or
 * because all payers together had {@link UNSETTLED_GLOBAL_ATTEMPTS} and this payer settled none yet
 * (`new_payers`).
 */
export type AttemptCheck = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number; readonly scope: 'payer' | 'new_payers' };

/**
 * Which payments are being served or were delivered (by payload hash, and by settlement tx), the
 * sender nonces they reserve, each payer's unsettled model calls, and the repairs kept for re-sends.
 */
export class PaymentLog {
  readonly #serving = new Set<string>();
  /** Payment ids (and `tx:<hash>`) in the order they were used. */
  readonly #used = new Map<string, number>();
  /** Kept repairs by payment id, oldest first. */
  readonly #kept = new Map<string, { readonly at: number; readonly repair: KeptRepair }>();
  #keptBytes = 0;
  /** Nonces of calls in flight: nonce → payment id. */
  readonly #inFlight = new Map<string, string>();
  /** Nonces held after their call ended, in order of expiry. */
  readonly #held = new Map<string, { readonly id: string; readonly until: number }>();
  /** Per payer account, when each of its unsettled model calls ended (oldest first). */
  readonly #attempts = new Map<string, number[]>();
  /** When every unsettled model call of any payer ended, within {@link GLOBAL_ATTEMPT_WINDOW_MS} (oldest first). */
  #allAttempts: number[] = [];
  /** Payer accounts with a settled repair (most recent last). */
  readonly #settledPayers = new Set<string>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  claim(id: string): boolean {
    this.#prune();
    if (this.#serving.has(id) || this.#used.has(id)) return false;
    this.#serving.add(id);
    return true;
  }

  release(id: string): void {
    this.#serving.delete(id);
  }

  /**
   * Records a payment's call as delivered, with the repair kept for its buyer's re-sends. False when
   * the settlement transaction already paid for another delivered call (nothing is kept then).
   */
  consume(id: string, transaction: string, repair: KeptRepair | null = null): boolean {
    this.#serving.delete(id);
    this.forget(id);
    const tx = transaction === '' ? null : `tx:${transaction.toLowerCase()}`;
    if (tx !== null && this.#used.has(tx)) return false;
    const at = this.#now();
    this.#used.set(id, at);
    if (tx !== null) this.#used.set(tx, at);
    if (repair !== null) this.keep(id, repair);
    return true;
  }

  /** The repair kept for a payment (delivered, or pending settlement), or null. */
  kept(id: string): KeptRepair | null {
    this.#prune();
    return this.#kept.get(id)?.repair ?? null;
  }

  /** Keeps a payment's repair (pending: the same header sent again settles it again). */
  keep(id: string, repair: KeptRepair): void {
    this.forget(id);
    this.#kept.set(id, { at: this.#now(), repair });
    this.#keptBytes += repair.body.length;
    for (const [k, v] of this.#kept) {
      if (this.#kept.size <= MAX_KEPT_REPAIRS && this.#keptBytes <= MAX_KEPT_BYTES) break;
      this.#kept.delete(k);
      this.#keptBytes -= v.repair.body.length;
    }
  }

  /** Drops a payment's kept repair (a pending one whose payment moved nothing may be used again). */
  forget(id: string): void {
    const k = this.#kept.get(id);
    if (k === undefined) return;
    this.#kept.delete(id);
    this.#keptBytes -= k.repair.body.length;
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

  /** Whether `payer` may have another repair run, and if not, in how many seconds it may. */
  checkAttempts(payer: string): AttemptCheck {
    const now = this.#now();
    const open = this.#open(payer, now);
    if (open.length >= UNSETTLED_ATTEMPTS) {
      // Calls in flight when the limit was reached may have gone over it: wait until enough expire.
      const freeing = open[open.length - UNSETTLED_ATTEMPTS] as number;
      return { ok: false, scope: 'payer', retryAfterSeconds: Math.max(1, Math.ceil((freeing + ATTEMPT_WINDOW_MS - now) / 1000)) };
    }
    if (this.#settledPayers.has(payer)) return { ok: true };
    const all = this.#openAll(now);
    if (all.length < UNSETTLED_GLOBAL_ATTEMPTS) return { ok: true };
    const freeing = all[all.length - UNSETTLED_GLOBAL_ATTEMPTS] as number;
    return { ok: false, scope: 'new_payers', retryAfterSeconds: Math.max(1, Math.ceil((freeing + GLOBAL_ATTEMPT_WINDOW_MS - now) / 1000)) };
  }

  /** Records a settled repair of `payer`: past the global budget of unsettled model calls it is still served. */
  countSettled(payer: string): void {
    this.#settledPayers.delete(payer);
    this.#settledPayers.add(payer);
    for (const key of this.#settledPayers) {
      if (this.#settledPayers.size <= MAX_PAYERS) break;
      this.#settledPayers.delete(key);
    }
  }

  #openAll(now: number): number[] {
    this.#allAttempts = this.#allAttempts.filter((at) => at > now - GLOBAL_ATTEMPT_WINDOW_MS);
    return this.#allAttempts;
  }

  /** Counts one unsettled answer that asked the model against `payer` (and against all payers together). */
  countAttempt(payer: string): void {
    const now = this.#now();
    this.#openAll(now).push(now);
    const open = this.#open(payer, now);
    open.push(now);
    this.#attempts.delete(payer);
    this.#attempts.set(payer, open);
    for (const key of this.#attempts.keys()) {
      if (this.#attempts.size <= MAX_PAYERS) break;
      this.#attempts.delete(key);
    }
  }

  #open(payer: string, now: number): number[] {
    return (this.#attempts.get(payer) ?? []).filter((at) => at > now - ATTEMPT_WINDOW_MS);
  }

  #prune(): void {
    const cutoff = this.#now() - DELIVERY_RETENTION_MS;
    for (const [k, at] of this.#used) {
      if (at > cutoff) break;
      this.#used.delete(k);
    }
    for (const [k, v] of this.#kept) {
      if (v.at > cutoff) break;
      this.#kept.delete(k);
      this.#keptBytes -= v.repair.body.length;
    }
  }
}

function paymentId(p: PaymentPayload): string {
  return toHex(sha256(jcs(p.payload)));
}

/**
 * What a kept repair is served for: hex SHA-256 of the JCS form of the whole payment header (its
 * accepted offer, signed payload and extensions, the buyer's payment identifier among them). The
 * signed payload alone is public once the transfer is on chain; the whole header is not.
 */
export function exactPaymentBinding(p: PaymentPayload): string {
  return toHex(sha256(jcs(p)));
}

// What the transaction JSON of @x402/concordium's client carries (web-sdk `Transaction.toJSON`):
// the sender as Base58Check, the nonce as a number (a decimal string above 2^53).
const u64 = z.union([z.number().int().nonnegative(), z.string().regex(/^[0-9]{1,20}$/)]);
const nonceSchema = z
  .object({
    signedTransaction: z.object({ header: z.object({ sender: z.string().max(64), nonce: u64 }).loose() }).loose(),
  })
  .loose();
const expirySchema = z.object({ signedTransaction: z.object({ header: z.object({ expiry: u64 }).loose() }).loose() }).loose();

/** The expiry of an exact payment's transaction, in ms since the epoch, or null when it names none. */
export function exactExpiryMs(p: { readonly payload: unknown }): number | null {
  const parsed = expirySchema.safeParse(p.payload);
  if (!parsed.success) return null;
  const ms = Number(parsed.data.signedTransaction.header.expiry) * 1000;
  return Number.isSafeInteger(ms) ? ms : null;
}

/** The buyer's payment identifier (`payment-identifier`), which is not on chain, or null. */
function paymentIdentifier(p: { readonly extensions?: Readonly<Record<string, unknown>> | undefined }): string | null {
  const id = (p.extensions?.['payment-identifier'] as { readonly info?: { readonly id?: unknown } } | null | undefined)?.info?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * The payer account and sender nonce of an exact payment: `<hex of the sender's first 29 bytes>`
 * (every alias of an account is one account) and `<that>:<nonce>`, as tab-gate's `exactNonceKey`
 * reads them. Null when the payment names no readable sender and nonce.
 */
export function exactSender(p: Pick<PaymentPayload, 'payload'>): { readonly payer: string; readonly nonce: string } | null {
  const parsed = nonceSchema.safeParse(p.payload);
  if (!parsed.success) return null;
  const { sender, nonce } = parsed.data.signedTransaction.header;
  try {
    const payer = toHex(accountAddressFromBase58(sender).subarray(0, 29));
    return { payer, nonce: `${payer}:${BigInt(nonce)}` };
  } catch {
    return null;
  }
}

/** The payment header's id and binding, or null when it is not a payment header. */
function sentPayment(header: string | undefined): { readonly id: string; readonly binding: string } | null {
  if (header === undefined || header.length > 16 * 1024) return null;
  try {
    const p = decodePaymentSignatureHeader(header);
    return { id: paymentId(p), binding: exactPaymentBinding(p) };
  } catch {
    return null;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function refused(message: string, headers: Record<string, string> = {}): Response {
  return json(402, { error: 'exact_payment_refused', message }, headers);
}

const nonceInUse = (): Response => json(409, { error: 'exact_payment_refused', message: 'nonce_in_use' });

function fromInstructions(r: HTTPResponseInstructions): Response {
  const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
  return new Response(body, { status: r.status, headers: r.headers });
}

function served(r: KeptRepair): Response {
  return new Response(r.body, { status: r.status, headers: { 'content-type': r.contentType, ...r.headers } });
}

/** Replaces the handler's response; its body is never released. */
function replace(c: Context, res: Response): void {
  const withheld = c.res.body;
  if (withheld !== null && !withheld.locked) void withheld.cancel().catch(() => undefined);
  (c as unknown as { res: Response | undefined }).res = undefined;
  c.res = res;
}

/** Whether the handler marked its answer as having asked the model; the mark is removed. */
function takeModelMark(c: Context): boolean {
  if (!c.res.headers.has(MODEL_CALL_HEADER)) return false;
  try {
    c.res.headers.delete(MODEL_CALL_HEADER);
  } catch {
    // Immutable headers: rebuild the response without the mark.
    const headers = new Headers(c.res.headers);
    headers.delete(MODEL_CALL_HEADER);
    const res = new Response(c.res.body, { status: c.res.status, headers });
    (c as unknown as { res: Response | undefined }).res = undefined;
    c.res = res;
  }
  return true;
}

/** Per settlement: set when `/settle` gave no SettleResponse (lost, timed out, unreadable). */
const settleWatch = new AsyncLocalStorage<{ unanswered: boolean }>();

/** A settlement `/verify` reported for the payment of a request (the facilitator settled it earlier). */
interface ReportedSettlement {
  readonly transaction: string;
  readonly payer: string | undefined;
}

/** Per request: the settlement `/verify` reported, if any. */
const verifyWatch = new AsyncLocalStorage<{ reported: ReportedSettlement | null }>();

/** The settlement a `/verify` answer reports (`extra.settled` with its transaction), or null. */
function reportedSettlement(r: { readonly isValid: boolean; readonly payer?: string | undefined; readonly extra?: Record<string, unknown> | undefined }): ReportedSettlement | 'no_transaction' | null {
  if (!r.isValid || r.extra?.['settled'] !== true) return null;
  const tx = r.extra['transaction'];
  if (typeof tx !== 'string' || tx === '') return 'no_transaction';
  return { transaction: tx.slice(0, 128), payer: r.payer === undefined || r.payer === '' ? undefined : r.payer.slice(0, 128) };
}

/**
 * The facilitator, with each `/settle` that gave no SettleResponse recorded in {@link settleWatch}
 * and each settlement `/verify` reports recorded in {@link verifyWatch}.
 */
function watched(f: FacilitatorClient): FacilitatorClient {
  return {
    getSupported: () => f.getSupported(),
    verify: async (p, r) => {
      const res = await f.verify(p, r);
      const w = verifyWatch.getStore();
      const reported = reportedSettlement(res);
      if (w !== undefined && reported !== null && reported !== 'no_transaction') w.reported = reported;
      return res;
    },
    settle: async (p, r) => {
      try {
        return await f.settle(p, r);
      } catch (e) {
        // A SettleError carries the facilitator's own SettleResponse: it answered.
        const w = settleWatch.getStore();
        if (w !== undefined && !(e instanceof SettleError)) w.unanswered = true;
        throw e;
      }
    },
  };
}

/**
 * Builds the middleware; it fetches the facilitator's `/supported` first (the sponsor that pays the
 * fee becomes `extra.feePayer`). Requests to other routes pass through.
 */
export async function exactOnly(opts: ExactOnlyOptions, log: PaymentLog = new PaymentLog()): Promise<MiddlewareHandler> {
  const network = opts.network as Network;
  const now = opts.now ?? Date.now;
  /** Whether a payment the facilitator settled may be served once here (see **Restarts**). */
  const redeemable = (p: { readonly payload: unknown; readonly extensions?: Readonly<Record<string, unknown>> | undefined }): boolean => {
    const expiry = exactExpiryMs(p);
    return paymentIdentifier(p) !== null && expiry !== null && expiry >= now() - SETTLED_REDEEM_MS;
  };
  const server = new x402ResourceServer(watched(opts.facilitator)).register(network, new ExactConcordiumScheme());
  server.onAfterVerify(async (ctx) => {
    const reported = reportedSettlement(ctx.result);
    if (reported === 'no_transaction' || (reported !== null && !redeemable(ctx.paymentPayload))) {
      return { abort: true, reason: 'payment_already_used', message: 'this payment already paid for a call' };
    }
    return undefined;
  });
  const http = new x402HTTPResourceServer(server, {
    [opts.route]: {
      accepts: {
        scheme: 'exact',
        network,
        payTo: opts.payTo,
        price: { amount: opts.priceMicroCcd.toString(), asset: 'CCD' },
        maxTimeoutSeconds: opts.maxTimeoutSeconds ?? 300,
        extra: { sellerToken: opts.sellerToken.toString() },
      },
      resource: opts.resourceUrl,
      description: opts.description,
      mimeType: 'application/json',
    },
  });
  await http.initialize();

  type Settled = Awaited<ReturnType<typeof http.processSettlement>>;
  /** Asks `/settle`; `answered: false` when the facilitator gave no SettleResponse (the outcome is unknown). */
  async function settle(s: NonNullable<KeptRepair['settle']>, context: HTTPRequestContext): Promise<{ readonly answered: false } | { readonly answered: true; readonly settled: Settled }> {
    const watch = { unanswered: false };
    try {
      const settled = await settleWatch.run(watch, () => http.processSettlement(s.payload, s.requirements, s.extensions, { request: context }));
      return !settled.success && watch.unanswered ? { answered: false } : { answered: true, settled };
    } catch {
      return { answered: false };
    }
  }

  /**
   * A pending repair sent again by its buyer: ask `/settle` again (the facilitator replays or
   * resumes its record; the transfer executes at most once) and serve the kept repair once settled.
   */
  async function resume(id: string, kept: KeptRepair, context: HTTPRequestContext): Promise<Response> {
    const s = kept.settle;
    if (s === null || !log.claim(id)) return refused('payment_already_used');
    const nonce = exactSender(s.payload)?.nonce ?? null;
    if (nonce !== null && !log.reserveNonce(nonce, id)) {
      log.release(id);
      return nonceInUse();
    }
    let onChain = true;
    try {
      const outcome = await settle(s, context);
      if (!outcome.answered) return refused('settlement_unavailable');
      const settled = outcome.settled;
      if (!settled.success) {
        if ((settled.transaction ?? '') === '') {
          // Nothing reached the chain: the payment may be used again, and the repair runs again.
          onChain = false;
          log.forget(id);
        }
        return refused(settled.errorReason, settled.headers);
      }
      const delivered: KeptRepair = { ...kept, state: 'delivered', headers: settled.headers, settle: null };
      if (!log.consume(id, settled.transaction, delivered)) return refused('payment_already_used');
      return served(delivered);
    } finally {
      log.release(id);
      if (nonce !== null) {
        if (onChain) log.holdNonce(nonce, id);
        else log.releaseNonce(nonce, id);
      }
    }
  }

  return async (c, next) => {
    // An API, not a page: never the browser paywall.
    const adapter: HTTPAdapter = {
      getHeader: (name) => c.req.header(name),
      getMethod: () => c.req.method,
      getPath: () => c.req.path,
      getUrl: () => opts.resourceUrl,
      getAcceptHeader: () => 'application/json',
      getUserAgent: () => c.req.header('user-agent') ?? '',
    };
    const context: HTTPRequestContext = { adapter, path: c.req.path, method: c.req.method };

    // A payment whose repair is kept here: served again for the header its buyer sent, refused for another.
    const sent = sentPayment(c.req.header('PAYMENT-SIGNATURE'));
    const kept = sent === null ? null : log.kept(sent.id);
    if (sent !== null && kept !== null) {
      if (kept.binding !== sent.binding) return refused('payment_already_used');
      return kept.state === 'delivered' ? served(kept) : resume(sent.id, kept, context);
    }

    const watch: { reported: ReportedSettlement | null } = { reported: null };
    let result;
    try {
      result = await verifyWatch.run(watch, () => http.processHTTPRequest(context));
    } catch {
      return json(503, { error: 'facilitator_unavailable', message: 'the facilitator did not answer; nothing was charged' });
    }
    if (result.type === 'no-payment-required') return next();
    if (result.type === 'payment-error') return fromInstructions(result.response);
    const verified = result;
    const cancel = (responseStatus: number): Promise<void> =>
      verified.cancellationDispatcher.cancel({ reason: 'handler_failed', responseStatus }).then(
        () => undefined,
        () => undefined,
      );
    // Keyed by the header as sent, so the same header sent again finds what is kept for it.
    const id = sent?.id ?? paymentId(verified.paymentPayload);
    const binding = sent?.binding ?? exactPaymentBinding(verified.paymentPayload);
    const sender = exactSender(verified.paymentPayload);
    if (sender === null) {
      await cancel(402);
      return refused('invalid_transaction_format');
    }
    // Verified (its signature included): from here on the payer is who the payment names.
    const allowed = log.checkAttempts(sender.payer);
    if (!allowed.ok) {
      await cancel(429);
      return json(
        429,
        {
          error: 'too_many_attempts',
          message:
            allowed.scope === 'payer'
              ? `this payer had ${UNSETTLED_ATTEMPTS} repairs that asked the model and were not settled in the last ${ATTEMPT_WINDOW_MS / 60_000} minutes; retry after ${allowed.retryAfterSeconds} s. Nothing was charged.`
              : `payers with no settled repair here had ${UNSETTLED_GLOBAL_ATTEMPTS} repairs that asked the model and were not settled in the last hour; payers that settled one are still served; retry after ${allowed.retryAfterSeconds} s. Nothing was charged.`,
          retryAfterSeconds: allowed.retryAfterSeconds,
        },
        { 'Retry-After': String(allowed.retryAfterSeconds) },
      );
    }
    if (!log.claim(id)) {
      await cancel(402);
      return refused('payment_already_used');
    }
    if (!log.reserveNonce(sender.nonce, id)) {
      log.release(id);
      await cancel(409);
      return nonceInUse();
    }
    /** Settled at the facilitator earlier, and unknown here (a restart): served once, not settled again. */
    const reported = watch.reported;
    /** Whether the payment is, or may be, on chain when this request ends (its nonce stays reserved). */
    let onChain = reported !== null;
    const aborted = (): Response =>
      json(503, {
        error: 'request_aborted',
        message: `the request ended before the repair was delivered; ${reported === null ? 'nothing was charged' : 'the payment is settled and can be sent again'}`,
      });
    let delivered = false;
    let modelCalled = false;
    try {
      await next();
      modelCalled = takeModelMark(c);
      if (c.res.status >= 400 || c.req.raw.signal.aborted) {
        await cancel(c.res.status);
        // The buyer is gone: nothing is settled, and the repair is not released.
        if (c.req.raw.signal.aborted) replace(c, aborted());
        return;
      }
      const contentType = c.res.headers.get('content-type') ?? 'application/json';
      const status = c.res.status;
      const body = await c.res.text();
      if (c.req.raw.signal.aborted) {
        await cancel(status);
        replace(c, aborted());
        return;
      }
      const toSettle = { payload: verified.paymentPayload, requirements: verified.paymentRequirements, extensions: verified.declaredExtensions };
      const repair = (state: KeptRepair['state'], headers: Readonly<Record<string, string>>): KeptRepair => ({
        binding,
        status,
        contentType,
        body,
        state,
        headers,
        settle: state === 'pending' ? toSettle : null,
      });
      if (reported !== null) {
        delivered = true;
        const settlement = encodePaymentResponseHeader({
          success: true,
          transaction: reported.transaction,
          network: verified.paymentRequirements.network,
          ...(reported.payer === undefined ? {} : { payer: reported.payer }),
        });
        const out = repair('delivered', { 'PAYMENT-RESPONSE': settlement });
        replace(c, log.consume(id, reported.transaction, out) ? served(out) : refused('payment_already_used'));
        return;
      }
      onChain = true;
      const outcome = await settle(toSettle, context);
      if (!outcome.answered) {
        // The facilitator may still settle it: its ledger has the outcome, and the same header asks again.
        log.keep(id, repair('pending', {}));
        replace(c, refused('settlement_unavailable'));
        return;
      }
      const settled = outcome.settled;
      if (!settled.success) {
        // Submitted but not confirmed: it may still move the CCD; the same header asks again.
        if ((settled.transaction ?? '') !== '') log.keep(id, repair('pending', {}));
        else onChain = false;
        replace(c, refused(settled.errorReason, settled.headers));
        return;
      }
      delivered = true;
      const out = repair('delivered', settled.headers);
      if (!log.consume(id, settled.transaction, out)) {
        replace(c, refused('payment_already_used'));
        return;
      }
      replace(c, served(out));
    } finally {
      if (!delivered) {
        log.release(id);
        if (modelCalled) log.countAttempt(sender.payer);
      } else {
        log.countSettled(sender.payer);
      }
      if (onChain) log.holdNonce(sender.nonce, id);
      else log.releaseNonce(sender.nonce, id);
    }
  };
}
