/**
 * The Bureau's HTTP app: agent-kit's base app (card, A2A, healthz, logs, limits) plus
 *
 * | Route | |
 * |---|---|
 * | `GET /v1/standing/:key/explain[?draft=1]` | deterministic explanation (+ labelled model draft) |
 * | `POST /v1/review` | review intake, forwarded to the indexer (202 `{ reviewId }`) |
 * | `POST /v1/review/memo` | operator only (`Authorization: Bearer`): non-binding reviewer memo |
 * | `POST /v1/drp/packs` | claimant only (`CCD-TAB-DRP`): DRP-1 pack |
 *
 * Every request, A2A included, is served for the client `clientAddress` finds under `proxyMode`
 * (on Railway: `X-Real-IP`, which the edge sets): the service limits drafts and review requests per
 * client and passes the client's address on to the indexer.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, timingSafeEqual } from 'node:crypto';
import { type AgentApp, createAgentApp, createLogger, type Logger } from '@opentab/agent-kit';
import { type ClientAddress, clientAddress, type ProxyMode } from '@opentab/indexer-client';
import type { Context } from 'hono';
import type { BureauService, Outcome } from './service.js';
import { bureauSkills } from './skills.js';

export interface BureauAppOptions {
  readonly service: BureauService;
  readonly card: Uint8Array;
  /** Earlier cards, still served at their own hash paths. */
  readonly previousCards?: readonly Uint8Array[];
  readonly publicBaseUrl: string;
  /** The memo route answers 404 without it. */
  readonly operatorToken?: string | null;
  /** How the client of a request is found (`TRUST_PROXY`). Default `off`: the socket address. */
  readonly proxyMode?: ProxyMode;
  readonly log?: Logger;
}

/** The socket address of a request served by @hono/node-server (its bindings carry `incoming`). */
function socketOf(env: unknown): string | undefined {
  return (env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
}

function send<T>(c: Context, out: Outcome<T>): Response {
  c.header('cache-control', 'no-store');
  if (out.ok) return c.json(out.value as object, out.status as 200);
  return c.json({ error: out.error, message: out.message }, out.status as 400);
}

async function jsonBody(c: Context): Promise<unknown> {
  if (!/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? '')) return undefined;
  try {
    return (await c.req.json()) as unknown;
  } catch {
    return undefined;
  }
}

function sameSecret(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

const STANDING_PATH = /^\/v1\/standing\/[^/]+\/explain$/;

/** Keeps standing keys out of the access log: `/v1/standing/<key>/explain` is logged as a template. */
export function redactingLogger(log: Logger): Logger {
  return (level, msg, fields) => {
    const path = fields?.['path'];
    log(level, msg, typeof path === 'string' && STANDING_PATH.test(path) ? { ...fields, path: '/v1/standing/:key/explain' } : fields);
  };
}

/** Builds the app. */
export function createBureauApp(opts: BureauAppOptions): AgentApp {
  const { service } = opts;
  const mode = opts.proxyMode ?? 'off';
  // The client of the request being served: set around the whole app (A2A skills, which see no
  // request headers, read it here too).
  const clients = new AsyncLocalStorage<ClientAddress>();
  const client = (): ClientAddress | null => clients.getStore() ?? null;
  const app = createAgentApp({
    name: 'bureau',
    card: opts.card,
    ...(opts.previousCards === undefined ? {} : { previousCards: opts.previousCards }),
    skills: bureauSkills(service, client),
    publicBaseUrl: opts.publicBaseUrl,
    log: redactingLogger(opts.log ?? createLogger({ name: 'bureau' })),
  });
  const serve = app.fetch;
  app.fetch = (request, env, ctx) => clients.run(clientAddress((name) => request.headers.get(name), socketOf(env), mode), () => serve(request, env, ctx));

  app.get('/v1/standing/:key/explain', async (c) => {
    const draft = c.req.query('draft');
    return send(c, await service.explain(c.req.param('key'), { draft: draft === '1' || draft === 'true', signal: c.req.raw.signal, client: client() }));
  });

  app.post('/v1/review', async (c) => {
    const body = await jsonBody(c);
    if (body === undefined) return c.json({ error: 'invalid_review', message: 'send application/json { key, reason, contact? }' }, 400);
    return send(c, await service.requestReview(body, { client: client() }));
  });

  app.post('/v1/review/memo', async (c) => {
    const token = opts.operatorToken ?? null;
    if (token === null) return c.json({ error: 'not_found', message: 'no such route' }, 404);
    const auth = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '');
    if (auth === null || !sameSecret(auth[1] as string, token)) {
      c.header('www-authenticate', 'Bearer');
      return c.json({ error: 'unauthorized', message: 'operator token required' }, 401);
    }
    const body = await jsonBody(c);
    if (body === undefined) return c.json({ error: 'invalid_request', message: 'send application/json { key, reason }' }, 400);
    return send(c, await service.reviewMemo(body, c.req.raw.signal));
  });

  app.post('/v1/drp/packs', (c) => service.drp(c.req.raw));
  return app;
}
