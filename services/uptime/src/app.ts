/**
 * The monitor's HTTP API (public, read-only, no secrets):
 *
 * - `GET /healthz`: `ok`, or `degraded` when no round has finished for three intervals or the
 *   rounds cannot be stored;
 * - `GET /v1/uptime?from=<ISO>&to=<ISO>`: the report of a window (default: the last 24 hours; at
 *   most 31 days, between the years 2000 and 9999), JSON (`opentab-uptime-report/v1`);
 * - `GET /v1/uptime.md?from=&to=`: the same report as Markdown;
 * - `GET /v1/samples`: the stored days; `GET /v1/samples/<YYYY-MM-DD>.jsonl`: a day's raw rounds;
 * - `GET /`: what is served, and the newest round.
 *
 * A report reads the stored days through their digests (rounds.ts), so after the first read of a
 * day a report costs about the same whatever window it asks for: a 31-day report reads only the
 * file being written. A report is also kept per query for {@link REPORT_CACHE_MS} (60 s): the same
 * request again, or one made while it is being computed, gets that report. At most
 * {@link MAX_CONCURRENT_REPORTS} are computed at once; the next {@link MAX_QUEUED_REPORTS} wait their
 * turn, and only past those is a request answered 429. Two clients looping reports therefore
 * delay a visitor by at most two short computations, and never refuse one.
 */
import { readFile } from 'node:fs/promises';
import type { Logger } from '@opentab/agent-kit';
import { Hono } from 'hono';
import type { StoreFailure } from './monitor.js';
import { type ReportOptions, reportEnd, reportMarkdown, reportOfRounds, type UptimeReport } from './report.js';
import { RoundsReader } from './rounds.js';
import type { Sample, SampleStore } from './samples.js';

export const DEFAULT_WINDOW_MS = 86_400_000;
export const MAX_WINDOW_MS = 31 * 86_400_000;
/**
 * Reports computed at once. The probe loop shares the process, so a flood of reports must not slow
 * the rounds into false timeouts (a report yields between day files).
 */
export const MAX_CONCURRENT_REPORTS = 2;
/** Reports that wait for a turn; a request past them is answered 429. */
export const MAX_QUEUED_REPORTS = 16;
/** How long a computed report is served again for the same query. */
export const REPORT_CACHE_MS = 60_000;
/** Queries whose reports are kept (the oldest is dropped first). */
const REPORT_CACHE_ENTRIES = 64;
/** The instants a window may name: the years 2000 to 9999 (a day file is named by its UTC date). */
export const EARLIEST_MS = Date.UTC(2000, 0, 1);
export const LATEST_MS = Date.UTC(10_000, 0, 1) - 1;

export interface UptimeAppOptions {
  readonly store: SampleStore;
  readonly intervalMs: number;
  readonly roles: readonly string[];
  readonly domain: string;
  readonly latest: () => Sample | null;
  /** Null while rounds are stored (the monitor's `storeFailure`). */
  readonly storeFailure?: () => StoreFailure | null;
  /** When the process started: before the first round, `/healthz` waits three intervals from it. */
  readonly startedAt: number;
  readonly now?: () => number;
  readonly log?: Logger;
  /** Default {@link MAX_CONCURRENT_REPORTS}. */
  readonly maxConcurrentReports?: number;
  /** Default {@link MAX_QUEUED_REPORTS}. */
  readonly maxQueuedReports?: number;
}

type Window = { readonly from: number; readonly to: number } | { readonly error: string };

/** The window a request asks for. */
export function parseWindow(fromParam: string | undefined, toParam: string | undefined, now: number): Window {
  const parse = (v: string | undefined): number | null | undefined => (v === undefined || v === '' ? undefined : Number.isNaN(Date.parse(v)) ? null : Date.parse(v));
  const to = parse(toParam);
  const from = parse(fromParam);
  if (to === null || from === null) return { error: 'from and to must be ISO 8601 instants, e.g. 2026-12-09T00:00:00Z' };
  const end = to ?? now;
  const start = from ?? end - DEFAULT_WINDOW_MS;
  if (start < EARLIEST_MS || end > LATEST_MS) return { error: 'from and to must lie between the years 2000 and 9999' };
  if (start >= end) return { error: 'from must be before to' };
  if (end - start > MAX_WINDOW_MS) return { error: 'a window is at most 31 days' };
  return { from: start, to: end };
}

