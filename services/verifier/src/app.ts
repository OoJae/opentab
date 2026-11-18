/**
 * The Bureau attestor's HTTP API (Hono).
 *
 *   POST /verifiable-presentations/create-verification-request
 *   POST /verifiable-presentations/verify
 *   POST /consent/attest
 *   GET  /config     public settings for the consent page (keys, bureau, Reown project id)
 *   GET  /healthz
 *   GET  /metrics    Prometheus text (not routed by the public proxy)
 *
 * Every error is `{ error: "<snake_case_code>", message, upstreamCode? }`. Bodies are size-capped
 * and parsed strictly; nothing from a request body is logged.
 */
import { toHex } from '@opentab/codec';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { z } from 'zod';
import { attestBody, createRequestBody, verifyBody } from './api.js';
import type { VerifierDeps } from './deps.js';
import { type ErrorStatus, VerifierError } from './errors.js';
import { attest } from './flows/attest.js';
import { createVerificationRequest } from './flows/createRequest.js';
import { verifyPresentation } from './flows/verify.js';
import { FixedWindowLimiter } from './rateLimit.js';

/** Largest accepted request body. A V1 presentation with one credential is well under this. */
export const MAX_BODY_BYTES = 512 * 1024;

export interface HttpOptions {
  /** Origins allowed to call the API from a browser (the consent page). */
  readonly corsOrigins: readonly string[];
  /** Use the last `X-Forwarded-For` entry as the client address (behind the HTTPS proxy only). */
  readonly trustProxy: boolean;
  /** Verification requests per client per hour (each spends CCD on an anchor). */
  readonly createPerClientPerHour: number;
  /** Verify and attest calls per client per hour. */
  readonly callsPerClientPerHour: number;
  /** Public WalletConnect (Reown) project id for the consent page, if configured. */
  readonly reownProjectId: string | null;
}

const HOUR = 3_600_000;

function clientKey(c: Context, trustProxy: boolean): string {
  const xff = c.req.header('x-forwarded-for');
  if (trustProxy && xff !== undefined) {
    const last = xff.split(',').at(-1)?.trim();
    if (last) return last;
  }
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? 'unknown';
}

function errorBody(code: string, message: string, upstreamCode?: string): Record<string, string> {
  return upstreamCode === undefined ? { error: code, message } : { error: code, message, upstreamCode };
}

async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const type = c.req.header('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) throw new VerifierError('unsupported_media_type', 415, 'send application/json');
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new VerifierError('invalid_json', 400, 'the body is not valid JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(root)'))].join(', ');
    throw new VerifierError('bad_request', 400, `invalid or unexpected fields: ${fields}`);
  }
  return parsed.data;
}

export function createApp(deps: VerifierDeps, opts: HttpOptions): Hono {
  const app = new Hono();
  const perClientCreate = new FixedWindowLimiter(opts.createPerClientPerHour, HOUR, deps.now);
  const perClientCalls = new FixedWindowLimiter(opts.callsPerClientPerHour, HOUR, deps.now);

  app.onError((err, c) => {
    if (err instanceof VerifierError) {
      deps.metrics.inc('http_errors_total', { code: err.code });
      return c.json(errorBody(err.code, err.message, err.upstreamCode), err.status);
    }
    deps.metrics.inc('http_errors_total', { code: 'internal_error' });
    deps.logger.error('unhandled_error', { name: err.name });
    return c.json(errorBody('internal_error', 'internal error'), 500);
  });
  app.notFound((c) => c.json(errorBody('not_found', 'no such endpoint'), 404));

  app.use(
    '*',
    cors({
      origin: (origin) => (opts.corsOrigins.includes(origin) ? origin : null),
      allowMethods: ['GET', 'POST'],
      allowHeaders: ['content-type', 'authorization'],
      maxAge: 600,
    }),
  );
  const limitBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json(errorBody('payload_too_large', `bodies are limited to ${MAX_BODY_BYTES} bytes`), 413 satisfies ErrorStatus),
  });

  const rateLimited = (): VerifierError => new VerifierError('rate_limited', 429, 'too many requests; try again later');

  app.post('/verifiable-presentations/create-verification-request', limitBody, async (c) => {
    if (!perClientCreate.take(clientKey(c, opts.trustProxy))) throw rateLimited();
    return c.json(await createVerificationRequest(deps, await readJson(c, createRequestBody), c.req.header('authorization')));
  });

  app.post('/verifiable-presentations/verify', limitBody, async (c) => {
    if (!perClientCalls.take(clientKey(c, opts.trustProxy))) throw rateLimited();
    return c.json(await verifyPresentation(deps, await readJson(c, verifyBody)));
  });

  app.post('/consent/attest', limitBody, async (c) => {
    if (!perClientCalls.take(clientKey(c, opts.trustProxy))) throw rateLimited();
    return c.json(await attest(deps, await readJson(c, attestBody), c.req.header('authorization')));
  });

  app.get('/config', async (c) => {
    const ci = deps.signers.ci;
    return c.json({
      network: 'testnet',
      bureau: { index: deps.settings.bureau.index.toString(), subindex: deps.settings.bureau.subindex.toString() },
      anchorAccount: deps.settings.anchorAccount,
      attestorKey: toHex(await deps.signers.production.publicKey()),
      ciAttestorKey: ci === null ? null : toHex(await ci.publicKey()),
      reownProjectId: opts.reownProjectId,
      tiers: { individual: [0, 1], company: [0, 2] },
    });
  });

  app.get('/healthz', (c) => (deps.store.ping() ? c.json({ ok: true }) : c.json(errorBody('unhealthy', 'database unavailable'), 503)));

  app.get('/metrics', (c) => c.text(deps.metrics.render(), 200, { 'content-type': 'text/plain; version=0.0.4' }));

  return app;
}
