/**
 * Hono integration: {@link tabPayment} puts a route on tabs, {@link tabCloseHandler} serves
 * `POST /tab/:id/close` and {@link tabStatusHandler} serves `GET /tab/:id` (spec §4).
 *
 * A tab call: the middleware decodes PAYMENT-SIGNATURE, reads the request body (bounded), asks the
 * engine to admit the voucher, runs the route, buffers its response (bounded) to hash it, signs the
 * receipt and returns the response with PAYMENT-RESPONSE. Every admitted call gets a receipt, also
 * when the route fails (then it is charged by `charge`, 0 by default), and when its body is too large
 * or fails part way (a 502 charged 0), so the buyer's lane moves on.
 * A route that answers but should not cost its full price (a partial or degraded answer) states
 * its charge in {@link CHARGE_HEADER}; the header never reaches the buyer.
 */
import { caip2FromGenesis, type ReceiptV1, toHex } from '@opentab/codec';
import { TAB_AUTH_HEADER } from '@opentab/keyd';
import type { PaymentRequirements, ResourceInfo } from '@x402/core/types';
import type { Context, Handler, MiddlewareHandler } from 'hono';
import type { BeginResult, CallTicket, CompletedCall, SellerEngine } from './engine.js';
import { SellerError } from './errors.js';
import { laneReceiptJSON, type LaneReceiptJSON, type SignedReceipt } from './lanes.js';
import type { StoredResponse } from './store/types.js';
import { readHashed } from './util/readHashed.js';
import { readLimited } from './util/readLimited.js';
import {
  BATCH_SETTLEMENT_SCHEME,
  batchSettlementRequirement,
  CCD_TAB_BINDING,
  CHARGE_HEADER,
  decodePaymentHeader,
  encodePaymentRequired,
  encodePaymentResponse,
  MAX_CLOSE_BODY_BYTES,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  parseCloseRequest,
  parseTabPayment,
  parseU64Param,
  paymentRequired,
  statedCharge,
} from './wire.js';

/** What the middleware records about a paid call in `c.var.opentab`. */
export interface PaidCall {
  readonly tabId: bigint;
  readonly lane: number;
  readonly seq: bigint;
  /** hex(commitment_id) */
  readonly commitmentId: string;
  readonly price: bigint;
}

export interface TabPaymentEnv {
  Variables: { opentab: PaidCall };
}

/** {@link TabPaymentOptions.maxResponseBytes} when unset: 8 MiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 8 << 20;

export interface ChargeInput {
  readonly status: number;
  readonly body: Uint8Array;
  /** The route price: the most this call may charge. */
  readonly price: bigint;
  /** The charge the route stated in {@link CHARGE_HEADER}, or null when it stated none. */
  readonly stated: bigint | null;
}

export interface TabPaymentOptions {
  readonly engine: SellerEngine;
  /** The most one call to this route costs, in microCCD (fixed, or computed per request). */
  readonly price: bigint | ((c: Context) => bigint | Promise<bigint>);
  /**
   * The amount actually charged once the route answered; clamped to `[0, price]`. Default: for
   * status < 400 the charge the route stated ({@link CHARGE_HEADER}) or else the price; 0 otherwise.
   */
  readonly charge?: (input: ChargeInput) => bigint;
  /** What the 402 offers. */
  readonly offer: {
    /** The seller's registry agentWallet (Base58Check). */
    readonly payTo: string;
    readonly termsUrl: string;
    readonly maxTimeoutSeconds?: number;
    /** An `exact` accept to list first (built by the caller, e.g. with the facilitator's /supported). */
    readonly exact?: (c: Context, price: bigint) => PaymentRequirements | undefined;
    /**
     * The URL the 402 names as its resource (`resource.url`): the one buyers dial. Default: the
     * request URL as this process received it, which behind a proxy or an edge is a private one.
     */
    readonly resourceUrl?: (c: Context) => string;
  };
  /**
   * Requests without a batch-settlement payment: `reject` answers 402 (default); `next` passes them
   * on, so another payment middleware (x402 exact) can handle them.
   */
  readonly unpaid?: 'reject' | 'next';
  /** Path and query that `request_hash` binds. Default: the request URL's pathname + search. */
  readonly pathAndQuery?: (c: Context) => string;
  /** Default 1 MiB. */
  readonly maxRequestBytes?: number;
  /** Larger responses are replaced by a 502 charged 0. Default {@link DEFAULT_MAX_RESPONSE_BYTES}. */
  readonly maxResponseBytes?: number;
  /** Responses up to this size are kept for voucher replays. Default 256 KiB. */
  readonly maxRetainedResponseBytes?: number;
  /**
   * Called once for each receipt this middleware signs and stores (never for a replayed voucher),
   * e.g. to count charged calls. A callback that throws is ignored.
   */
  readonly onReceipt?: (receipt: ReceiptV1, c: Context) => void;
}

