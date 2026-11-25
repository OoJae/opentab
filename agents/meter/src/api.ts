/**
 * Meter's paid API: the upstream tab-gate puts on tabs. It is served on its own listener on the
 * private network only (`API_PORT`); buyers reach it through tab-gate, which takes the payment,
 * signs the receipt and charges only answers with a status below 400.
 *
 * An agent record from the registry fallback (the indexer could not answer; no history, no keys)
 * is not what `GET /v1/agents/:token` sells, so that answer, and an `ask` that returns it, carry
 * {@link CHARGE_HEADER} `0`: tab-gate receipts the call at 0 (an exact payment is not settled) and
 * removes the header. The buyer still gets the record, marked `source: "registry"`.
 *
 * Routes (prices in {@link METER_PRICES}): `GET /v1/agents`, `/v1/agents/:token`,
 * `/v1/agents/:token/wallet-history`, `/v1/agents/:token/badge`, `/v1/cis8/keys`,
 * `/v1/cis8/keys/:namespace/:keyId`, `/v1/check`, `POST /v1/ask`, and `GET /healthz`.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AskService } from './ask/ask.js';
import { runQuery } from './ask/query.js';
import { MODEL_CALL_HEADER } from './askLimit.js';
import { DataError } from './data/port.js';
import { agentListQuery, askBody, checkQuery, firstIssue, keyIdParam, keyListQuery, keyTypeParam, namespaceParam, tokenParam } from './params.js';
import type { Answer, MeterService } from './service.js';

export interface MeterApiDeps {
  readonly service: MeterService;
  /** Null when no ANTHROPIC_API_KEY is configured: `ask` answers 503. */
  readonly ask: AskService | null;
  readonly log?: Logger;
  /** Request body cap in bytes. Default 16 KiB. */
  readonly bodyLimitBytes?: number;
}

function problem(c: Context, status: 400 | 404 | 413 | 415 | 422 | 500 | 503, error: string, message: string): Response {
  return c.json({ error, message }, status);
}

/**
 * tab-gate's upstream-stated charge (`@opentab/seller`'s `CHARGE_HEADER`; Meter runs without the
 * seller package, and a test keeps the two equal).
 */
export const CHARGE_HEADER = 'ccd-tab-charge';

/** Marks a partial answer as free for tab-gate. */
function uncharged(c: Context, a: Answer): void {
  if (a.status === 200 && a.partial === true) c.header(CHARGE_HEADER, '0');
}

function answer(c: Context, a: Answer): Response {
  uncharged(c, a);
  return c.json(a.body, a.status);
}

/** The query string as a flat record (repeated keys: the last one wins; arrays are refused by the schemas). */
function queryOf(c: Context): Record<string, string> {
  return Object.fromEntries(new URL(c.req.url).searchParams);
}

/** Builds the paid API app. */
export function createMeterApi(deps: MeterApiDeps): Hono {
  const log = deps.log ?? silentLogger;
  const limit = deps.bodyLimitBytes ?? 16 * 1024;
  const { service } = deps;
  const app = new Hono();

  app.use(async (c, next) => {
    const started = performance.now();
    await next();
    log('info', 'api request', { method: c.req.method, path: c.req.path, status: c.res.status, ms: Math.round(performance.now() - started) });
  });
  app.use(bodyLimit({ maxSize: limit, onError: (c) => problem(c, 413, 'payload_too_large', `bodies are limited to ${limit} bytes`) }));

  app.get('/healthz', (c) => c.json({ status: 'ok', name: 'meter-api' }));

  app.get('/v1/agents', async (c) => {
    const q = agentListQuery.safeParse(queryOf(c));
    if (!q.success) return problem(c, 400, 'bad_request', firstIssue(q.error));
    return answer(c, await service.listAgents(q.data));
  });

  const withToken = (run: (token: bigint) => Promise<Answer>) => async (c: Context) => {
    const t = tokenParam.safeParse(c.req.param('token'));
    if (!t.success) return problem(c, 400, 'bad_request', firstIssue(t.error));
    return answer(c, await run(BigInt(t.data)));
  };
  app.get('/v1/agents/:token', withToken((t) => service.agent(t)));
  app.get('/v1/agents/:token/wallet-history', withToken((t) => service.walletHistory(t)));
  app.get('/v1/agents/:token/badge', withToken((t) => service.badge(t)));

  app.get('/v1/cis8/keys', async (c) => {
    const q = keyListQuery.safeParse(queryOf(c));
    if (!q.success) return problem(c, 400, 'bad_request', firstIssue(q.error));
    return answer(c, await service.listKeys(q.data));
  });

  app.get('/v1/cis8/keys/:namespace/:keyId', async (c) => {
    const ns = namespaceParam.safeParse(c.req.param('namespace'));
    const id = keyIdParam.safeParse(c.req.param('keyId'));
    const type = keyTypeParam.default('ed25519').safeParse(c.req.query('keyType'));
    if (!ns.success) return problem(c, 400, 'bad_request', firstIssue(ns.error));
    if (!id.success) return problem(c, 400, 'bad_request', firstIssue(id.error));
    if (!type.success) return problem(c, 400, 'bad_request', firstIssue(type.error));
    return answer(c, await service.key({ namespace: ns.data, keyId: id.data, keyType: type.data }));
  });

  app.get('/v1/check', async (c) => {
    const q = checkQuery.safeParse(queryOf(c));
    if (!q.success) return problem(c, 400, 'bad_request', firstIssue(q.error));
    return answer(c, await service.check(BigInt(q.data.token), q.data.payTo));
  });

  app.post('/v1/ask', async (c) => {
    if (deps.ask === null) return problem(c, 503, 'ask_unavailable', 'ask is not configured on this deployment; nothing was charged');
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return problem(c, 415, 'unsupported_media_type', 'send application/json');
    }
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return problem(c, 400, 'bad_request', 'body is not JSON');
    }
    const body = askBody.safeParse(raw);
    if (!body.success) return problem(c, 400, 'bad_request', firstIssue(body.error));
    const resolved = await deps.ask.resolve(body.data.question, c.req.raw.signal);
    // The edge counts marked answers against the buyer's limit (askLimit.ts).
    if (resolved.modelCalled) c.header(MODEL_CALL_HEADER, '1');
    if (!resolved.ok) return problem(c, resolved.status, resolved.error, resolved.message);
    const result = await runQuery(service, resolved.query);
    if (result.status !== 200) return answer(c, result);
    uncharged(c, result);
    return c.json({ query: resolved.query, result: result.body }, 200);
  });

  app.notFound((c) => problem(c, 404, 'not_found', 'no such route'));
  app.onError((err, c) => {
    if (err instanceof DataError) {
      log('warn', 'data source failed', { path: c.req.path, kind: err.kind, error: err.message });
      return problem(c, 503, 'data_unavailable', 'the data source could not answer; nothing was charged');
    }
    log('error', 'unhandled error', { path: c.req.path, error: err instanceof Error ? err.message : String(err) });
    return problem(c, 500, 'internal_error', 'internal error');
  });
  return app;
}
