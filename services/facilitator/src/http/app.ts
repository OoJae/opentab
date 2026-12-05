/**
 * The Hono app: the facilitator HTTP contract (API.md) over the services.
 */
import { fromHex } from '@opentab/codec';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { z } from 'zod';
import { commitOf } from '../config.js';
import { badRequest, FacilitatorError, messageOf } from '../errors.js';
import type { ExactService } from '../exact/service.js';
import type { LedgerTotals } from '../ledger/ledger.js';
import type { Pipeline, Reply } from '../pipeline.js';
import type { RedeemService } from '../services/redeem.js';
import type { RelayService } from '../services/relay.js';
import type { SponsorBuildService } from '../services/sponsorBuild.js';
import type { SponsorSubmitService } from '../services/sponsorSubmit.js';
import { clientAddress, type ClientAddress, type ProxyMode } from './clientAddress.js';
import { RateLimiter } from './rateLimit.js';
import { issuesMessage, redeemSchema, relaySchema, sponsorBuildSchema, sponsorSubmitSchema, x402RequestSchema } from './schemas.js';

export interface Services {
  readonly pipeline: Pipeline;
  readonly exact: ExactService;
  readonly redeem: RedeemService;
  readonly submit: SponsorSubmitService;
  readonly build: SponsorBuildService;
  readonly relay: RelayService;
}

/** Per-client request limits (token buckets per client address); a rate of 0 turns that limit off. */
export interface ClientLimitOptions {
  /** Where the client address comes from (clientAddress.ts). */
  readonly proxyMode: ProxyMode;
  /** Requests a minute per client on every POST route and GET /healthz. */
  readonly perMinute: number;
  readonly burst: number;
  /** Requests a minute per client on POST /relay, on top of the general limit. */
  readonly relayPerMinute: number;
  readonly relayBurst: number;
}

/**
 * Who may read GET /metrics on this app: everyone; only callers on Railway's private network
 * (`proxyMode: 'railway'` and no client-address headers); or nobody (it is served on its own
 * listener, {@link createMetricsApp}).
 */
export type MetricsAccess = 'public' | 'private-network' | 'none';

export interface AppOptions {
  /** Request body limit in bytes. */
  readonly bodyLimitBytes: number;
  /** Browser origins (the web app) allowed to call the routes a page uses; empty sends no CORS headers. */
  readonly corsOrigins?: readonly string[];
  /** Per-client limits; absent, requests are not limited per client. */
  readonly clientLimits?: ClientLimitOptions;
  /** Default `public`. */
  readonly metrics?: MetricsAccess;
  /** The commit the service was built from, reported by GET /healthz (see {@link commitOf}); null reports none. */
  readonly commit?: string | null;
}


/** The routes the web app's pages call from the browser (consent and onboarding pages). */
const BROWSER_ROUTES = ['/sponsor/build', '/sponsor/submit'] as const;

/**
 * The routes per-client limits are meant for: the `route` label of `facilitator_rate_limited_total`.
 * A refused request to any other path counts as `other`, so a client cannot add series by inventing
 * paths.
 */
const LIMITED_ROUTES: ReadonlySet<string> = new Set(['/verify', '/settle', '/redeem', '/sponsor/submit', '/sponsor/build', '/relay', '/healthz']);

/** Sent on every response. The service is only reached over HTTPS in production. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
};

/** How long GET /metrics reuses the ledger totals it read (they are a full-table aggregate). */
export const LEDGER_TOTALS_TTL_MS = 30_000;

async function parseBody<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const type = c.req.header('content-type') ?? '';
  if (!/^application\/json(\s*;|$)/i.test(type)) {
    throw new FacilitatorError('unsupported_media_type', 415, 'send Content-Type: application/json');
  }
  let json: unknown;
  try {
    json = JSON.parse(await c.req.text());
  } catch {
    throw badRequest('invalid_json', 'the body is not JSON');
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw badRequest('invalid_request', issuesMessage(parsed.error));
  return parsed.data;
}

function reply(c: Context, r: Reply): Response {
  return c.json(r.body, r.status);
}

