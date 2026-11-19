/**
 * Notary's tab-paid API: the upstream tab-gate puts on tabs, served on the private listener
 * (`API_PORT`) only. `POST /v1/lint/bulk` (2 CCD per call, one check per call) answers the detailed
 * lint; refusals (400, 413, 415, 503) are error statuses, so tab-gate charges them 0.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { lintSubject } from './lint.js';
import { ChainUnavailableError, LintRequest, resolveSubject, type SubjectDeps } from './subject.js';

export interface NotaryApiDeps extends SubjectDeps {
  readonly log?: Logger;
  /** Default 256 KiB. */
  readonly bodyLimitBytes?: number;
}

function problem(c: Context, status: 400 | 404 | 413 | 415 | 500 | 503, error: string, message: string): Response {
  return c.json({ error, message }, status);
}

/** Reads a JSON body; a Response when it is refused. */
export async function jsonBody(c: Context): Promise<unknown> {
  if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return problem(c, 415, 'unsupported_media_type', 'send application/json');
  }
  try {
    return (await c.req.json()) as unknown;
  } catch {
    return problem(c, 400, 'bad_request', 'body is not JSON');
  }
}

export function firstIssue(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  const i = error.issues[0];
  return i === undefined ? 'invalid input' : `${i.path.map(String).join('.') || 'input'}: ${i.message}`;
}

export function createNotaryApi(deps: NotaryApiDeps): Hono {
  const log = deps.log ?? silentLogger;
  const limit = deps.bodyLimitBytes ?? 256 * 1024;
  const app = new Hono();
  app.use(async (c, next) => {
    const started = performance.now();
    await next();
    log('info', 'api request', { method: c.req.method, path: c.req.path, status: c.res.status, ms: Math.round(performance.now() - started) });
  });
  app.use(bodyLimit({ maxSize: limit, onError: (c) => problem(c, 413, 'payload_too_large', `bodies are limited to ${limit} bytes`) }));
  app.get('/healthz', (c) => c.json({ status: 'ok', name: 'notary-api' }));
  app.post('/v1/lint/bulk', async (c) => {
    const raw = await jsonBody(c);
    if (raw instanceof Response) return raw;
    const req = LintRequest.safeParse(raw);
    if (!req.success) return problem(c, 400, 'bad_request', firstIssue(req.error));
    return c.json(lintSubject(await resolveSubject(req.data, deps)), 200);
  });
  app.notFound((c) => problem(c, 404, 'not_found', 'no such route'));
  app.onError((err, c) => {
    if (err instanceof ChainUnavailableError) return problem(c, 503, 'chain_unavailable', 'the registry could not be read; nothing was charged');
    log('error', 'unhandled error', { path: c.req.path, error: err instanceof Error ? err.message : String(err) });
    return problem(c, 500, 'internal_error', 'internal error');
  });
  return app;
}
