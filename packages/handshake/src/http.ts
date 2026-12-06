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
  /** P1: requests per source ({@link sourceKey}: an IPv6 client counts as its /64), counted before the body is read. */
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

/** Longest source kept as a per-source key when it is not an IP address. */
const MAX_SOURCE_LENGTH = 64;

/** The four octets of a dotted-quad IPv4 address, or `null`. */
function ipv4Octets(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(p) || Number(p) > 255) return null;
    out.push(Number(p));
  }
  return out;
}

/** The eight 16-bit groups of an IPv6 address in text form (RFC 4291 §2.2), or `null`. */
function ipv6Groups(s: string): number[] | null {
  if (s.length > 45 || !/^[0-9a-fA-F:.]+$/.test(s)) return null;
  const parse = (part: string, lastMayBeV4: boolean): number[] | null => {
    if (part === '') return [];
    const pieces = part.split(':');
    const out: number[] = [];
    for (const [i, p] of pieces.entries()) {
      if (lastMayBeV4 && i === pieces.length - 1 && p.includes('.')) {
        const o = ipv4Octets(p);
        if (o === null) return null;
        out.push((o[0]! << 8) | o[1]!, (o[2]! << 8) | o[3]!);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(p)) {
        out.push(Number.parseInt(p, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const halves = s.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parse(s, true);
    return groups !== null && groups.length === 8 ? groups : null;
  }
  const head = parse(halves[0]!, false);
  const tail = parse(halves[1]!, true);
  if (head === null || tail === null || head.length + tail.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/**
 * The per-source limit's key for a client source: an IPv6 address (bracketed or with a zone, too)
 * is keyed on its /64 (`2001:db8:1:2::/64`), since one host or one customer line usually holds a
 * whole /64 and could otherwise take a fresh bucket per address; an IPv4-mapped IPv6 address is its
 * IPv4 address. Anything else (an IPv4 address, a key already derived by the caller) is kept as it
 * is, cut to 64 characters.
 */
export function sourceKey(source: string): string {
  let a = source.trim();
  if (a.startsWith('[')) {
    const end = a.indexOf(']');
    if (end > 0) a = a.slice(1, end);
  }
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const g = a.includes(':') ? ipv6Groups(a) : null;
  if (g === null) return source.slice(0, MAX_SOURCE_LENGTH);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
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
      const rate = perSource.take(sourceKey(request.source));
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