const defaultCharge = ({ status, price, stated }: ChargeInput): bigint => (status < 400 ? (stated ?? price) : 0n);

const TOO_LARGE_BODY = new TextEncoder().encode(
  JSON.stringify({ error: 'response_too_large', message: 'the response exceeded the seller limit' }),
);

const FAILED_BODY = new TextEncoder().encode(
  JSON.stringify({ error: 'upstream_failed', message: 'the response failed before it was complete; nothing was charged' }),
);

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Replaces the context response without inheriting the previous one's headers. */
function replaceResponse(c: Context, res: Response): void {
  (c as unknown as { res: Response | undefined }).res = undefined;
  c.res = res;
}

function responseFrom(stored: StoredResponse, receipt: SignedReceipt, base?: Headers): Response {
  const headers = new Headers(base);
  headers.delete('content-length');
  headers.delete(CHARGE_HEADER);
  if (stored.contentType === null) headers.delete('content-type');
  else headers.set('content-type', stored.contentType);
  headers.set(PAYMENT_RESPONSE_HEADER, encodePaymentResponse(receipt));
  return new Response(stored.status === 204 || stored.status === 304 ? null : stored.body, { status: stored.status, headers });
}

function replayResponse(receipt: SignedReceipt, stored: StoredResponse | null): Response {
  if (stored !== null) return responseFrom(stored, receipt);
  return json(
    409,
    { error: 'response_not_retained', message: 'this voucher was already answered; its response was not kept' },
    { [PAYMENT_RESPONSE_HEADER]: encodePaymentResponse(receipt) },
  );
}

