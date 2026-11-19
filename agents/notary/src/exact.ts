/**
 * x402 `exact`-only payment for one route (the repair API), with @x402/core's resource server,
 * @x402/concordium's `exact` server scheme and our facilitator (services/facilitator API.md).
 *
 * Why not tab-gate: tab-gate offers one exact price for every priced route and accepts vouchers on
 * all of them, so a 20 CCD exact-only route next to 2 CCD tab-paid lint cannot be configured there.
 *
 * Flow: verify (facilitator `/verify`), run the handler, then settle (`/settle`) only when the
 * handler answered below 400; the body is released only once the settlement succeeded. One payment
 * pays for one call: the facilitator replays a recorded settlement idempotently, so a payment it
 * reports as already settled is refused, a payment already being served is refused, and a
 * settlement whose transaction already paid for a delivered call has its body withheld.
 */
import { jcs, sha256, toHex } from '@opentab/codec';
import { ExactConcordiumScheme } from '@x402/concordium/exact/server';
import type { HTTPAdapter, HTTPRequestContext, HTTPResponseInstructions } from '@x402/core/http';
import { x402HTTPResourceServer } from '@x402/core/http';
import { type FacilitatorClient, x402ResourceServer } from '@x402/core/server';
import type { Network, PaymentPayload } from '@x402/core/types';
import type { Context, MiddlewareHandler } from 'hono';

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
}

const USED_RETENTION_MS = 3_600_000;

/** Which payments are being served or were delivered (by payload hash, and by settlement tx). */
export class PaymentLog {
  readonly #serving = new Set<string>();
  readonly #used = new Map<string, number>();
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

  /** False when the settlement transaction already paid for another delivered call. */
  consume(id: string, transaction: string): boolean {
    this.#serving.delete(id);
    const tx = transaction === '' ? null : `tx:${transaction.toLowerCase()}`;
    if (tx !== null && this.#used.has(tx)) return false;
    const at = this.#now();
    this.#used.set(id, at);
    if (tx !== null) this.#used.set(tx, at);
    return true;
  }

  #prune(): void {
    const cutoff = this.#now() - USED_RETENTION_MS;
    for (const [k, at] of this.#used) {
      if (at > cutoff) break;
      this.#used.delete(k);
    }
  }
}

function paymentId(p: PaymentPayload): string {
  return toHex(sha256(jcs(p.payload)));
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function fromInstructions(r: HTTPResponseInstructions): Response {
  const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
  return new Response(body, { status: r.status, headers: r.headers });
}

/** Replaces the handler's response; its body is never released. */
function replace(c: Context, res: Response): void {
  const withheld = c.res.body;
  if (withheld !== null && !withheld.locked) void withheld.cancel().catch(() => undefined);
  (c as unknown as { res: Response | undefined }).res = undefined;
  c.res = res;
}

/**
 * Builds the middleware; it fetches the facilitator's `/supported` first (the sponsor that pays the
 * fee becomes `extra.feePayer`). Requests to other routes pass through.
 */
export async function exactOnly(opts: ExactOnlyOptions, log: PaymentLog = new PaymentLog()): Promise<MiddlewareHandler> {
  const network = opts.network as Network;
  const server = new x402ResourceServer(opts.facilitator).register(network, new ExactConcordiumScheme());
  server.onAfterVerify(async (ctx) => {
    const extra = ctx.result.extra;
    if (ctx.result.isValid && extra !== undefined && extra['settled'] === true) {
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
    let result;
    try {
      result = await http.processHTTPRequest(context);
    } catch {
      return json(503, { error: 'facilitator_unavailable', message: 'the facilitator did not answer; nothing was charged' });
    }
    if (result.type === 'no-payment-required') return next();
    if (result.type === 'payment-error') return fromInstructions(result.response);
    const id = paymentId(result.paymentPayload);
    if (!log.claim(id)) return json(402, { error: 'exact_payment_refused', message: 'payment_already_used' });
    let delivered = false;
    try {
      await next();
      if (c.res.status >= 400) {
        await result.cancellationDispatcher.cancel({ reason: 'handler_failed', responseStatus: c.res.status }).catch(() => undefined);
        return;
      }
      let settled;
      try {
        settled = await http.processSettlement(result.paymentPayload, result.paymentRequirements, result.declaredExtensions, { request: context });
      } catch {
        replace(c, json(402, { error: 'exact_payment_refused', message: 'settlement_unavailable' }));
        return;
      }
      if (!settled.success) {
        replace(c, json(402, { error: 'exact_payment_refused', message: settled.errorReason }, settled.headers));
        return;
      }
      delivered = true;
      if (!log.consume(id, settled.transaction)) {
        replace(c, json(402, { error: 'exact_payment_refused', message: 'payment_already_used' }));
        return;
      }
      for (const [k, v] of Object.entries(settled.headers)) c.header(k, v);
    } finally {
      if (!delivered) log.release(id);
    }
  };
}