export function createUptimeApp(o: UptimeAppOptions): Hono {
  const now = o.now ?? Date.now;
  const app = new Hono();
  app.use(async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    // Served over HTTPS only (Railway's domain): browsers keep to it (SEC-38).
    c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    c.header('Access-Control-Allow-Origin', '*');
    if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-cache');
  });

  app.get('/healthz', (c) => {
    const t = now();
    const latest = o.latest();
    const ageMs = latest === null ? null : t - Date.parse(latest.at);
    const stale = (ageMs ?? t - o.startedAt) > 3 * o.intervalMs;
    const failure = o.storeFailure?.() ?? null;
    return c.json({
      status: stale || failure !== null ? 'degraded' : 'ok',
      name: 'uptime',
      intervalMs: o.intervalMs,
      lastRoundAt: latest?.at ?? null,
      lastRoundAgeMs: ageMs,
      ...(failure === null ? {} : { alarms: ['rounds_not_stored'], storeFailingSince: failure.since }),
    });
  });

  const reader = new RoundsReader(o.store);
  let computing = 0;
  // Requests waiting for a turn, first come first served.
  const waiting: (() => void)[] = [];
  type Computed = UptimeReport | { readonly status: 429; readonly error: string; readonly message: string };
  const cache = new Map<string, { readonly at: number; readonly report: Promise<Computed> }>();
  const compute = async (w: { readonly from: number; readonly to: number }, t: number): Promise<Computed> => {
    if (computing >= (o.maxConcurrentReports ?? MAX_CONCURRENT_REPORTS)) {
      if (waiting.length >= (o.maxQueuedReports ?? MAX_QUEUED_REPORTS)) return { status: 429, error: 'too_many_requests', message: 'reports are being computed; retry in a few seconds' };
      // The turn is handed over by the report that finishes, so `computing` stays counted.
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      computing++;
    }
    try {
      const { rounds, malformed, sample } = await reader.read(w.from - 2 * o.intervalMs, w.to);
      const opts: ReportOptions = { from: w.from, to: w.to, now: t, intervalMs: o.intervalMs, roles: o.roles, domain: o.domain, malformedLines: malformed };
      // The newest round that started before the window's end, as stored.
      const end = reportEnd(opts);
      let last = rounds.length - 1;
      while (last >= 0 && rounds.atMs(last) >= end) last--;
      return reportOfRounds(rounds, last < 0 ? null : await sample(last), opts);
    } finally {
      const next = waiting.shift();
      if (next === undefined) computing--;
      else next();
    }
  };
  const report = async (fromParam: string | undefined, toParam: string | undefined) => {
    const t = now();
    const w = parseWindow(fromParam, toParam, t);
    if ('error' in w) return { status: 400 as const, error: 'bad_request', message: w.error };
    // The query as given: a window without `to` ends at the request, so its report is at most 60 s old.
    const key = JSON.stringify([fromParam ?? '', toParam ?? '']);
    for (const [k, v] of cache) if (t - v.at >= REPORT_CACHE_MS) cache.delete(k);
    const hit = cache.get(key);
    if (hit !== undefined) return hit.report;
    const pending = compute(w, t);
    cache.set(key, { at: t, report: pending });
    while (cache.size > REPORT_CACHE_ENTRIES) cache.delete(cache.keys().next().value as string);
    // A refusal (429) or a failed read is not kept.
    pending.then(
      (r) => {
        if ('error' in r) cache.delete(key);
      },
      () => cache.delete(key),
    );
    return pending;
  };
  app.get('/v1/uptime', async (c) => {
    const r = await report(c.req.query('from'), c.req.query('to'));
    if ('error' in r) return c.json({ error: r.error, message: r.message }, r.status, r.status === 429 ? { 'Retry-After': '5' } : {});
    return c.json(r);
  });
  app.get('/v1/uptime.md', async (c) => {
    const r = await report(c.req.query('from'), c.req.query('to'));
    if ('error' in r) return c.json({ error: r.error, message: r.message }, r.status, r.status === 429 ? { 'Retry-After': '5' } : {});
    return c.body(reportMarkdown(r), 200, { 'content-type': 'text/markdown; charset=utf-8' });
  });

  app.get('/v1/samples', async (c) => c.json({ days: (await o.store.days()).map((d) => ({ ...d, url: `/v1/samples/${d.day}.jsonl` })) }));
  app.get('/v1/samples/:file', async (c) => {
    const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(c.req.param('file'));
    const file = m === null ? null : o.store.file(m[1]!);
    if (file === null) return c.json({ error: 'not_found', message: 'no such day (use YYYY-MM-DD.jsonl)' }, 404);
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text === null) return c.json({ error: 'not_found', message: 'no rounds stored for that day' }, 404);
    return c.body(text, 200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
  });

  app.get('/', (c) =>
    c.json({
      name: 'uptime',
      description: `OpenTab's uptime monitor: probes the public endpoints of <role>.${o.domain} every interval and reports their measured availability`,
      intervalMs: o.intervalMs,
      roles: o.roles,
      routes: ['/healthz', '/v1/uptime?from=<ISO>&to=<ISO>', '/v1/uptime.md?from=<ISO>&to=<ISO>', '/v1/samples', '/v1/samples/<YYYY-MM-DD>.jsonl'],
      latest: o.latest(),
    }),
  );
  app.notFound((c) => c.json({ error: 'not_found', message: 'no such route' }, 404));
  app.onError((err, c) => {
    o.log?.('error', 'unhandled error', { path: c.req.path, error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: 'internal_error', message: 'internal error' }, 500);
  });
  return app;
}
