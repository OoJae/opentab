/**
 * The standing API (services/indexer/API.md): Hono routes over the database, the SSE hub and the
 * health of the background jobs. Every path and query parameter is validated before use; errors are
 * `{ error, message }` with a snake_case code.
 */
import { randomUUID } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import { isAccountAddress, U64_MAX } from '@opentab/codec';
import { BUREAU_EVENT_KINDS, type BureauModule, type Health, reviewRequestSchema } from '@opentab/indexer-client';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { type BureauModuleStatus, bureauModuleHistory, moduleEntryJson, moduleHistoryComplete } from '../bureau/module.js';
import { parseStandingKey } from '../bureau/views.js';
import type { Sql } from '../db/sql.js';
import type { FollowerStatus } from '../ingest/follower.js';
import { type Logger, messageOf } from '../log.js';
import type { PaidCallReading } from '../metrics/prometheus.js';
import { ledgerSnapshot, type MetricsConfig, metricsSummary } from '../metrics/summary.js';
import { explain } from '../standing/explain.js';
import type { LiveTxLookup } from './liveTx.js';
import {
  agentDetail,
  cis8Key,
  decodeCursor,
  lineRecord,
  listAgents,
  listAnchors,
  listBureauEvents,
  listCis8Keys,
  listOwners,
  sellerRecord,
  standingFacts,
  standingRecord,
  storedTx,
  storeReview,
  tabRecord,
  walletHistory,
} from './queries.js';
import { RateLimiter } from './rateLimit.js';
import type { EventHub } from './sse.js';

export interface AppDeps {
  readonly sql: Sql;
  readonly hub: EventHub;
  readonly log: Logger;
  /** Team-controlled accounts (docs/provenance.md). */
  readonly team: ReadonlySet<string>;
  readonly metrics: MetricsConfig;
  readonly paidCalls: () => PaidCallReading | null;
  readonly status: () => { readonly follower: FollowerStatus; readonly cis8004: string; readonly cis8: string };
  /** Undecodable events recorded from history before a pinned module (src/ingest/undecodable.ts). */
  readonly undecodableCount?: () => Promise<number>;
  /** The module tab_bureau runs, against `EXPECTED_BUREAU_MODULE` (src/bureau/module.ts). */
  readonly bureauModule: () => BureauModuleStatus;
  /** Reads unrecorded transactions from the node; null disables it. */
  readonly liveTx: LiveTxLookup | null;
  /** `<index,subindex>` of tab_bureau, quoted in explanations. */
  readonly bureau: string;
  /** Exact origins allowed by CORS (the web app). Empty: no CORS headers. */
  readonly corsOrigins: readonly string[];
  /** Use the last X-Forwarded-For hop as the client address (behind Railway's proxy). */
  readonly trustProxy: boolean;
  /** Requests per client per minute. Default 300. */
  readonly rateLimitPerMinute?: number;
  /** Review requests per client per hour. Default 5. */
  readonly reviewsPerHour?: number;
  /** Lag (blocks) above which /healthz reports degraded. Default 120. */
  readonly maxLagBlocks?: number;
  readonly now?: () => number;
}

