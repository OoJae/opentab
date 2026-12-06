/**
 * `createAgentApp`: the Hono app every OpenTab agent starts from. It carries request ids
 * (X-Request-Id), a JSON access log, `X-Content-Type-Options: nosniff`, HSTS and
 * BROWSER_SECURITY_HEADERS on every answer, a
 * global body limit, JSON errors (`{ error, message }`), `GET /healthz` (with the build's commit
 * when `OPENTAB_COMMIT` is set), the content-addressed card routes and the A2A JSON-RPC endpoint.
 * Agents add their own routes (e.g. the paid API behind tab-gate) to the returned app.
 */
import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { requestId, type RequestIdVariables } from 'hono/request-id';
import { type A2aRouteOptions, type A2aSkill, a2aPaths, a2aRoute } from '../a2a/jsonrpc.js';
import { serveCard } from '../a2a/serveCard.js';
import { createLogger, type Logger } from './log.js';

export type AgentEnv = { Variables: RequestIdVariables };
export type AgentApp = Hono<AgentEnv>;

export interface AgentAppOptions {
  /** Service name for logs and `/healthz`. */
  readonly name: string;
  /** The exact card bytes (validated; served content-addressed). */
  readonly card: Uint8Array;
  /** A2A skills; each id must be declared in the card. */
  readonly skills: readonly A2aSkill[];
  /** Earlier cards still served at their own hash paths. */
  readonly previousCards?: readonly Uint8Array[];
  /** Public origin (from `PUBLIC_BASE_URL`), for absolute card URLs. */
  readonly publicBaseUrl?: string;
  /** Request body cap in bytes for every route except the A2A endpoint (default 64 KiB). */
  readonly bodyLimitBytes?: number;
  /** A2A endpoint limits, and the A2A extensions it answers (each declared in the card). */
  readonly a2a?: Pick<
    A2aRouteOptions,
    'maxBodyBytes' | 'maxBatch' | 'maxInFlight' | 'maxInFlightPerClient' | 'bodyTimeoutMs' | 'clientKey' | 'timeoutMs' | 'maxReplyBytes' | 'extensions'
  >;
  /**
   * The commit this build runs, reported by `/healthz` as `commit` (default: `OPENTAB_COMMIT`, which
   * the image sets from its build argument). Only 7 to 64 hex characters are reported; null reports none.
   */
  readonly commit?: string | null;
  /** Default: JSON lines on stdout. */
  readonly log?: Logger;
}

export const DEFAULT_BODY_LIMIT_BYTES = 65_536;
/** HSTS for every answer: two years, subdomains included (browsers ignore it over plain HTTP). */
export const STRICT_TRANSPORT_SECURITY = 'max-age=63072000; includeSubDomains';
/**
 * On every answer that does not set its own: an agent serves JSON (its card, A2A, the paid API
 * through tab-gate) and no page should frame, embed or script it. Added after a paid audit of
 * meter.useopentab.com by another registered agent (CIS-8004 agent 1597, 6 Dec 2026) found these
 * four missing; tab-gate sends the same.
 */
export const BROWSER_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
};
const COMMIT_RE = /^[0-9a-f]{7,64}$/i;

const STATUS_CODES: Partial<Record<number, string>> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  408: 'request_timeout',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  429: 'too_many_requests',
};

