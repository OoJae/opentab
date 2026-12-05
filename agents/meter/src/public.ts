/**
 * Meter's public app (`PORT`): the free routes served here, everything paid forwarded to tab-gate.
 *
 * - `GET /healthz`, `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` (the current card, 200),
 *   `POST /a2a/v1` (and the card's own A2A path): from @opentab/agent-kit;
 * - `GET /v1/catalog`: free;
 * - the handshake, terms, `/tab/:id` and every priced route: forwarded to tab-gate (the edge);
 *   `POST /v1/ask` first passes the per-buyer limit on model calls (`askLimit.ts`), and a payment
 *   that names no buyer the edge can read is refused `400 malformed_payment` without forwarding;
 * - the handshake's A2A binding (spec §5.1): a `SendMessage` that activates `urn:ccd-tab:v1` and
 *   carries a hello is relayed to tab-gate's handshake route, which holds the responder.
 * - `POST /mcp`: tab-gate's MCP endpoint (the paid routes as tools, `mcp.ts`), forwarded when the
 *   edge reads it as one JSON-RPC message; a `meter_ask` call passes the same per-buyer limit
 *   (`mcpEdge.ts`).
 */
import { type AgentApp, createAgentApp, edgeForward, type Logger, mountCardA2aPath, pricedRoutes } from '@opentab/agent-kit';
import { a2aHandshakeExtension, gateForward } from '@opentab/handshake';
import { MCP_PATH } from '@opentab/mcp/wire';
import { BuyerRateLimit, MODEL_CALL_HEADER, payerOf, type RateCheck } from './askLimit.js';
import { meterSkills } from './card.js';
import { isCountedAnswer, mcpAsk } from './mcpEdge.js';
import { METER_PRICES, meterCatalog } from './prices.js';

export interface MeterPublicOptions {
  readonly card: Uint8Array;
  readonly previousCards?: readonly Uint8Array[];
  /** From `PUBLIC_BASE_URL`. */
  readonly publicBaseUrl: string;
  /** This seller's tab-gate (`TAB_GATE_URL`); without it paid routes answer 404 here. */
  readonly gate?: { readonly url: string; readonly fetch?: typeof fetch; readonly timeoutMs?: number };
  /** The per-buyer limit on `ask` model calls. Default {@link DEFAULT_ASK_LIMIT}. */
  readonly askLimit?: BuyerRateLimit;
  readonly log?: Logger;
}

/** `ASK_LIMIT_PER_MINUTE` and `ASK_BURST` defaults: 10 model calls at once, then one every 10 s per tab or payer. */
export const DEFAULT_ASK_LIMIT = { perMinute: 6, burst: 10 } as const;

const PAYMENT_SIGNATURE = 'PAYMENT-SIGNATURE';

/** The paid API's model-call mark is for the edge only (askLimit.ts): it never reaches the buyer. */
function withoutMark(res: Response): Response {
  if (res.headers.has(MODEL_CALL_HEADER)) res.headers.delete(MODEL_CALL_HEADER);
  return res;
}

/** Builds the public app. Throws on an invalid card. */
export function createMeterPublic(opts: MeterPublicOptions): AgentApp {
  const catalog = meterCatalog(opts.publicBaseUrl);
  const skills = meterSkills(catalog);
  // The A2A endpoint is served here and the responder runs in tab-gate: relay, as the edge does.
  const extensions =
    opts.gate === undefined
      ? []
      : [a2aHandshakeExtension(gateForward({ gateUrl: opts.gate.url, ...(opts.gate.fetch === undefined ? {} : { fetch: opts.gate.fetch }) }))];
  const app = createAgentApp({
    name: 'meter',
    card: opts.card,
    skills,
    publicBaseUrl: opts.publicBaseUrl,
    bodyLimitBytes: 16 * 1024,
    a2a: { extensions },
    ...(opts.previousCards === undefined ? {} : { previousCards: opts.previousCards }),
    ...(opts.log === undefined ? {} : { log: opts.log }),
  });
  mountCardA2aPath(app, opts.card, skills, opts.publicBaseUrl, opts.log, extensions);
  app.get('/v1/catalog', (c) => c.json(catalog));
  if (opts.gate !== undefined) {
    const forward = edgeForward({
      gateUrl: opts.gate.url,
      priced: pricedRoutes(METER_PRICES),
      paths: [MCP_PATH],
      ...(opts.gate.fetch === undefined ? {} : { fetch: opts.gate.fetch }),
      ...(opts.gate.timeoutMs === undefined ? {} : { timeoutMs: opts.gate.timeoutMs }),
    });
    const limit = opts.askLimit ?? new BuyerRateLimit(DEFAULT_ASK_LIMIT);
    const limited = (buyer: string, allowed: Extract<RateCheck, { ok: false }>): Response => {
      opts.log?.('warn', 'ask rate limited', { buyer, retryAfterSeconds: allowed.retryAfterSeconds });
      return Response.json(
        {
          error: 'rate_limited',
          message: `too many ask calls for this ${buyer.startsWith('tab:') ? 'tab' : 'payer'} (${limit.burst} at once, then ${limit.perMinute} per minute); retry after ${allowed.retryAfterSeconds} s. The payment was not used and nothing was charged.`,
          retryAfterSeconds: allowed.retryAfterSeconds,
        },
        { status: 429, headers: { 'Retry-After': String(allowed.retryAfterSeconds) } },
      );
    };
    app.post(MCP_PATH, async (c) => {
      // The body is bounded by the app's limit; forward() reads the same cached bytes.
      const ask = mcpAsk(new Uint8Array(await c.req.arrayBuffer()));
      // Fail closed: a body the edge cannot read as one call never reaches tab-gate.
      if (!ask.ok) return Response.json({ jsonrpc: '2.0', id: null, error: { code: ask.code, message: ask.message } }, { status: 400 });
      if (ask.buyer !== null) {
        const allowed = limit.check(ask.buyer);
        if (!allowed.ok) return limited(ask.buyer, allowed);
      }
      const res = await forward(c);
      if (ask.buyer === null) return res;
      // Count a paid ask answer, or the paid API's own refusal of an unsettled one (mcpEdge.ts):
      // the model-call mark stays inside tab-gate's MCP answer.
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (isCountedAnswer(bytes)) limit.consume(ask.buyer);
      return new Response(bytes, { status: res.status, headers: res.headers });
    });
    app.post('/v1/ask', async (c) => {
      const header = c.req.header(PAYMENT_SIGNATURE);
      // No payment: tab-gate answers with its 402 offer, which calls no model.
      if (header === undefined) return withoutMark(await forward(c));
      const buyer = payerOf(header);
      // Fail closed, as over MCP: a payment the edge cannot name a buyer for is never forwarded.
      // tab-gate would refuse it too (payerOf reads headers as its decoders do).
      if (buyer === null) {
        opts.log?.('warn', 'ask payment names no buyer', { chars: header.length });
        return Response.json(
          {
            error: 'malformed_payment',
            message: `${PAYMENT_SIGNATURE} names no tab or exact payer: send base64 of an x402 PaymentPayload (a ccd-tab/v1 voucher or an exact payment). The payment was not used and nothing was charged.`,
          },
          { status: 400 },
        );
      }
      const allowed = limit.check(buyer);
      if (!allowed.ok) return limited(buyer, allowed);
      const res = await forward(c);
      if (res.headers.has(MODEL_CALL_HEADER)) limit.consume(buyer);
      return withoutMark(res);
    });
    app.all('*', forward);
  }
  return app;
}
