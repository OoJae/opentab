/**
 * Scout's live runs (agents/scout src/liveRun.ts), as the verify page uses them: `GET
 * /v1/live-run/latest` (whether runs are on, and the tab the next run pays on), `POST /v1/live-run`
 * (start one) and `GET /v1/live-run/:id/events` (its server-sent events, read over fetch streaming
 * with @opentab/indexer-client's parser). Every answer is parsed strictly; a refusal comes back as a
 * {@link LiveRunError} with Scout's code and the seconds it asks to wait.
 */
import { SseParser } from '@opentab/indexer-client';
import { z } from 'zod';
import { type FetchFn, joinUrl } from '../lib/http.js';

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const hex = (bytes: number | null) => z.string().regex(bytes === null ? /^(?:[0-9a-f]{2}){1,4096}$/ : new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const runId = z.string().regex(/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/);

export const liveStartSchema = z.object({
  runId,
  seller: z.string().max(32),
  sellerToken: decimal,
  tabId: decimal,
  calls: z.number().int().min(1).max(1000),
  maxPricePerCallMicroCcd: decimal,
  request: z.string().max(512),
  startedAt: z.iso.datetime(),
});
export type LiveStart = z.infer<typeof liveStartSchema>;

export const liveCallSchema = z.discriminatedUnion('ok', [
  z.object({
    n: z.number().int().min(1),
    ok: z.literal(true),
    status: z.number().int(),
    tabId: decimal,
    lane: z.number().int().min(0).max(65_535),
    seq: decimal,
    maxPriceMicroCcd: decimal,
    chargedMicroCcd: decimal,
    chargedCumulativeMicroCcd: decimal,
    voucherHash: hex(32),
    receipt: hex(null),
    receiptHash: hex(32),
    sellerSig: hex(64),
    ms: z.number(),
  }),
  z.object({
    n: z.number().int().min(1),
    ok: z.literal(false),
    status: z.number().int().nullable(),
    error: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    chargedMicroCcd: z.literal('0'),
    ms: z.number(),
  }),
]);
export type LiveCall = z.infer<typeof liveCallSchema>;

export const liveSummarySchema = z.object({
  runId,
  outcome: z.enum(['done', 'stopped']),
  tabId: decimal,
  calls: z.number().int().min(0),
  receipted: z.number().int().min(0),
  failed: z.number().int().min(0),
  chargedMicroCcd: decimal,
  durationMs: z.number().min(0),
  finishedAt: z.iso.datetime(),
});
export type LiveSummary = z.infer<typeof liveSummarySchema>;

export type LiveEvent = { readonly type: 'start'; readonly data: LiveStart } | { readonly type: 'call'; readonly data: LiveCall } | { readonly type: 'summary'; readonly data: LiveSummary };

export const liveLatestSchema = z.object({
  enabled: z.literal(true),
  tab: z.object({ seller: z.string().max(32), sellerToken: decimal, tabId: decimal }).nullable(),
  calls: z.number().int().min(1),
  dailyCap: z.number().int().min(1),
  startedToday: z.number().int().min(0),
  minIntervalSeconds: z.number().int().min(1),
  run: z
    .object({ id: runId, events: z.string().max(256), state: z.enum(['running', 'done']), start: liveStartSchema, summary: liveSummarySchema.nullable() })
    .nullable(),
});
export type LiveLatest = z.infer<typeof liveLatestSchema>;

const startedSchema = liveStartSchema.extend({ id: runId, events: z.string().max(256) });
export type LiveStarted = z.infer<typeof startedSchema>;

const errorBody = z.looseObject({
  error: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  message: z.string().max(1000).optional(),
  retryAfterSeconds: z.number().int().min(0).max(7 * 86_400).nullable().optional(),
});

/** A refused or failed live-run request. `status` 0: no HTTP answer. */
export class LiveRunError extends Error {
  override readonly name = 'LiveRunError';
  readonly status: number;
  /** Scout's code (`too_soon`, `daily_cap`, `busy`, `settling`, `low_headroom`, `no_tab`, `live_run_off`, …), or `network_error`, `timeout`, `bad_response`, `http_<status>`. */
  readonly code: string;
  /** Seconds Scout asks to wait before trying again, or null. */
  readonly retryAfterSeconds: number | null;

  constructor(status: number, code: string, message: string, retryAfterSeconds: number | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface LiveRunClient {
  latest(): Promise<LiveLatest>;
  start(): Promise<LiveStarted>;
  /**
   * Reads the run's events in order, calling `onEvent` for each, until the summary (resolves) or
   * the stream ends without one (throws). `signal` stops it.
   */
  events(id: string, onEvent: (event: LiveEvent) => void, signal?: AbortSignal): Promise<void>;
}

const TIMEOUT_MS = 20_000;
/** The longest a run's stream may stay open (a run makes at most 50 calls). */
const STREAM_TIMEOUT_MS = 300_000;
const MAX_JSON_CHARS = 65_536;

async function call(fetchFn: FetchFn, url: string, init: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
  } catch (e) {
    if (e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new LiveRunError(0, 'timeout', 'Scout did not answer in time.');
    throw new LiveRunError(0, 'network_error', 'Scout could not be reached.');
  }
  const text = await res.text().catch(() => '');
  if (text.length > MAX_JSON_CHARS) throw new LiveRunError(res.status, 'bad_response', 'Scout’s answer is too large.');
  let json: unknown;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const e = errorBody.safeParse(json);
    const header = res.headers.get('retry-after');
    const fromHeader = header !== null && /^[0-9]{1,6}$/.test(header) ? Number(header) : null;
    if (!e.success) throw new LiveRunError(res.status, `http_${res.status}`, `Scout answered with HTTP ${res.status}.`, fromHeader);
    throw new LiveRunError(res.status, e.data.error, (e.data.message ?? e.data.error).slice(0, 300), e.data.retryAfterSeconds ?? fromHeader);
  }
  return json;
}

function parsed<T>(schema: z.ZodType<T>, json: unknown): T {
  const r = schema.safeParse(json);
  if (!r.success) throw new LiveRunError(200, 'bad_response', 'Scout sent an answer in an unexpected format.');
  return r.data;
}

/** One raw server-sent event as a typed live-run event; null for an event type the page does not know. */
export function liveEventOf(event: string, data: string): LiveEvent | null {
  const json: unknown = JSON.parse(data);
  switch (event) {
    case 'start':
      return { type: 'start', data: liveStartSchema.parse(json) };
    case 'call':
      return { type: 'call', data: liveCallSchema.parse(json) };
    case 'summary':
      return { type: 'summary', data: liveSummarySchema.parse(json) };
    default:
      return null;
  }
}

/** The live-run client over HTTP, for Scout at `baseUrl`. */
export function httpLiveRunClient(baseUrl: string, fetchFn: FetchFn = (i, init) => fetch(i, init)): LiveRunClient {
  const url = (path: string): string => joinUrl(baseUrl, path);
  return {
    latest: async () => parsed(liveLatestSchema, await call(fetchFn, url('/v1/live-run/latest'), { headers: { Accept: 'application/json' } })),
    // No body and no content type: a simple request, so the browser sends no preflight.
    start: async () => parsed(startedSchema, await call(fetchFn, url('/v1/live-run'), { method: 'POST', headers: { Accept: 'application/json' } })),
    events: async (id, onEvent, signal) => {
      if (!runId.safeParse(id).success) throw new LiveRunError(0, 'bad_response', 'Scout named an invalid run.');
      // Stopped by the caller, or after STREAM_TIMEOUT_MS.
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), STREAM_TIMEOUT_MS);
      const onAbort = (): void => stop.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted === true) stop.abort();
      let res: Response;
      try {
        res = await fetchFn(url(`/v1/live-run/${id}/events`), { headers: { Accept: 'text/event-stream' }, signal: stop.signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
      } catch {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        throw new LiveRunError(0, 'network_error', 'The run’s events could not be read.');
      }
      if (!res.ok || res.body === null) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        throw new LiveRunError(res.status, `http_${res.status}`, `Scout answered the run’s events with HTTP ${res.status}.`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const raw of parser.push(decoder.decode(value, { stream: true }))) {
            let event: LiveEvent | null;
            try {
              event = liveEventOf(raw.event, raw.data);
            } catch {
              throw new LiveRunError(200, 'bad_response', 'Scout sent an event in an unexpected format.');
            }
            if (event === null) continue;
            onEvent(event);
            if (event.type === 'summary') return;
          }
        }
      } catch (e) {
        if (e instanceof LiveRunError) throw e;
        throw new LiveRunError(0, 'network_error', 'The run’s event stream broke off.');
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => undefined);
      }
      throw new LiveRunError(200, 'stream_ended', 'The run’s event stream ended before its summary.');
    },
  };
}