/** The socket address of a request served by `@hono/node-server` (undefined elsewhere). */
function socketOf(c: Context): string | undefined {
  return (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
}

function clientOf(c: Context, mode: ProxyMode): ClientAddress {
  return clientAddress((name) => c.req.header(name), socketOf(c), mode);
}

function notFound(c: Context): Response {
  return c.json({ error: 'not_found', message: 'no such route' }, 404);
}

/**
 * The GET /metrics handler: refreshes the ledger gauges (at most every {@link LEDGER_TOTALS_TTL_MS})
 * and renders every series.
 */
export function metricsHandler(pipeline: Pipeline): (c: Context) => Promise<Response> {
  const { metrics, log, ledger, now } = pipeline.deps;
  let cached: { at: number; totals: LedgerTotals } | null = null;
  return async (c) => {
    try {
      const at = now();
      if (cached === null || at - cached.at >= LEDGER_TOTALS_TTL_MS || at < cached.at) cached = { at, totals: await ledger.totals() };
      const t = cached.totals;
      metrics.set('facilitator_ledger_onchain_transactions', t.onChain);
      metrics.set('facilitator_ledger_rejected_transactions', t.rejected);
      metrics.set('facilitator_ledger_fees_micro_ccd', t.costMicroCcd);
      metrics.set('facilitator_ledger_fees_micro_eur', t.costMicroEur);
      metrics.set('facilitator_ledger_paid_calls', t.paidCalls);
      metrics.set('facilitator_ledger_today_micro_eur', t.todayMicroEur);
      metrics.set('facilitator_ledger_built_transactions', t.built);
      metrics.set('facilitator_ledger_built_today_micro_eur', t.builtTodayMicroEur);
      // Paid calls per sponsored transaction, x1000 (Prometheus gauges here are integers).
      metrics.set('facilitator_paid_calls_per_tx_milli', t.onChain === 0n ? 0n : (t.paidCalls * 1000n) / t.onChain);
    } catch (e) {
      log('warn', 'metrics: ledger totals unavailable', { error: messageOf(e) });
    }
    return c.text(metrics.render(), 200, { 'content-type': 'text/plain; version=0.0.4' });
  };
}

/** The app of the separate metrics listener (`METRICS_PORT`): GET /metrics and nothing else. */
export function createMetricsApp(pipeline: Pipeline): Hono {
  const app = new Hono();
  app.get('/metrics', metricsHandler(pipeline));
  app.notFound(notFound);
  return app;
}

/** Builds the app. Every error answers `{ error, message }` JSON. */
export function createApp(services: Services, opts: AppOptions): Hono {
  const { pipeline } = services;
  const { metrics, log, ledger, sponsor, relay } = pipeline.deps;
  const app = new Hono();
  const limits = opts.clientLimits;
  const proxyMode = limits?.proxyMode ?? 'off';
  const commit = commitOf(opts.commit ?? undefined);

  app.use('*', async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
  });
  app.use('*', async (c, next) => {
    await next();
    metrics.inc('facilitator_http_requests_total', { route: c.req.routePath, status: String(c.res.status) });
  });

  if (limits !== undefined) {
    const general = new RateLimiter({ perMinute: limits.perMinute, burst: limits.burst, now: pipeline.deps.now });
    const relayLimit = new RateLimiter({ perMinute: limits.relayPerMinute, burst: limits.relayBurst, now: pipeline.deps.now });
    app.use('*', async (c, next) => {
      const post = c.req.method === 'POST';
      if (!post && c.req.path !== '/healthz') return next();
      const client = clientOf(c, proxyMode);
      // Other services of the deployment call over the private network and are not limited.
      if (client.network === 'private') return next();
      let wait = general.take(client.key);
      if (wait === 0 && post && c.req.path === '/relay') wait = relayLimit.take(client.key);
      if (wait === 0) return next();
      metrics.inc('facilitator_rate_limited_total', { route: LIMITED_ROUTES.has(c.req.path) ? c.req.path : 'other' });
      return c.json({ error: 'rate_limited', message: `too many requests from this client; retry in ${wait} s` }, 429, {
        'retry-after': String(wait),
      });
    });
  }

  app.use(
    '*',
    bodyLimit({
      maxSize: opts.bodyLimitBytes,
      onError: (c) => c.json({ error: 'body_too_large', message: `the body exceeds ${opts.bodyLimitBytes} bytes` }, 413),
    }),
  );

  const corsOrigins = new Set(opts.corsOrigins ?? []);
  if (corsOrigins.size > 0) {
    for (const route of BROWSER_ROUTES) {
      app.use(
        route,
        cors({
          origin: (origin) => (corsOrigins.has(origin) ? origin : null),
          allowMethods: ['POST', 'OPTIONS'],
          allowHeaders: ['content-type'],
          maxAge: 600,
        }),
      );
    }
  }

  app.get('/supported', (c) => c.json(services.exact.supported()));

  app.post('/verify', async (c) => {
    const body = await parseBody(c, x402RequestSchema);
    const result = await services.exact.verify(body.paymentPayload as PaymentPayload, body.paymentRequirements as PaymentRequirements);
    return c.json(result);
  });

  app.post('/settle', async (c) => {
    const body = await parseBody(c, x402RequestSchema);
    const result = await services.exact.settle(body.paymentPayload as PaymentPayload, body.paymentRequirements as PaymentRequirements);
    return c.json(result);
  });

  app.post('/redeem', async (c) => {
    const body = await parseBody(c, redeemSchema);
    return reply(c, await services.redeem.redeem(body));
  });

  app.post('/sponsor/submit', async (c) => {
    const body = await parseBody(c, sponsorSubmitSchema);
    return reply(c, await services.submit.submit(body.transaction));
  });

  app.post('/sponsor/build', async (c) => {
    const body = await parseBody(c, sponsorBuildSchema);
    return reply(
      c,
      await services.build.build({ sender: body.sender, contract: body.contract, entrypoint: body.entrypoint, parameter: fromHex(body.parameter) }),
    );
  });

  app.post('/relay', async (c) => {
    const body = await parseBody(c, relaySchema);
    return reply(c, await services.relay.relay(body.entrypoint, fromHex(body.parameter)));
  });

  app.get('/healthz', async (c) => {
    const checks: Record<string, unknown> = {};
    let ok = true;
    const alarms: string[] = [];
    try {
      await ledger.ping();
      checks['database'] = 'ok';
    } catch (e) {
      ok = false;
      checks['database'] = 'unavailable';
      log('warn', 'healthz: database unavailable', { error: messageOf(e) });
    }
    for (const [role, account] of [
      ['sponsor', sponsor.address],
      ['relay', relay.address],
    ] as const) {
      try {
        const balance = await pipeline.checkFloat(account);
        const low = balance < pipeline.deps.policy.lowFloatMicroCcd;
        if (low) alarms.push(`${role}_low_float`);
        checks[role] = { address: account, balanceMicroCcd: balance.toString(), lowFloat: low };
      } catch (e) {
        ok = false;
        checks[role] = { address: account, error: 'unavailable' };
        log('warn', 'healthz: balance unavailable', { account: role, error: messageOf(e) });
      }
    }
    const status = !ok ? 'down' : alarms.length > 0 ? 'degraded' : 'ok';
    return c.json({ status, alarms, ...(commit === null ? {} : { commit }), ...checks }, ok ? 200 : 503);
  });

  const access = opts.metrics ?? 'public';
  if (access !== 'none') {
    const handler = metricsHandler(pipeline);
    app.get('/metrics', (c) => {
      if (access === 'private-network' && clientOf(c, proxyMode).network !== 'private') return notFound(c);
      return handler(c);
    });
  }

  app.notFound(notFound);

  app.onError((err, c) => {
    if (err instanceof FacilitatorError) {
      return c.json({ error: err.code, message: err.message, ...err.details }, err.status);
    }
    log('error', 'unhandled error', { route: c.req.path, error: messageOf(err) });
    return c.json({ error: 'internal_error', message: 'internal error' }, 500);
  });

  return app;
}
