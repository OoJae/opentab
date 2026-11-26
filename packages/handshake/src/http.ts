/**
 * Framework-agnostic HTTP handling of `POST /.well-known/ccd-tab/handshake`.
 *
 * Cheap checks run before the body is read: method, per-source rate limit, media type and the
 * declared length. The body is then read up to `maxBodyBytes` and handed to the responder.
 */
import { HandshakeError, isResponderCode, RESPONDER_ERRORS } from './errors.js';
import { RateLimiter, type RateLimitOptions } from './rateLimit.js';
import type { HandshakeResponder } from './responder.js';
import { DEFAULT_MAX_BODY_BYTES, type ErrorBody } from './wire.js';

export interface HandshakeHttpRequest {
  readonly method: string;
  readonly contentType: string | null;
  /** The declared `Content-Length`, when present. */
  readonly contentLength: number | null;
  /** Read only after the cheap checks pass, and never past `maxBodyBytes + 1` bytes. */
  readonly body: ReadableStream<Uint8Array> | Uint8Array | null;
  /** Client identity for the per-source limit, e.g. the socket's remote address. */
  readonly source: string;
}

export interface HandshakeHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** One handled request, for logs and metrics. */
export interface HandshakeObservation {
  readonly status: number;
  /** `null` when accepted. */
  readonly code: string | null;
  readonly source: string;
  readonly durationMs: number;
}

export interface HandshakeHandlerOptions {
  /** Default 8 KiB. */
  readonly maxBodyBytes?: number;
  /** P1: requests per source, counted before the body is read. */
  readonly perSourceLimit?: RateLimitOptions;
  /** Called once per request. Exceptions it throws are ignored. */
  readonly observe?: (observation: HandshakeObservation) => void;
  readonly now?: () => number;
}

export interface HandshakeHttpHandler {
  /** Handles a request given as plain values (for node:http, Express, ...). Never throws. */
  handle(request: HandshakeHttpRequest): Promise<HandshakeHttpResponse>;
  /** Handles a Fetch API request (Hono, Bun, Deno, undici). Never throws. */
  fetch(request: Request, source: string): Promise<Response>;
}

const JSON_HEADERS = Object.freeze({ 'content-type': 'application/json', 'cache-control': 'no-store' });

interface Answer {
  readonly response: HandshakeHttpResponse;
  readonly code: string | null;
}

/**
 * The answer to a refused hello: the code's status, `{ error, message, explain? }` and, for
 * `rate_limited`, `Retry-After`. Initiator-only codes and internal errors are masked as
 * `internal_error`. The A2A binding answers with this same body.
 */
export function handshakeErrorResponse(error: HandshakeError, extraHeaders: Readonly<Record<string, string>> = {}): HandshakeHttpResponse {
  const code = isResponderCode(error.code) ? error.code : 'internal_error';
  const body: ErrorBody = {
    error: code,
    message: code === 'internal_error' ? 'internal error' : error.message,
    ...(error.explain === undefined ? {} : { explain: error.explain }),
  };
  const headers: Record<string, string> = { ...JSON_HEADERS, ...extraHeaders };
  if (error.retryAfterSec !== undefined) headers['retry-after'] = String(error.retryAfterSec);
  return { status: RESPONDER_ERRORS[code], headers, body: JSON.stringify(body) };
}

function errorAnswer(error: HandshakeError, extraHeaders: Record<string, string> = {}): Answer {
  const response = handshakeErrorResponse(error, extraHeaders);
  return { response, code: isResponderCode(error.code) ? error.code : 'internal_error' };
}

function isJsonMediaType(contentType: string | null): boolean {
  if (contentType === null) return false;
  const [type, ...params] = contentType.split(';').map((s) => s.trim().toLowerCase());
  if (type !== 'application/json') return false;
  return params.every((p) => p === '' || p === 'charset=utf-8' || p === 'charset="utf-8"');
}

/** Reads at most `max` bytes; returns `null` when the body is longer. */
async function readCapped(body: ReadableStream<Uint8Array> | Uint8Array | null, max: number): Promise<Uint8Array | null> {
  if (body === null) return new Uint8Array();
  if (body instanceof Uint8Array) return body.length > max ? null : body;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/** Wraps a {@link HandshakeResponder} as an HTTP handler. */
export function createHandshakeHandler(responder: HandshakeResponder, options: HandshakeHandlerOptions = {}): HandshakeHttpHandler {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new RangeError('maxBodyBytes must be a positive integer');
  const now = options.now ?? Date.now;
  const perSource = options.perSourceLimit === undefined ? undefined : new RateLimiter(options.perSourceLimit, now);

  async function answer(request: HandshakeHttpRequest): Promise<Answer> {
    if (request.method.toUpperCase() !== 'POST') {
      return errorAnswer(new HandshakeError('method_not_allowed', 'use POST'), { allow: 'POST' });
    }
    if (perSource !== undefined) {
      const rate = perSource.take(request.source);
      if (!rate.ok) {
        return errorAnswer(
          new HandshakeError('rate_limited', 'too many requests from this source', { retryAfterSec: rate.retryAfterSec }),
        );
      }
    }
    if (!isJsonMediaType(request.contentType)) {
      return errorAnswer(new HandshakeError('unsupported_media_type', 'send application/json'));
    }
    const tooLarge = new HandshakeError('body_too_large', `the body exceeds ${maxBodyBytes} bytes`);
    if (request.contentLength !== null && request.contentLength > maxBodyBytes) return errorAnswer(tooLarge);
    const body = await readCapped(request.body, maxBodyBytes);
    if (body === null) return errorAnswer(tooLarge);

    const outcome = await responder.handleBody(body);
    if (outcome.ok) return { response: { status: 200, headers: { ...JSON_HEADERS }, body: outcome.accepted.body }, code: null };
    return errorAnswer(outcome.error);
  }

  async function handle(request: HandshakeHttpRequest): Promise<HandshakeHttpResponse> {
    const started = now();
    let result: Answer;
    try {
      result = await answer(request);
    } catch (e) {
      result = errorAnswer(new HandshakeError('internal_error', 'internal error', { cause: e }));
    }
    try {
      options.observe?.({ status: result.response.status, code: result.code, source: request.source, durationMs: now() - started });
    } catch {
      // Observers must not affect the answer.
    }
    return result.response;
  }

  return {
    handle,
    async fetch(request: Request, source: string): Promise<Response> {
      const length = request.headers.get('content-length');
      const parsedLength = length !== null && /^[0-9]{1,15}$/.test(length) ? Number(length) : null;
      const res = await handle({
        method: request.method,
        contentType: request.headers.get('content-type'),
        contentLength: parsedLength,
        body: request.body,
        source,
      });
      return new Response(res.body, { status: res.status, headers: res.headers });
    },
  };
}
