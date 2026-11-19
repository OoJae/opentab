/**
 * Meter's public app (`PORT`): the free routes served here, everything paid forwarded to tab-gate.
 *
 * - `GET /healthz`, `GET /cards/<sha256>.json`, `GET /.well-known/agent-card.json` (302),
 *   `POST /a2a/v1` (and the card's own A2A path): from @opentab/agent-kit;
 * - `GET /v1/catalog`: free;
 * - the handshake, terms, `/tab/:id` and every priced route: forwarded to tab-gate (the edge).
 */
import { type AgentApp, createAgentApp, edgeForward, type Logger, mountCardA2aPath, pricedRoutes } from '@opentab/agent-kit';
import { meterSkills } from './card.js';
import { METER_PRICES, meterCatalog } from './prices.js';

export interface MeterPublicOptions {
  readonly card: Uint8Array;
  readonly previousCards?: readonly Uint8Array[];
  /** From `PUBLIC_BASE_URL`. */
  readonly publicBaseUrl: string;
  /** This seller's tab-gate (`TAB_GATE_URL`); without it paid routes answer 404 here. */
  readonly gate?: { readonly url: string; readonly fetch?: typeof fetch; readonly timeoutMs?: number };
  readonly log?: Logger;
}

/** Builds the public app. Throws on an invalid card. */
export function createMeterPublic(opts: MeterPublicOptions): AgentApp {
  const catalog = meterCatalog(opts.publicBaseUrl);
  const skills = meterSkills(catalog);
  const app = createAgentApp({
    name: 'meter',
    card: opts.card,
    skills,
    publicBaseUrl: opts.publicBaseUrl,
    bodyLimitBytes: 16 * 1024,
    ...(opts.previousCards === undefined ? {} : { previousCards: opts.previousCards }),
    ...(opts.log === undefined ? {} : { log: opts.log }),
  });
  mountCardA2aPath(app, opts.card, skills, opts.publicBaseUrl, opts.log);
  app.get('/v1/catalog', (c) => c.json(catalog));
  if (opts.gate !== undefined) {
    app.all(
      '*',
      edgeForward({
        gateUrl: opts.gate.url,
        priced: pricedRoutes(METER_PRICES),
        ...(opts.gate.fetch === undefined ? {} : { fetch: opts.gate.fetch }),
        ...(opts.gate.timeoutMs === undefined ? {} : { timeoutMs: opts.gate.timeoutMs }),
      }),
    );
  }
  return app;
}