/** Puts a route on tabs (spec §4). */
export function tabPayment(opts: TabPaymentOptions): MiddlewareHandler<TabPaymentEnv> {
  const engine = opts.engine;
  const network = caip2FromGenesis(engine.config.genesis);
  const charge = opts.charge ?? defaultCharge;
  const maxRequest = opts.maxRequestBytes ?? 1 << 20;
  const maxResponse = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxRetained = opts.maxRetainedResponseBytes ?? 256 << 10;
  const pathOf = opts.pathAndQuery ?? ((c: Context) => {
    const u = new URL(c.req.url);
    return u.pathname + u.search;
  });

  function accepts(c: Context, price: bigint): PaymentRequirements[] {
    const exact = opts.offer.exact?.(c, price);
    const batch = batchSettlementRequirement({
      network,
      bureau: engine.config.bureau,
      sellerToken: engine.config.sellerToken,
      payTo: opts.offer.payTo,
      termsUrl: opts.offer.termsUrl,
      maxPricePerCall: price,
      ...(opts.offer.maxTimeoutSeconds === undefined ? {} : { maxTimeoutSeconds: opts.offer.maxTimeoutSeconds }),
    });
    return exact === undefined ? [batch] : [exact, batch];
  }

  function refuse(c: Context, price: bigint, err: SellerError): Response {
    if (err.status !== 402) return json(err.status, err.toJSON());
    const resource: ResourceInfo = { url: opts.offer.resourceUrl?.(c) ?? c.req.url };
    const corrective = err.code === 'lane_out_of_sync' ? correctiveExtension(err) : undefined;
    const pr = paymentRequired(resource, accepts(c, price), err.code, corrective);
    return json(402, err.toJSON(), { [PAYMENT_REQUIRED_HEADER]: encodePaymentRequired(pr) });
  }

  return async (c, next) => {
    let price: bigint;
    try {
      price = typeof opts.price === 'bigint' ? opts.price : await opts.price(c);
    } catch (e) {
      return json(500, { error: 'price_unavailable', message: (e as Error).message });
    }
    const header = c.req.header(PAYMENT_SIGNATURE_HEADER);
    if (header === undefined) {
      if (opts.unpaid === 'next') return next();
      // Name only the ways this route can be paid: a seller without an exact accept takes tabs only.
      const ways = opts.offer.exact?.(c, price) === undefined ? 'open a tab' : 'open a tab or pay exact';
      return refuse(c, price, new SellerError(402, 'payment_required', `this route is paid; ${ways}`));
    }

    let ticket: CallTicket;
    try {
      const decoded = decodePaymentHeader(header);
      if (decoded.scheme !== BATCH_SETTLEMENT_SCHEME) {
        if (opts.unpaid === 'next') return next();
        throw new SellerError(402, 'unsupported_scheme', `this route takes ${BATCH_SETTLEMENT_SCHEME} payments`);
      }
      if (decoded.network !== network) throw new SellerError(402, 'wrong_network', `this seller is on ${network}`);
      const payment = parseTabPayment(decoded.payload);
      const body = await readRequestBody(c, maxRequest);
      const begun: BeginResult = await engine.begin(payment, { method: c.req.method, pathAndQuery: pathOf(c), body }, price);
      if (begun.kind === 'replay') return replayResponse(begun.receipt, begun.response);
      ticket = begun.ticket;
    } catch (e) {
      if (e instanceof SellerError) return refuse(c, price, e);
      throw e;
    }

    const v = ticket.voucher;
    c.set('opentab', { tabId: v.tabId, lane: v.lane, seq: v.seq, commitmentId: toHex(ticket.commitmentId), price });
    await next();

    // The receipt (in a header) hashes the whole body, so a paid body is read before anything is
    // sent: chunk by chunk, hashed as it arrives, and cut off (stream cancelled) past the bound. A
    // body that fails part way (the upstream reset, or its timeout fired while it streamed) is a
    // 502 charged 0, receipted like any other answer, so the lane moves on at once.
    const routed = c.res;
    let read: Awaited<ReturnType<typeof readHashed>> | 'failed';
    try {
      read = await readHashed(routed.body, maxResponse);
    } catch {
      read = 'failed';
    }
    const stored: StoredResponse =
      read === null
        ? { status: 502, contentType: 'application/json', body: TOO_LARGE_BODY }
        : read === 'failed'
          ? { status: 502, contentType: 'application/json', body: FAILED_BODY }
          : { status: routed.status, contentType: routed.headers.get('content-type'), body: read.body };
    const whole = read !== null && read !== 'failed' ? read : null;
    const charged = whole === null ? 0n : charge({ status: stored.status, body: stored.body, price, stated: statedCharge(routed.headers) });
    let done: CompletedCall;
    try {
      done = await engine.complete(ticket, {
        charge: charged,
        response: stored,
        retain: stored.body.byteLength <= maxRetained,
        ...(whole === null ? {} : { responseHash: whole.hash }),
      });
    } catch (e) {
      replaceResponse(c, json(503, { error: 'receipt_unavailable', message: (e as Error).message }));
      return;
    }
    if (done.fresh && opts.onReceipt !== undefined) {
      try {
        opts.onReceipt(done.receipt.receipt, c);
      } catch {
        // Metrics never change an answer.
      }
    }
    const base = whole === null ? undefined : routed.headers;
    replaceResponse(c, done.fresh ? responseFrom(stored, done.receipt, base) : replayResponse(done.receipt, done.response));
  };
}

/**
 * Reads the request body with a size bound and leaves it in Hono's body cache, so the route can
 * still call `c.req.json()`, `c.req.text()` or `c.req.arrayBuffer()`.
 */
async function readRequestBody(c: Context, limit: number): Promise<Uint8Array> {
  const tooLarge = () => new SellerError(413, 'request_too_large', `request bodies are limited to ${limit} bytes`);
  const declared = c.req.header('content-length');
  if (declared !== undefined && (!/^[0-9]{1,15}$/.test(declared) || Number(declared) > limit)) throw tooLarge();
  const body = await readLimited(c.req.raw.body, limit);
  if (body === null) throw tooLarge();
  const copy = body.slice().buffer;
  // Hono keeps body promises in bodyCache (typed as the resolved values).
  c.req.bodyCache.arrayBuffer = Promise.resolve(copy) as unknown as ArrayBuffer;
  return body;
}

/** The voucher's lane from a lane_out_of_sync error, for the PAYMENT-REQUIRED extension (the body has all lanes). */
function correctiveExtension(err: SellerError): Record<string, unknown> {
  const lanes = (err.details['lanes'] as LaneReceiptJSON[] | undefined) ?? [];
  const lane = err.details['lane'];
  return {
    [CCD_TAB_BINDING]: { corrective: { tabId: err.details['tabId'], lanes: lanes.filter((l) => l.lane === lane) } },
  };
}

