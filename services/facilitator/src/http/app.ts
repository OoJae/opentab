/**
 * The Hono app: the facilitator HTTP contract (API.md) over the services.
 */
import { timingSafeEqual } from 'node:crypto';
import { fromHex, utf8 } from '@opentab/codec';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { z } from 'zod';
import { badRequest, FacilitatorError, messageOf } from '../errors.js';
import type { ExactService } from '../exact/service.js';
import type { Pipeline, Reply } from '../pipeline.js';
import type { RedeemService } from '../services/redeem.js';
import type { RelayService } from '../services/relay.js';
import type { SponsorBuildService } from '../services/sponsorBuild.js';
import type { SponsorSubmitService } from '../services/sponsorSubmit.js';
import {
  issuesMessage,
  paidCallsSchema,
  redeemSchema,
  relaySchema,
  sponsorBuildSchema,
  sponsorSubmitSchema,
  x402RequestSchema,
} from './schemas.js';

export interface Services {
  readonly pipeline: Pipeline;
  readonly exact: ExactService;
  readonly redeem: RedeemService;
  readonly submit: SponsorSubmitService;
  readonly build: SponsorBuildService;
  readonly relay: RelayService;
}

export interface AppOptions {
  /** Request body limit in bytes. */
  readonly bodyLimitBytes: number;
  /** Bearer token for POST /ledger/paid-calls; null turns the route off. */
  readonly reportToken: string | null;
  /** Browser origins (the web app) allowed to call the routes a page uses; empty sends no CORS headers. */
  readonly corsOrigins?: readonly string[];
}

/** The routes the web app's pages call from the browser (consent and onboarding pages). */
const BROWSER_ROUTES = ['/sponsor/build', '/sponsor/submit'] as const;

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

function tokenMatches(header: string | undefined, token: string): boolean {
  const presented = utf8(header?.startsWith('Bearer ') === true ? header.slice(7) : '');
  const expected = utf8(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Builds the app. Every error answers `{ error, message }` JSON. */
export function createApp(services: Services, opts: AppOptions): Hono {
  const { pipeline } = services;
  const { metrics, log, ledger, sponsor, relay } = pipeline.deps;
  const app = new Hono();

  app.use('*', async (c, next) => {
    await next();
    metrics.inc('facilitator_http_requests_total', { route: c.req.routePath, status: String(c.res.status) });
  });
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

  app.post('/ledger/paid-calls', async (c) => {
    if (opts.reportToken === null) return c.json({ error: 'not_found', message: 'no such route' }, 404);
    if (!tokenMatches(c.req.header('authorization'), opts.reportToken)) {
      return c.json({ error: 'unauthorized', message: 'a valid bearer token is required' }, 401);
    }
    const body = await parseBody(c, paidCallsSchema);
    if (!(await ledger.addPaidCalls(body.txHash, body.calls))) {
      return c.json({ error: 'unknown_transaction', message: 'no finalized sponsored transaction has this hash' }, 404);
    }
    return c.json({ txHash: body.txHash, added: body.calls.toString() });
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
      checks['database'] = messageOf(e);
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
        checks[role] = { address: account, error: messageOf(e) };
      }
    }
    const status = !ok ? 'down' : alarms.length > 0 ? 'degraded' : 'ok';
    return c.json({ status, alarms, ...checks }, ok ? 200 : 503);
  });

  app.get('/metrics', async (c) => {
    try {
      const t = await ledger.totals();
      metrics.set('facilitator_ledger_onchain_transactions', t.onChain);
      metrics.set('facilitator_ledger_rejected_transactions', t.rejected);
      metrics.set('facilitator_ledger_fees_micro_ccd', t.costMicroCcd);
      metrics.set('facilitator_ledger_fees_micro_eur', t.costMicroEur);
      metrics.set('facilitator_ledger_paid_calls', t.paidCalls);
      metrics.set('facilitator_ledger_today_micro_eur', t.todayMicroEur);
      // Paid calls per sponsored transaction, x1000 (Prometheus gauges here are integers).
      metrics.set('facilitator_paid_calls_per_tx_milli', t.onChain === 0n ? 0n : (t.paidCalls * 1000n) / t.onChain);
    } catch (e) {
      log('warn', 'metrics: ledger totals unavailable', { error: messageOf(e) });
    }
    return c.text(metrics.render(), 200, { 'content-type': 'text/plain; version=0.0.4' });
  });

  app.notFound((c) => c.json({ error: 'not_found', message: 'no such route' }, 404));

  app.onError((err, c) => {
    if (err instanceof FacilitatorError) {
      return c.json({ error: err.code, message: err.message, ...err.details }, err.status);
    }
    log('error', 'unhandled error', { route: c.req.path, error: messageOf(err) });
    return c.json({ error: 'internal_error', message: 'internal error' }, 500);
  });

  return app;
}