class HttpError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;

  constructor(status: ContentfulStatusCode, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = (what: string): HttpError => new HttpError(404, 'not_found', `${what} not found`);
const invalid = (message: string): HttpError => new HttpError(400, 'invalid_request', message);

const U64 = /^(0|[1-9][0-9]{0,19})$/;
function u64Param(v: string, what: string): string {
  if (!U64.test(v) || BigInt(v) > U64_MAX) throw invalid(`${what} must be a decimal u64`);
  return v;
}

function hashParam(v: string): string {
  if (!/^[0-9a-f]{64}$/.test(v)) throw invalid('hash must be 64 lowercase hex characters');
  return v;
}

const limitSchema = z.coerce.number().int().min(1).max(500).default(100);
const statusSchema = z.enum(['Active', 'Revoked']).optional();
const textParam = z.string().min(1).max(256).regex(/^[\x20-\x7e]+$/, 'printable ASCII');

function query<T extends z.ZodType>(c: Context, schema: T): z.infer<T> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw invalid(parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '));
  return parsed.data;
}

const ownerSchema = z
  .string()
  .refine((v) => isAccountAddress(v), 'owner must be a base58 account address')
  .optional();

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const now = deps.now ?? Date.now;
  const limiter = new RateLimiter({ limit: deps.rateLimitPerMinute ?? 300, windowMs: 60_000, now });
  const reviewLimiter = new RateLimiter({ limit: deps.reviewsPerHour ?? 5, windowMs: 3_600_000, now });
  const reviewKeyLimiter = new RateLimiter({ limit: 20, windowMs: 86_400_000, now });

  const clientIp = (c: Context): string => {
    if (deps.trustProxy) {
      const hops = (c.req.header('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const last = hops.at(-1);
      if (last !== undefined) return last.slice(0, 64);
    }
    try {
      return getConnInfo(c).remote.address ?? 'unknown';
    } catch {
      return 'unknown';
    }
  };

  app.use('*', async (c, next) => {
    const started = now();
    await next();
    deps.log('info', 'request', { method: c.req.method, route: c.req.routePath, status: c.res.status, ms: now() - started });
  });

  if (deps.corsOrigins.length > 0) {
    const allowed = new Set(deps.corsOrigins);
    app.use(
      '*',
      cors({
        origin: (origin) => (allowed.has(origin) ? origin : null),
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowHeaders: ['content-type', 'last-event-id'],
        maxAge: 600,
      }),
    );
  }

  app.use('*', async (c, next) => {
    if (c.req.path === '/healthz') return next();
    const r = limiter.take(clientIp(c));
    if (!r.ok) {
      c.header('retry-after', String(Math.ceil(r.retryAfterMs / 1000)));
      return c.json({ error: 'rate_limited', message: 'too many requests' }, 429);
    }
    return next();
  });

  // --- agents -----------------------------------------------------------------------------------
  app.get('/v1/agents', async (c) => {
    const q = query(c, z.object({ status: statusSchema, owner: ownerSchema, limit: limitSchema, cursor: z.string().max(512).optional() }));
    const after = q.cursor === undefined ? null : decodeCursor(q.cursor, 1, U64)?.[0];
    if (after === undefined) throw invalid('malformed cursor');
    return c.json(await listAgents(deps.sql, { status: q.status ?? null, owner: q.owner ?? null, after, limit: q.limit }, deps.team));
  });

  app.get('/v1/agents/:token', async (c) => {
    const r = await agentDetail(deps.sql, u64Param(c.req.param('token'), 'token'), deps.team);
    if (r === null) throw notFound('agent');
    return c.json(r);
  });

  app.get('/v1/agents/:token/wallet-history', async (c) => {
    const r = await walletHistory(deps.sql, u64Param(c.req.param('token'), 'token'));
    if (r === null) throw notFound('agent');
    return c.json(r);
  });

  app.get('/v1/owners', async (c) => {
    const q = query(c, z.object({ limit: limitSchema, cursor: z.string().max(512).optional() }));
    const after = q.cursor === undefined ? null : decodeCursor(q.cursor, 1, /^[1-9A-HJ-NP-Za-km-z]{50}$/)?.[0];
    if (after === undefined) throw invalid('malformed cursor');
    return c.json(await listOwners(deps.sql, after, q.limit, deps.team));
  });

  // --- CIS-8 ------------------------------------------------------------------------------------
  app.get('/v1/cis8/keys', async (c) => {
    const q = query(
      c,
      z.object({ owner: ownerSchema, namespace: textParam.optional(), status: statusSchema, limit: limitSchema, cursor: z.string().max(512).optional() }),
    );
    let after: [string, string, string] | null = null;
    if (q.cursor !== undefined) {
      const parts = decodeCursor(q.cursor, 3, /^[\x20-\x7e]{1,512}$/);
      if (parts === null) throw invalid('malformed cursor');
      after = [parts[0] as string, parts[1] as string, parts[2] as string];
    }
    return c.json(await listCis8Keys(deps.sql, { owner: q.owner ?? null, namespace: q.namespace ?? null, status: q.status ?? null, after, limit: q.limit }));
  });

  app.get('/v1/cis8/keys/:namespace/:keyId', async (c) => {
    const ns = textParam.safeParse(c.req.param('namespace'));
    const keyId = c.req.param('keyId');
    if (!ns.success) throw invalid('namespace must be 1-256 printable ASCII characters');
    if (!/^(?:[0-9a-f]{2}){1,256}$/.test(keyId)) throw invalid('keyId must be lowercase hex of the key bytes');
    const r = await cis8Key(deps.sql, ns.data, keyId);
    if (r === null) throw notFound('key');
    return c.json(r);
  });

  // --- bureau -----------------------------------------------------------------------------------
  app.get('/v1/bureau/sellers/:token', async (c) => {
    const r = await sellerRecord(deps.sql, u64Param(c.req.param('token'), 'token'));
    if (r === null) throw notFound('seller');
    return c.json(r);
  });

  app.get('/v1/bureau/lines/:lineId', async (c) => {
    const r = await lineRecord(deps.sql, u64Param(c.req.param('lineId'), 'lineId'));
    if (r === null) throw notFound('line');
    return c.json(r);
  });

  app.get('/v1/bureau/tabs/:tabId', async (c) => {
    const r = await tabRecord(deps.sql, u64Param(c.req.param('tabId'), 'tabId'));
    if (r === null) throw notFound('tab');
    return c.json(r);
  });

  app.get('/v1/bureau/module', async (c) => {
    const m = deps.bureauModule();
    const height = deps.status().follower.height;
    const body: BureauModule = {
      contract: deps.bureau,
      expected: m.expected,
      live: m.live === null ? null : { moduleRef: m.live.moduleRef, height: m.live.height.toString(), checkedAt: new Date(m.live.checkedAtMs).toISOString() },
      matches: m.matches,
      error: m.error,
      history: (await bureauModuleHistory(deps.sql)).map(moduleEntryJson),
      historyThrough: height !== null && (await moduleHistoryComplete(deps.sql)) ? height.toString() : null,
    };
    return c.json(body);
  });

  app.get('/v1/bureau/events', async (c) => {
    const q = query(c, z.object({ since: z.string().max(512).optional(), kind: z.enum(BUREAU_EVENT_KINDS).optional(), limit: limitSchema }));
    let after: [string, string, string] = ['-1', '0', '0'];
    if (q.since !== undefined) {
      if (U64.test(q.since)) after = [q.since, '2147483647', '2147483647'];
      else {
        const parts = decodeCursor(q.since, 3, /^(0|[1-9][0-9]{0,19})$/);
        if (parts === null) throw invalid('since must be a block height or a next cursor');
        after = [parts[0] as string, parts[1] as string, parts[2] as string];
      }
    }
    return c.json(await listBureauEvents(deps.sql, { after, kind: q.kind ?? null, limit: q.limit }));
  });

  // --- standing ---------------------------------------------------------------------------------
  const keyParam = (c: Context): string => {
    const key = c.req.param('key') ?? '';
    if (parseStandingKey(key) === null) throw invalid('key must be a base58 account address or 64 lowercase hex characters');
    return key;
  };

  app.get('/v1/standing/:key', async (c) => {
    const f = await standingFacts(deps.sql, keyParam(c), deps.bureau);
    if (f === null) throw notFound('standing key');
    return c.json(await standingRecord(deps.sql, f));
  });

  app.get('/v1/standing/:key/explain', async (c) => {
    const f = await standingFacts(deps.sql, keyParam(c), deps.bureau);
    if (f === null) throw notFound('standing key');
    return c.json(explain(f, now()));
  });

  app.post('/v1/review', bodyLimit({ maxSize: 4096, onError: () => { throw new HttpError(413, 'body_too_large', 'the body is larger than 4096 bytes'); } }), async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      throw new HttpError(415, 'unsupported_media_type', 'send Content-Type: application/json');
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new HttpError(400, 'invalid_json', 'the body is not JSON');
    }
    const parsed = reviewRequestSchema.safeParse(body);
    if (!parsed.success) throw invalid(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    const ip = reviewLimiter.take(clientIp(c));
    const perKey = reviewKeyLimiter.take(parsed.data.key);
    if (!ip.ok || !perKey.ok) {
      c.header('retry-after', String(Math.ceil(Math.max(ip.retryAfterMs, perKey.retryAfterMs) / 1000)));
      return c.json({ error: 'rate_limited', message: 'too many review requests' }, 429);
    }
    const id = randomUUID();
    await storeReview(deps.sql, id, parsed.data.key, parsed.data.reason, parsed.data.contact ?? null, now());
    deps.log('info', 'review requested', { reviewId: id });
    return c.json({ reviewId: id }, 202);
  });

  // --- transactions, metrics, anchors -------------------------------------------------------------
  app.get('/v1/tx/:hash', async (c) => {
    const hash = hashParam(c.req.param('hash'));
    const stored = await storedTx(deps.sql, hash);
    if (stored !== null) return c.json(stored);
    if (deps.liveTx === null) throw notFound('transaction');
    let live;
    try {
      live = await deps.liveTx(hash);
    } catch (e) {
      deps.log('warn', 'live transaction lookup failed', { error: messageOf(e) });
      throw new HttpError(503, 'chain_unavailable', 'the node could not be read; try again');
    }
    if (live === null) throw notFound('finalized transaction');
    return c.json(live);
  });

  app.get('/v1/metrics/summary', async (c) => c.json(await metricsSummary(deps.sql, deps.metrics, deps.paidCalls(), now())));
  app.get('/v1/metrics/ledger', async (c) => c.json(await ledgerSnapshot(deps.sql, deps.metrics)));
  app.get('/v1/anchors', async (c) => c.json(await listAnchors(deps.sql)));

  // --- events -------------------------------------------------------------------------------------
  app.get('/v1/events', (c) => {
    const raw = c.req.header('last-event-id') ?? c.req.query('lastEventId');
    let last: bigint | null = null;
    if (raw !== undefined && raw !== '') {
      if (!/^[0-9]{1,19}$/.test(raw)) throw invalid('Last-Event-ID must be a decimal event id');
      last = BigInt(raw);
    }
    const res = deps.hub.connect(last);
    if (res === null) throw new HttpError(503, 'too_many_clients', 'the event stream is full; retry later');
    return res;
  });

  // --- health -------------------------------------------------------------------------------------
  app.get('/healthz', async (c) => {
    let database: Health['database'] = 'ok';
    let recorded = 0;
    try {
      await deps.sql.query('SELECT 1');
      recorded = (await deps.undecodableCount?.()) ?? 0;
    } catch {
      database = 'down';
    }
    const s = deps.status();
    const m = deps.bureauModule();
    const lag = s.follower.height !== null && s.follower.tip !== null ? s.follower.tip - s.follower.height : null;
    const degraded =
      s.follower.halted !== null ||
      lag === null ||
      lag > BigInt(deps.maxLagBlocks ?? 120) ||
      s.cis8004.startsWith('failed') ||
      s.cis8.startsWith('failed') ||
      s.cis8.startsWith('halted') ||
      m.matches === false;
    const body: Health = {
      status: database === 'down' ? 'down' : degraded ? 'degraded' : 'ok',
      database,
      follower: {
        height: s.follower.height?.toString() ?? null,
        tip: s.follower.tip?.toString() ?? null,
        lag: lag === null || lag < 0n ? null : lag.toString(),
        halted: s.follower.halted,
      },
      bootstrap: { cis8004: s.cis8004.slice(0, 64), cis8: s.cis8.slice(0, 64) },
      undecodable: { recorded },
      bureauModule: {
        expected: m.expected,
        live: m.live?.moduleRef ?? null,
        matches: m.matches,
        checkedAt: m.live === null ? null : new Date(m.live.checkedAtMs).toISOString(),
      },
    };
    return c.json(body, database === 'down' ? 503 : 200);
  });

  app.notFound((c) => c.json({ error: 'not_found', message: 'no such route' }, 404));
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.code, message: err.message }, err.status);
    deps.log('error', 'unhandled error', { route: c.req.routePath, error: messageOf(err) });
    return c.json({ error: 'internal_error', message: 'internal error' }, 500);
  });
  return app;
}