/** Builds the agent app. Throws at startup on an invalid card or skill set. */
export function createAgentApp(opts: AgentAppOptions): AgentApp {
  const log = opts.log ?? createLogger({ name: opts.name });
  const limit = opts.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES;
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('bodyLimitBytes must be a positive integer');

  const rawCommit = opts.commit === undefined ? process.env['OPENTAB_COMMIT']?.trim() || null : opts.commit;
  const commit = rawCommit !== null && COMMIT_RE.test(rawCommit) ? rawCommit.toLowerCase() : null;
  if (rawCommit !== null && commit === null) log('warn', 'commit not reported: expected 7 to 64 hex characters', { length: rawCommit.length });

  const app = new Hono<AgentEnv>();
  app.use(requestId({ limitLength: 128, generator: () => randomUUID() }));
  app.use(async (c, next) => {
    const started = performance.now();
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Strict-Transport-Security', STRICT_TRANSPORT_SECURITY);
    for (const [name, value] of Object.entries(BROWSER_SECURITY_HEADERS)) if (!c.res.headers.has(name)) c.header(name, value);
    log(c.req.path === '/healthz' ? 'debug' : 'info', 'request', {
      requestId: c.get('requestId'),
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      ms: Math.round(performance.now() - started),
    });
  });
  const globalLimit = bodyLimit({
    maxSize: limit,
    onError: (c) => c.json({ error: 'payload_too_large', message: `bodies are limited to ${limit} bytes` }, 413),
  });
  // The A2A endpoint, at every path it answers (the card's own path too), applies its own limit and
  // answers with a JSON-RPC error.
  app.use((c, next) => (a2aPaths(app).has(c.req.path) ? next() : globalLimit(c, next)));

  const card = serveCard(app, opts.card, {
    ...(opts.previousCards === undefined ? {} : { previous: opts.previousCards }),
    ...(opts.publicBaseUrl === undefined ? {} : { publicBaseUrl: opts.publicBaseUrl }),
  });
  app.get('/healthz', (c) => c.json({ status: 'ok', name: opts.name, card: card.sha256, ...(commit === null ? {} : { commit }) }));
  a2aRoute(app, { ...opts.a2a, skills: opts.skills, card: card.card, log });

  app.notFound((c) => c.json({ error: 'not_found', message: 'no such route' }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException && err.status < 500) {
      return c.json({ error: STATUS_CODES[err.status] ?? 'bad_request', message: err.message || 'request refused' }, err.status);
    }
    log('error', 'unhandled error', { requestId: c.get('requestId'), path: c.req.path, error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: 'internal_error', message: 'internal error' }, 500);
  });
  return app;
}

export interface RunningServer {
  readonly port: number;
  /** Stops accepting connections and closes idle ones; resolves when the server has closed. */
  close(): Promise<void>;
}

export interface StartServerOptions {
  readonly hostname?: string;
  readonly log?: Logger;
  /** Time to receive a request's headers, in milliseconds (default 20000); later ones answer 408. */
  readonly headersTimeoutMs?: number;
  /**
   * Time to receive a whole request, headers and body, in milliseconds (default 30000); later ones
   * answer 408. It ends once the request has arrived, so a slow answer is not cut.
   */
  readonly requestTimeoutMs?: number;
}

export const DEFAULT_HEADERS_TIMEOUT_MS = 20_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Listens on `port` (0 picks a free port) on `hostname` (default `::`, which takes IPv4 and IPv6;
 * Railway's private network is IPv6). Resolves once listening; rejects if the port is taken.
 * Requests must arrive within `headersTimeoutMs` and `requestTimeoutMs` (Node's own defaults allow
 * 5 minutes), so a client cannot hold connections open by sending slowly.
 */
export function startServer(app: { fetch: (req: Request) => Response | Promise<Response> }, port: number, opts: StartServerOptions = {}): Promise<RunningServer> {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) return Promise.reject(new TypeError('port must be an integer in [0, 65535]'));
  const headersTimeout = opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  const requestTimeout = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  for (const [name, v] of [['headersTimeoutMs', headersTimeout], ['requestTimeoutMs', requestTimeout]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > 600_000) return Promise.reject(new TypeError(`${name} must be an integer in [1, 600000]`));
  }
  if (headersTimeout > requestTimeout) return Promise.reject(new TypeError('headersTimeoutMs must not exceed requestTimeoutMs'));
  // Node checks the deadlines every `connectionsCheckingInterval` (30 s by default); check often
  // enough that a deadline is enforced close to when it passes.
  const connectionsCheckingInterval = Math.max(10, Math.min(5_000, Math.floor(headersTimeout / 4)));
  return new Promise((resolve, reject) => {
    const serverOptions = { headersTimeout, requestTimeout, connectionsCheckingInterval };
    const server = serve({ fetch: app.fetch, port, hostname: opts.hostname ?? '::', serverOptions }, (info) => {
      server.off('error', reject);
      opts.log?.('info', 'listening', { port: info.port });
      resolve({
        port: info.port,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((e) => (e ? fail(e) : done()));
            if ('closeIdleConnections' in server) server.closeIdleConnections();
          }),
      });
    });
    server.once('error', reject);
  });
}
