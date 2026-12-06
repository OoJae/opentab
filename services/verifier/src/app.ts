/**
 * The Bureau attestor's HTTP API (Hono).
 *
 *   POST /verifiable-presentations/create-verification-request
 *   POST /verifiable-presentations/verify
 *   POST /consent/attest
 *   GET  /config     public settings for the consent page (keys, bureau, offered tiers)
 *   GET  /healthz    readiness: the database, the verification service, keyd, the ANCHOR float
 *                    and the daily anchor budget, with the build's commit
 *   GET  /metrics    Prometheus text, for a direct loopback peer or the metrics bearer token only
 *
 * Every error is `{ error: "<snake_case_code>", message, upstreamCode? }`. Bodies are size-capped
 * and parsed strictly; nothing from a request body is logged. Every answer carries HSTS and
 * `nosniff`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { toHex } from '@opentab/codec';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { z } from 'zod';
import { attestBody, createRequestBody, verifyBody } from './api.js';
import { clientKeyFrom, isLoopback, type ProxyMode, type V6Prefix } from './clientAddress.js';
import type { VerifierDeps } from './deps.js';
import { type ErrorStatus, VerifierError } from './errors.js';
import { attest } from './flows/attest.js';
import { createVerificationRequest } from './flows/createRequest.js';
import { verifyPresentation } from './flows/verify.js';
import { isSupportedTier, type TierNumber } from './policy.js';
import { FixedWindowLimiter } from './rateLimit.js';
import type { Readiness } from './readiness.js';

/** Largest accepted request body. A V1 presentation with one credential is well under this. */
export const MAX_BODY_BYTES = 512 * 1024;

export interface HttpOptions {
  /** Origins allowed to call the API from a browser (the consent page). */
  readonly corsOrigins: readonly string[];
  /**
   * Which proxy names the client address the per-client limits key on: `railway` (X-Real-IP, then
   * the leftmost X-Forwarded-For entry), `caddy` (the last X-Forwarded-For entry) or `none` (the
   * socket's peer). See clientAddress.ts.
   */
  readonly proxyMode: ProxyMode;
  /**
   * Verification requests per client per hour and per day (each spends CCD on an anchor). For
   * these an IPv6 client is keyed on its /48, so a site cannot count as many clients.
   */
  readonly createPerClientPerHour: number;
  readonly createPerClientPerDay?: number;
  /** Verify and attest calls per client per hour. */
  readonly callsPerClientPerHour: number;
  /** What `/healthz` reports beyond the database; null reports the database only. */
  readonly readiness: Readiness | null;
  /**
   * SHA-256 of the bearer token that may read `/metrics` from a peer other than loopback; null
   * allows loopback only. Anyone else gets the 404 of an unknown endpoint.
   */
  readonly metricsTokenSha256: Uint8Array | null;
  /** The commit this build runs (OPENTAB_COMMIT), reported by `/healthz`; null reports none. */
  readonly commit: string | null;
}

const HOUR = 3_600_000;

/** Sent with every answer: browsers keep to HTTPS for the host and never sniff a content type. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

/** Headers a reverse proxy adds: a request that carries one did not come straight from its peer. */
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-real-ip'] as const;

function socketAddress(c: Context): string | undefined {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress;
}

function clientKey(c: Context, mode: ProxyMode, v6Prefix: V6Prefix = 64): string {
  return clientKeyFrom({ realIp: c.req.header('x-real-ip'), forwardedFor: c.req.header('x-forwarded-for'), socket: socketAddress(c) }, mode, v6Prefix);
}

/** True when `authorization` is `Bearer <token>` and SHA-256(token) equals `sha256`. */
function bearerMatches(authorization: string | undefined, sha256: Uint8Array): boolean {
  const m = /^Bearer ([\x21-\x7e]{1,512})$/.exec(authorization ?? '');
  if (m?.[1] === undefined) return false;
  return timingSafeEqual(createHash('sha256').update(m[1]).digest(), sha256);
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
  const perClientCreateDaily = new FixedWindowLimiter(opts.createPerClientPerDay ?? Number.MAX_SAFE_INTEGER, 24 * HOUR, deps.now);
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
  const notFound = (c: Context): Response => c.json(errorBody('not_found', 'no such endpoint'), 404);
  app.notFound(notFound);

  app.use('*', async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(k, v);
  });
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
  // A client's limit is taken once its body parsed, so a malformed body spends nothing.
  const take = (limiter: FixedWindowLimiter, c: Context): void => {
    if (!limiter.take(clientKey(c, opts.proxyMode))) throw rateLimited();
  };

  app.post('/verifiable-presentations/create-verification-request', limitBody, async (c) => {
    const body = await readJson(c, createRequestBody);
    const client = clientKey(c, opts.proxyMode, 48);
    if (perClientCreateDaily.remaining(client) === 0 || !perClientCreate.take(client)) throw rateLimited();
    perClientCreateDaily.take(client);
    return c.json(await createVerificationRequest(deps, body, c.req.header('authorization'), client));
  });

  app.post('/verifiable-presentations/verify', limitBody, async (c) => {
    const body = await readJson(c, verifyBody);
    take(perClientCalls, c);
    return c.json(await verifyPresentation(deps, body));
  });

  app.post('/consent/attest', limitBody, async (c) => {
    const body = await readJson(c, attestBody);
    take(perClientCalls, c);
    return c.json(await attest(deps, body, c.req.header('authorization')));
  });

  const offered = (type: 'individual' | 'company'): TierNumber[] =>
    deps.settings.offeredTiers.filter((t) => isSupportedTier(type, t));

  app.get('/config', async (c) => {
    const ci = deps.signers.ci;
    return c.json({
      network: 'testnet',
      bureau: { index: deps.settings.bureau.index.toString(), subindex: deps.settings.bureau.subindex.toString() },
      anchorAccount: deps.settings.anchorAccount,
      attestorKey: toHex(await deps.signers.production.publicKey()),
      ciAttestorKey: ci === null ? null : toHex(await ci.publicKey()),
      tiers: { individual: offered('individual'), company: offered('company') },
    });
  });

  // 503 only when the database is down. A dependency that fails makes the answer 200 `degraded`
  // with the alarm named: the deploy check passes while the uptime monitor reports it.
  const build = opts.commit === null ? {} : { commit: opts.commit };
  app.get('/healthz', async (c) => {
    if (!deps.store.ping()) return c.json(errorBody('unhealthy', 'database unavailable'), 503);
    if (opts.readiness === null) return c.json({ ok: true, ...build, status: 'ok', alarms: [] });
    return c.json({ ok: true, ...build, ...(await opts.readiness.check()) });
  });

  // Loopback counts only for a request straight from the peer: a reverse proxy on the same host
  // (its socket is loopback too) adds one of the proxy headers for the client it forwards.
  const direct = (c: Context): boolean => PROXY_HEADERS.every((h) => c.req.header(h) === undefined);
  app.get('/metrics', (c) => {
    const token = opts.metricsTokenSha256;
    const allowed =
      (isLoopback(socketAddress(c)) && direct(c)) || (token !== null && bearerMatches(c.req.header('authorization'), token));
    if (!allowed) return notFound(c);
    return c.text(deps.metrics.render(), 200, { 'content-type': 'text/plain; version=0.0.4' });
  });

  return app;
}
