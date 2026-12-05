/**
 * The standing API (services/indexer/API.md): Hono routes over the database, the SSE hub and the
 * health of the background jobs. Every path and query parameter is validated before use; errors are
 * `{ error, message }` with a snake_case code.
 */
import { randomUUID } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import { isAccountAddress, U64_MAX } from '@opentab/codec';
import { BUREAU_EVENT_KINDS, type BureauModule, type ClientAddress, clientAddress, type Health, type ProxyMode, reviewRequestSchema } from '@opentab/indexer-client';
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
import { LiveTxBusyError, LiveTxLimitError, type LiveTxLookup } from './liveTx.js';
import {
  admitReview,
  agentDetail,
  cis8Key,
  decodeCursor,
  lineRecord,
  listAgents,
  listAnchors,
  listBureauEvents,
  listCis8Keys,
  listOwners,
  reviewStatus,
  sellerRecord,
  standingFacts,
  standingRecord,
  storedTx,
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
  /**
   * Reads unrecorded transactions from the node, charging the client key it is given (its per-client
   * limits live in `liveTxLookup`); null disables it.
   */
  readonly liveTx: LiveTxLookup | null;
  /** `<index,subindex>` of tab_bureau, quoted in explanations. */
  readonly bureau: string;
  /** Exact origins allowed by CORS (the web app). Empty: no CORS headers. */
  readonly corsOrigins: readonly string[];
  /**
   * How the client of a request is found (`clientAddress` in @opentab/indexer-client): `railway`,
   * `last-hop` or `off`. Unset: `last-hop` when `trustProxy`, else `off`.
   */
  readonly proxyMode?: ProxyMode;
  /** Older form of `proxyMode`: true is `last-hop` (the last X-Forwarded-For entry). */
  readonly trustProxy: boolean;
  /** Requests per client per minute. Default 300. */
  readonly rateLimitPerMinute?: number;
  /** Requests per minute for each caller on Railway's private network (`railway` mode). Default 3 000. */
  readonly privateRateLimitPerMinute?: number;
  /** Review requests per client per hour. Default 5. */
  readonly reviewsPerHour?: number;
  /** Review requests stored per standing key per 24 hours; beyond it the key's open request is answered. Default 20. */
  readonly reviewsPerKeyPerDay?: number;
  /** Called with the id of each newly stored review request (the id-only webhook). Must not throw. */
  readonly onReviewStored?: (reviewId: string) => void;
  /** Whether this indexer has an anchor key (`GET /v1/anchors` says `anchoring: on`). Default false. */
  readonly anchoring?: boolean;
  /** Lag (blocks) above which /healthz reports degraded. Default 120. */
  readonly maxLagBlocks?: number;
  /** /healthz reports degraded when the node has not answered the follower's tip read for this long. Default 90 s. */
  readonly followerStaleMs?: number;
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

/** The largest values of the SQL types chain positions are cast to (BIGINT heights and event ids, INTEGER indexes). */
const I64_MAX = 9_223_372_036_854_775_807n;
const I32_MAX = 2_147_483_647n;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Security headers on every answer (HSTS: the public hostnames are HTTPS only). */
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
};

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
  const mode: ProxyMode = deps.proxyMode ?? (deps.trustProxy ? 'last-hop' : 'off');
  const limiter = new RateLimiter({ limit: deps.rateLimitPerMinute ?? 300, windowMs: 60_000, now });
  const privateLimiter = new RateLimiter({ limit: deps.privateRateLimitPerMinute ?? 3_000, windowMs: 60_000, now });
  const reviewLimiter = new RateLimiter({ limit: deps.reviewsPerHour ?? 5, windowMs: 3_600_000, now });
  const reviewsPerKey = deps.reviewsPerKeyPerDay ?? 20;

  const clients = new WeakMap<Request, ClientAddress>();
  const clientOf = (c: Context): ClientAddress => {
    const known = clients.get(c.req.raw);
    if (known !== undefined) return known;
    let socket: string | undefined;
    try {
      socket = getConnInfo(c).remote.address;
    } catch {
      socket = undefined;
    }
    const client = clientAddress((name) => c.req.header(name), socket, mode);
    clients.set(c.req.raw, client);
    return client;
  };

  /** An error answer with `Retry-After` (seconds, at least 1). */
  const busy = (c: Context, status: 429 | 503, code: string, message: string, retryAfterMs: number): Response => {
    c.header('retry-after', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    return c.json({ error: code, message }, status);
  };

  app.use('*', async (c, next) => {
    const started = now();
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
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

  // Callers on Railway's private network (other services; never a public client, whose requests
  // all carry the edge's X-Real-IP) have a window of their own, so a service's burst does not
  // count against the public one.
  app.use('*', async (c, next) => {
    if (c.req.path === '/healthz') return next();
    const client = clientOf(c);
    const r = (client.network === 'private' ? privateLimiter : limiter).take(client.key);
    if (!r.ok) return busy(c, 429, 'rate_limited', 'too many requests', r.retryAfterMs);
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
      const bad = invalid('since must be a block height or a next cursor');
      if (U64.test(q.since)) {
        if (BigInt(q.since) > I64_MAX) throw bad;
        after = [q.since, I32_MAX.toString(), I32_MAX.toString()];
      } else {
        const parts = decodeCursor(q.since, 3, /^(0|[1-9][0-9]{0,19})$/);
        // Height, transaction index and event index, within the SQL types they are compared as.
        if (parts === null || BigInt(parts[0] as string) > I64_MAX || BigInt(parts[1] as string) > I32_MAX || BigInt(parts[2] as string) > I32_MAX) throw bad;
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
    // The client's limit first: a refused request counts toward no key. Then the key's: only
    // stored requests count, and a key that has used up its day is answered with its open request
    // rather than refused, so requests from other clients cannot lock a key out of review. That
    // answer stores nothing of this request (API.md): its reason and contact are not kept.
    const ip = reviewLimiter.take(clientOf(c).key);
    if (!ip.ok) return busy(c, 429, 'rate_limited', 'too many review requests', ip.retryAfterMs);
    const id = randomUUID();
    const t = now();
    const admitted = await admitReview(deps.sql, {
      id,
      key: parsed.data.key,
      reason: parsed.data.reason,
      contact: parsed.data.contact ?? null,
      nowMs: t,
      sinceMs: t - 86_400_000,
      perKey: reviewsPerKey,
    });
    if (!admitted.stored) {
      deps.log('info', 'review request answered with the open one', { reviewId: admitted.openId });
      return c.json({ reviewId: admitted.openId, existing: true }, 200);
    }
    deps.log('info', 'review requested', { reviewId: id });
    deps.onReviewStored?.(id);
    return c.json({ reviewId: id }, 202);
  });

  app.get('/v1/review/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) throw invalid('id must be a review id (a lowercase UUID)');
    const r = await reviewStatus(deps.sql, id);
    if (r === null) throw notFound('review');
    return c.json(r);
  });

  // --- transactions, metrics, anchors -------------------------------------------------------------
  app.get('/v1/tx/:hash', async (c) => {
    const hash = hashParam(c.req.param('hash'));
    const stored = await storedTx(deps.sql, hash);
    if (stored !== null) return c.json(stored);
    if (deps.liveTx === null) throw notFound('transaction');
    // Live lookups read the node, so each client has a small share of them (README, "Clients and limits").
    let live;
    try {
      live = await deps.liveTx(hash, clientOf(c).key);
    } catch (e) {
      if (e instanceof LiveTxLimitError) return busy(c, 429, 'rate_limited', e.message, e.retryAfterMs);
      if (e instanceof LiveTxBusyError) return busy(c, 503, 'chain_busy', 'too many lookups of unrecorded transactions are waiting for the node; retry later', 5_000);
      deps.log('warn', 'live transaction lookup failed', { error: messageOf(e) });
      throw new HttpError(503, 'chain_unavailable', 'the node could not be read; try again');
    }
    if (live === null) throw notFound('finalized transaction');
    return c.json(live);
  });

  app.get('/v1/metrics/summary', async (c) => c.json(await metricsSummary(deps.sql, deps.metrics, deps.paidCalls(), now())));
  app.get('/v1/metrics/ledger', async (c) => c.json(await ledgerSnapshot(deps.sql, deps.metrics)));
  app.get('/v1/anchors', async (c) => c.json(await listAnchors(deps.sql, deps.anchoring ?? false)));

  // --- events -------------------------------------------------------------------------------------
  app.get('/v1/events', (c) => {
    const raw = c.req.header('last-event-id') ?? c.req.query('lastEventId');
    let last: bigint | null = null;
    if (raw !== undefined && raw !== '') {
      if (!/^[0-9]{1,19}$/.test(raw) || BigInt(raw) > I64_MAX) throw invalid('Last-Event-ID must be a decimal event id');
      last = BigInt(raw);
    }
    const client = clientOf(c);
    if (deps.hub.atClientLimit(client.key)) return busy(c, 429, 'too_many_streams', 'this client already has the most event streams open; close one first', 30_000);
    const res = deps.hub.connect(last, client.key);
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
    // The follower keeps its last tip and lag while the node cannot be reached, so a lag of 0 alone
    // does not show it is following: the time the node last answered it does.
    const readAt = s.follower.tipReadAtMs;
    const stale = readAt !== undefined && (readAt === null || now() - readAt > (deps.followerStaleMs ?? 90_000));
    const degraded =
      s.follower.halted !== null ||
      stale ||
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
        ...(readAt === undefined ? {} : { tipReadAt: readAt === null ? null : new Date(readAt).toISOString() }),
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
