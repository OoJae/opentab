/**
 * Meter's public app (`PORT`): the free routes served here, everything paid forwarded to tab-gate.
 *
 * - `GET /healthz`, `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` (302),
 *   `POST /a2a/v1` (and the card's own A2A path): from @opentab/agent-kit;
 * - `GET /v1/catalog`: free;
 * - the handshake, terms, `/tab/:id` and every priced route: forwarded to tab-gate (the edge);
 *   `POST /v1/ask` first passes the per-buyer limit on model calls (`askLimit.ts`);
 * - the handshake's A2A binding (spec §5.1): a `SendMessage` that activates `urn:ccd-tab:v1` and
 *   carries a hello is relayed to tab-gate's handshake route, which holds the responder.
 */
import { type AgentApp, createAgentApp, edgeForward, type Logger, mountCardA2aPath, pricedRoutes } from '@opentab/agent-kit';
import { a2aHandshakeExtension, gateForward } from '@opentab/handshake';
import { BuyerRateLimit, MODEL_CALL_HEADER, payerOf } from './askLimit.js';
import { meterSkills } from './card.js';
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
      ...(opts.gate.fetch === undefined ? {} : { fetch: opts.gate.fetch }),
      ...(opts.gate.timeoutMs === undefined ? {} : { timeoutMs: opts.gate.timeoutMs }),
    });
    const limit = opts.askLimit ?? new BuyerRateLimit(DEFAULT_ASK_LIMIT);
    app.post('/v1/ask', async (c) => {
      const buyer = payerOf(c.req.header('payment-signature'));
      if (buyer !== null) {
        const allowed = limit.check(buyer);
        if (!allowed.ok) {
          opts.log?.('warn', 'ask rate limited', { buyer, retryAfterSeconds: allowed.retryAfterSeconds });
          return c.json(
            {
              error: 'rate_limited',
              message: `too many ask calls for this ${buyer.startsWith('tab:') ? 'tab' : 'payer'} (${limit.burst} at once, then ${limit.perMinute} per minute); retry after ${allowed.retryAfterSeconds} s. The payment was not used and nothing was charged.`,
              retryAfterSeconds: allowed.retryAfterSeconds,
            },
            429,
            { 'Retry-After': String(allowed.retryAfterSeconds) },
          );
        }
      }
      const res = await forward(c);
      if (res.headers.has(MODEL_CALL_HEADER)) {
        if (buyer !== null) limit.consume(buyer);
        res.headers.delete(MODEL_CALL_HEADER);
      }
      return res;
    });
    app.all('*', forward);
  }
  return app;
}
