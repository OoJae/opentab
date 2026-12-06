/**
 * Notary's public app (`PORT`):
 *
 * - from @opentab/agent-kit: `GET /healthz`, `GET /cards/<sha256>.json`,
 *   `GET /.well-known/agent-card.json` (the current card, 200), `POST /a2a/v1` (and the card's own A2A path);
 * - free: `GET /v1/catalog`, `GET /v1/rules`, `POST /v1/lint`, `POST /v1/recheck/:token`;
 * - `POST /v1/repair`: 30 CCD, x402 `exact` only (its middleware is given in `repair.pay`);
 * - the edge: tab-gate's routes and `POST /v1/lint/bulk` forwarded to `TAB_GATE_URL`;
 * - the handshake's A2A binding (spec §5.1): a `SendMessage` that activates `urn:ccd-tab:v1` and
 *   carries a hello is relayed to tab-gate's handshake route, which holds the responder.
 *
 * Free routes that read the chain or fetch cards are admitted per client and cached (`free.ts`;
 * 429 when the client's slots or all slots are taken). At most `repairConcurrency` paid repairs ask
 * the model at once (`repair.ts`; 429 `repairs_busy` beyond, nothing settled or counted); only the
 * model step holds a slot, so a request whose body trickles in, or whose card host stalls, holds
 * none, and a re-sent header whose repair is kept is served without one. An answer whose repair
 * asked the model carries the exact middleware's model-call mark (`exact.ts`).
 */
import { type AgentApp, createAgentApp, edgeForward, type Logger, mountCardA2aPath, pricedRoutes } from '@opentab/agent-kit';
import { a2aHandshakeExtension, gateForward } from '@opentab/handshake';
import type { Context, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { firstIssue, jsonBody } from './api.js';
import { Limiter, notarySkills } from './card.js';
import { MODEL_CALL_HEADER } from './exact.js';
import { A2A_CLIENT, clientKey, FreeChecks, type ProxyMode } from './free.js';
import { NOTARY_PRICES, notaryCatalog } from './prices.js';
import type { HostedBadgeCheck } from './recheck.js';
import { repairCard, type RepairDeps, RepairRequest, REPAIRS_BUSY_RETRY_S } from './repair/repair.js';
import { ruleCatalogue } from './rules.js';
import { ChainUnavailableError, LintRequest, type SubjectDeps, tokenParam } from './subject.js';

export interface NotaryPublicOptions extends SubjectDeps {
  readonly card: Uint8Array;
  readonly previousCards?: readonly Uint8Array[];
  readonly publicBaseUrl: string;
  /** The repair API: its exact-payment middleware and its dependencies; null answers 503. */
  readonly repair: { readonly pay: MiddlewareHandler; readonly deps: Omit<RepairDeps, 'chain' | 'fetchCard' | 'publicBaseUrl' | 'modelSlots'> } | null;
  /** The hosted check-badge for recheck; null to report the local lint only. */
  readonly hosted: HostedBadgeCheck | null;
  readonly gate?: { readonly url: string; readonly fetch?: typeof fetch; readonly timeoutMs?: number };
  /** Concurrent free chain/fetch work in all. Default 8. */
  readonly freeConcurrency?: number;
  /** Concurrent free chain/fetch work per client. Default 2. */
  readonly freePerClient?: number;
  /** How long a free lint or recheck answer is kept, ms. Default 60 000; 0 keeps none. */
  readonly freeCacheTtlMs?: number;
  /** How the client of a free request is found (`TRUST_PROXY`, `free.ts`). Default `off`: the socket address. */
  readonly proxyMode?: ProxyMode;
  /** Paid repairs asking the model at once. Default 4. */
  readonly repairConcurrency?: number;
  readonly now?: () => number;
  readonly log?: Logger;
}

function problem(c: Context, status: 400 | 422 | 429 | 503, error: string, message: string, details?: readonly string[]): Response {
  return c.json({ error, message, ...(details === undefined ? {} : { details }) }, status);
}

export function createNotaryPublic(opts: NotaryPublicOptions): AgentApp {
  const catalog = notaryCatalog(opts.publicBaseUrl);
  const subjectDeps: SubjectDeps = { chain: opts.chain, fetchCard: opts.fetchCard };
  const free = new FreeChecks({
    ...subjectDeps,
    hosted: opts.hosted,
    max: opts.freeConcurrency ?? 8,
    perClient: opts.freePerClient ?? 2,
    ...(opts.freeCacheTtlMs === undefined ? {} : { cacheTtlMs: opts.freeCacheTtlMs }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  const proxyMode = opts.proxyMode ?? 'off';
  const skills = notarySkills(catalog, { lint: (req) => free.lint(A2A_CLIENT, req) });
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
    const report = await free.lint(clientKey(c, proxyMode), req.data);
    if (report === null) return busy(c);
    return c.json({ pass: report.pass, mode: report.mode, failed: report.failed, warnings: report.warnings, signature: report.signature });
  });

  app.post('/v1/recheck/:token', async (c) => {
    const t = tokenParam.safeParse(c.req.param('token'));
    if (!t.success) return problem(c, 400, 'bad_request', firstIssue(t.error));
    const result = await free.recheck(clientKey(c, proxyMode), BigInt(t.data));
    return result === null ? busy(c) : c.json(result);
  });

  const repair = opts.repair;
  if (repair === null) {
    app.post('/v1/repair', (c) => problem(c, 503, 'repair_unavailable', 'repairs are not configured on this deployment'));
  } else {
    // Bounds the repairs asking the model at once (repair.ts); a re-sent paid header is served its kept repair without one.
    const modelSlots = new Limiter(opts.repairConcurrency ?? 4);
    app.post('/v1/repair', repair.pay, async (c) => {
      const raw = await jsonBody(c);
      if (raw instanceof Response) return raw;
      const req = RepairRequest.safeParse(raw);
      if (!req.success) return problem(c, 400, 'bad_request', firstIssue(req.error));
      const out = await repairCard(req.data, { ...repair.deps, ...subjectDeps, publicBaseUrl: opts.publicBaseUrl, modelSlots }, c.req.raw.signal);
      // For the exact middleware only: it counts an unsettled answer that asked the model, and removes the mark.
      if (out.modelCalled === true) c.header(MODEL_CALL_HEADER, '1');
      if (!out.ok && out.status === 429) {
        return c.json({ error: out.error, message: out.message, retryAfterSeconds: REPAIRS_BUSY_RETRY_S }, 429, { 'Retry-After': String(REPAIRS_BUSY_RETRY_S) });
      }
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
