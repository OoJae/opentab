/**
 * Notary's public app (`PORT`):
 *
 * - from @opentab/agent-kit: `GET /healthz`, `GET /cards/<sha256>.json`,
 *   `GET /.well-known/agent-card.json` (302), `POST /a2a/v1` (and the card's own A2A path);
 * - free: `GET /v1/catalog`, `GET /v1/rules`, `POST /v1/lint`, `POST /v1/recheck/:token`;
 * - `POST /v1/repair`: 25 CCD, x402 `exact` only (its middleware is given in `repair.pay`);
 * - the edge: tab-gate's routes and `POST /v1/lint/bulk` forwarded to `TAB_GATE_URL`;
 * - the handshake's A2A binding (spec §5.1): a `SendMessage` that activates `urn:ccd-tab:v1` and
 *   carries a hello is relayed to tab-gate's handshake route, which holds the responder.
 *
 * Free routes that read the chain or fetch cards share a concurrency limit (429 when full).
 */
import { type AgentApp, createAgentApp, edgeForward, type Logger, mountCardA2aPath, pricedRoutes } from '@opentab/agent-kit';
import { a2aHandshakeExtension, gateForward } from '@opentab/handshake';
import type { Context, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { firstIssue, jsonBody } from './api.js';
import { Limiter, notarySkills } from './card.js';
import { lintSubject } from './lint.js';
import { NOTARY_PRICES, notaryCatalog } from './prices.js';
import { type HostedBadgeCheck, recheck } from './recheck.js';
import { repairCard, type RepairDeps, RepairRequest } from './repair/repair.js';
import { ruleCatalogue } from './rules.js';
import { ChainUnavailableError, LintRequest, resolveSubject, type SubjectDeps, tokenParam } from './subject.js';

export interface NotaryPublicOptions extends SubjectDeps {
  readonly card: Uint8Array;
  readonly previousCards?: readonly Uint8Array[];
  readonly publicBaseUrl: string;
  /** The repair API: its exact-payment middleware and its dependencies; null answers 503. */
  readonly repair: { readonly pay: MiddlewareHandler; readonly deps: Omit<RepairDeps, 'chain' | 'fetchCard' | 'publicBaseUrl'> } | null;
  /** The hosted check-badge for recheck; null to report the local lint only. */
  readonly hosted: HostedBadgeCheck | null;
  readonly gate?: { readonly url: string; readonly fetch?: typeof fetch; readonly timeoutMs?: number };
  /** Concurrent free chain/fetch work. Default 8. */
  readonly freeConcurrency?: number;
  readonly log?: Logger;
}

function problem(c: Context, status: 400 | 422 | 429 | 503, error: string, message: string, details?: readonly string[]): Response {
  return c.json({ error, message, ...(details === undefined ? {} : { details }) }, status);
}

export function createNotaryPublic(opts: NotaryPublicOptions): AgentApp {
  const catalog = notaryCatalog(opts.publicBaseUrl);
  const limiter = new Limiter(opts.freeConcurrency ?? 8);
  const subjectDeps: SubjectDeps = { chain: opts.chain, fetchCard: opts.fetchCard };
  const skills = notarySkills(catalog, { ...subjectDeps, limiter });
  // The A2A endpoint is served here and the responder runs in tab-gate: relay, as the edge does.
  const extensions =
    opts.gate === undefined
      ? []
      : [a2aHandshakeExtension(gateForward({ gateUrl: opts.gate.url, ...(opts.gate.fetch === undefined ? {} : { fetch: opts.gate.fetch }) }))];
  const app = createAgentApp({
    name: 'notary',
    card: opts.card,
    skills,
    publicBaseUrl: opts.publicBaseUrl,
    bodyLimitBytes: 256 * 1024,
    a2a: { extensions },
    ...(opts.previousCards === undefined ? {} : { previousCards: opts.previousCards }),
    ...(opts.log === undefined ? {} : { log: opts.log }),
  });
  mountCardA2aPath(app, opts.card, skills, opts.publicBaseUrl, opts.log, extensions);
  const busy = (c: Context) => problem(c, 429, 'too_many_requests', 'free checks are busy; try again shortly');

  app.get('/v1/catalog', (c) => c.json(catalog));
  app.get('/v1/rules', (c) => c.json({ rules: ruleCatalogue() }));

  app.post('/v1/lint', async (c) => {
    const raw = await jsonBody(c);
    if (raw instanceof Response) return raw;
    const req = LintRequest.safeParse(raw);
    if (!req.success) return problem(c, 400, 'bad_request', firstIssue(req.error));
    const report = await limiter.run(async () => lintSubject(await resolveSubject(req.data, subjectDeps)));
    if (report === null) return busy(c);
    return c.json({ pass: report.pass, mode: report.mode, failed: report.failed, warnings: report.warnings, signature: report.signature });
  });

  app.post('/v1/recheck/:token', async (c) => {
    const t = tokenParam.safeParse(c.req.param('token'));
    if (!t.success) return problem(c, 400, 'bad_request', firstIssue(t.error));
    const result = await limiter.run(() => recheck(BigInt(t.data), { ...subjectDeps, hosted: opts.hosted }));
    return result === null ? busy(c) : c.json(result);
  });

  const repair = opts.repair;
  if (repair === null) {
    app.post('/v1/repair', (c) => problem(c, 503, 'repair_unavailable', 'repairs are not configured on this deployment'));
  } else {
    app.post('/v1/repair', repair.pay, async (c) => {
      const raw = await jsonBody(c);
      if (raw instanceof Response) return raw;
      const req = RepairRequest.safeParse(raw);
      if (!req.success) return problem(c, 400, 'bad_request', firstIssue(req.error));
      const out = await repairCard(req.data, { ...repair.deps, ...subjectDeps, publicBaseUrl: opts.publicBaseUrl }, c.req.raw.signal);
      if (!out.ok) return c.json({ error: out.error, message: out.message, ...(out.details === undefined ? {} : { details: out.details }) }, out.status);
      return c.json(out.result, 200);
    });
  }

  if (opts.gate !== undefined) {
    app.all(
      '*',
      edgeForward({
        gateUrl: opts.gate.url,
        priced: pricedRoutes(NOTARY_PRICES),
        ...(opts.gate.fetch === undefined ? {} : { fetch: opts.gate.fetch }),
        ...(opts.gate.timeoutMs === undefined ? {} : { timeoutMs: opts.gate.timeoutMs }),
      }),
    );
  }
  // Replaces agent-kit's handler: chain failures are 503; client errors keep their 4xx status.
  app.onError((err, c) => {
    if (err instanceof ChainUnavailableError) return problem(c, 503, 'chain_unavailable', 'the registry could not be read; nothing was charged');
    if (err instanceof HTTPException && err.status < 500) return c.json({ error: 'bad_request', message: err.message || 'request refused' }, err.status);
    opts.log?.('error', 'unhandled error', { path: c.req.path, error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: 'internal_error', message: 'internal error' }, 500);
  });
  return app;
}