/** `POST /tab/:id/close`: `{ ack, sig }` (200) or a corrective lane snapshot (409). */
export function tabCloseHandler(engine: SellerEngine): Handler {
  return async (c) => {
    try {
      const tabId = parseU64Param(c.req.param('id'), 'tab id');
      const declared = c.req.header('content-length');
      if (declared !== undefined && Number(declared) > MAX_CLOSE_BODY_BYTES) {
        throw new SellerError(413, 'request_too_large', `close bodies are limited to ${MAX_CLOSE_BODY_BYTES} bytes`);
      }
      const raw = await readLimited(c.req.raw.body, MAX_CLOSE_BODY_BYTES);
      if (raw === null) throw new SellerError(413, 'request_too_large', `close bodies are limited to ${MAX_CLOSE_BODY_BYTES} bytes`);
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as unknown;
      } catch {
        throw new SellerError(400, 'malformed_close', 'the body is not JSON');
      }
      const req = parseCloseRequest(body);
      const result = await engine.close(tabId, req.close, req.sig);
      if (result.kind === 'ack') return json(200, { ack: toHex(result.bytes), sig: toHex(result.sig) });
      return json(409, {
        error: 'close_mismatch',
        message: 'the close does not match the seller receipts; resync from these lanes',
        cycle: result.cycle,
        lanes: result.lanes.map(laneReceiptJSON),
        mismatches: result.mismatches,
      });
    } catch (e) {
      if (e instanceof SellerError) return json(e.status, e.toJSON());
      throw e;
    }
  };
}

/** Largest cycle `GET /tab/:id?cycle=` takes (a close names a u32 cycle). */
const MAX_CYCLE = 0xffff_ffffn;

/**
 * `GET /tab/:id`, for the tab's buyer only: receipted, settled and due amounts (decimal strings)
 * and the lane snapshot (each lane's last receipt with the buyer-signed voucher it answers). It
 * needs `CCD-TAB-AUTH: <hex(TabStatusRequestV1)>.<hex(sig)>` signed by the line's session key
 * ({@link SellerEngine.authorizeStatus}); anyone else gets `401 unauthorized`.
 *
 * `?cycle=<n>` asks for the snapshot as of the end of cycle n instead: `lanes` then holds each
 * lane's last receipt whose voucher was issued before that cycle ended (what a close of cycle n
 * states), and the body echoes `cycle`. A buyer that restarted reads it to close a finished cycle.
 */
export function tabStatusHandler(engine: SellerEngine): Handler {
  return async (c) => {
    try {
      const tabId = parseU64Param(c.req.param('id'), 'tab id');
      const query = c.req.query('cycle');
      const cycle = query === undefined ? undefined : parseU64Param(query, 'cycle');
      if (cycle !== undefined && cycle > MAX_CYCLE) throw new SellerError(400, 'malformed_request', 'cycle must be a u32 decimal');
      await engine.authorizeStatus(tabId, c.req.header(TAB_AUTH_HEADER));
      const s = await engine.tabStatus(tabId, cycle === undefined ? {} : { cycle });
      if (s === null) return json(404, { error: 'unknown_tab', message: `tab ${tabId} is not a tab of this seller` });
      const due = (d: typeof s.pastDue) =>
        d === null ? null : { cycle: d.cycle.toString(), amount: d.amount.toString(), graceEndsAt: d.graceEndsAt.toString() };
      return json(200, {
        tabId: s.tabId.toString(),
        status: s.status,
        currentCycle: s.currentCycle.toString(),
        limit: s.limit.toString(),
        receiptedTotal: s.receiptedTotal.toString(),
        settledTotal: s.settledTotal.toString(),
        outstanding: s.outstanding.toString(),
        settlementDue: due(s.settlementDue),
        pastDue: due(s.pastDue),
        ...(s.endOf === undefined ? { lanes: s.lanes.map(laneReceiptJSON) } : { cycle: s.endOf.cycle.toString(), lanes: s.endOf.lanes.map(laneReceiptJSON) }),
      });
    } catch (e) {
      if (e instanceof SellerError) return json(e.status, e.toJSON());
      throw e;
    }
  };
}
