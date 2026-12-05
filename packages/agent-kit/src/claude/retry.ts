/**
 * Which API failures are worth retrying, and how long to wait. Mirrors the SDK's own policy
 * (408/409/429/5xx and connection errors, honouring `x-should-retry` and `retry-after`), which is
 * switched off per request so the wrapper owns retries and fakes can exercise them. An error the
 * API sends inside a stream (an SSE `error` event, which the SDK throws as an `APIError` with no
 * status) is retried by its `type`, like the status that type answers with.
 */
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';

export type ApiFailureKind = 'timeout' | 'aborted' | 'connection' | 'status' | 'unknown';

/** A classified failure of one attempt. Safe to log: it never holds request content or keys. */
export interface ApiFailure {
  readonly kind: ApiFailureKind;
  readonly retryable: boolean;
  readonly message: string;
  readonly status?: number;
  readonly type?: string;
  readonly requestId?: string;
  /** Server-requested delay before a retry, when the response carried one. */
  readonly retryAfterMs?: number;
}

/** Longest server-requested delay the wrapper honours; longer ones fall back to backoff. */
export const MAX_RETRY_AFTER_MS = 60_000;
const BASE_DELAY_MS = 500;
const MAX_BACKOFF_MS = 8_000;

function short(s: string): string {
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/** Parses `retry-after-ms`, then `retry-after` (seconds or an HTTP date), in milliseconds. */
export function retryAfterMs(headers: Headers | undefined, now: number = Date.now()): number | undefined {
  if (headers === undefined) return undefined;
  const ms = headers.get('retry-after-ms');
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.round(Number(ms));
  const ra = headers.get('retry-after');
  if (ra === null) return undefined;
  if (/^\d+(\.\d+)?$/.test(ra.trim())) return Math.round(Number(ra) * 1000);
  const at = Date.parse(ra);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Error types that, sent mid-stream, are retried: they answer 429, 500, 504 and 529 otherwise. */
const RETRYABLE_STREAM_ERROR_TYPES: ReadonlySet<string> = new Set(['rate_limit_error', 'api_error', 'timeout_error', 'overloaded_error']);

function statusRetryable(err: APIError): boolean {
  const should = err.headers?.get('x-should-retry');
  if (should === 'true') return true;
  if (should === 'false') return false;
  const status = err.status ?? 0;
  if (status === 429) return err.errorCode !== 'enforced_spend_limit_reached';
  return status === 408 || status === 409 || status >= 500;
}

/**
 * Classifies an error thrown by one attempt. `callerAborted` wins (never retried); `deadlineHit`
 * (the per-attempt timeout fired) is a retryable timeout. An error sent mid-stream is a `status`
 * failure without a `status`.
 */
export function classifyError(err: unknown, state: { readonly callerAborted: boolean; readonly deadlineHit: boolean }): ApiFailure {
  if (state.callerAborted) return { kind: 'aborted', retryable: false, message: 'aborted by the caller' };
  if (state.deadlineHit || err instanceof APIConnectionTimeoutError) {
    return { kind: 'timeout', retryable: true, message: 'request timed out' };
  }
  if (err instanceof APIUserAbortError) return { kind: 'aborted', retryable: false, message: 'request aborted' };
  if (err instanceof APIConnectionError) return { kind: 'connection', retryable: true, message: short(err.message || 'connection error') };
  if (err instanceof APIError && typeof err.status === 'number') {
    const after = retryAfterMs(err.headers);
    return {
      kind: 'status',
      retryable: statusRetryable(err),
      message: short(err.apiMessage ?? err.message),
      status: err.status,
      ...(err.type === null ? {} : { type: err.type }),
      ...(typeof err.requestID === 'string' ? { requestId: err.requestID } : {}),
      ...(after === undefined ? {} : { retryAfterMs: after }),
    };
  }
  if (err instanceof APIError && err.status === undefined && err.type !== null) {
    // Sent inside a stream after its 200 answer: the headers are the stream's, so only `type` counts.
    return {
      kind: 'status',
      retryable: RETRYABLE_STREAM_ERROR_TYPES.has(err.type) && err.errorCode !== 'enforced_spend_limit_reached',
      message: short(err.apiMessage ?? err.message),
      type: err.type,
      ...(typeof err.requestID === 'string' ? { requestId: err.requestID } : {}),
    };
  }
  return { kind: 'unknown', retryable: false, message: short(err instanceof Error ? err.message : String(err)) };
}

/**
 * Delay before retry number `attempt` (0-based): the server's `retry-after` when it is at most
 * {@link MAX_RETRY_AFTER_MS}, else exponential backoff from 0.5 s capped at 8 s, with up to 25 %
 * jitter (`random` in [0, 1)).
 */
export function retryDelayMs(attempt: number, failure: ApiFailure, random: () => number): number {
  if (failure.retryAfterMs !== undefined && failure.retryAfterMs >= 0 && failure.retryAfterMs <= MAX_RETRY_AFTER_MS) {
    return failure.retryAfterMs;
  }
  const backoff = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_BACKOFF_MS);
  return Math.round(backoff * (1 - 0.25 * random()));
}
