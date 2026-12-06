/**
 * The reverse proxy to the upstream API.
 *
 * - Hop-by-hop headers (with `expect`, `proxy-connection` and every field `connection` names),
 *   `host`, and every copy of the internal paid-call header the client sent are dropped. Payment headers (`PAYMENT-SIGNATURE`, `X-PAYMENT`, `PAYMENT-RESPONSE`) are dropped on
 *   every call the gate paid for, and in full mode on every call: an `exact` PAYMENT-SIGNATURE is a
 *   sender-signed transaction awaiting the sponsor's signature, and a voucher is the buyer's
 *   commitment; neither is the upstream's business. Only an unpaid passthrough call keeps them, for
 *   the upstream's own x402.
 * - The upstream's response body is streamed through, never buffered here. A tab-paid call's body
 *   is read (bounded, hashed chunk by chunk) by the tab middleware, because its receipt goes in a
 *   header; an exact-paid body is read (bounded) by the exact middleware before it settles; a
 *   passthrough body goes to the client as it arrives.
 * - The upstream body is read through a reader taken here, so it stays locked and reachable after
 *   the fetch Response is dropped: undici cancels the body of a garbage-collected Response unless
 *   it is locked, and a consumer that awaits before reading (the exact middleware awaiting the
 *   facilitator) would otherwise find it cancelled.
 * - The upstream is asked for an uncompressed body (`accept-encoding: identity`) because the
 *   receipt hashes the exact bytes the buyer receives; any `content-encoding` the upstream still
 *   sets is removed after fetch decoded the body.
 * - In passthrough mode a tab-paid call carries the internal header with the per-deployment
 *   secret, so the upstream can skip its own x402 check for it; other calls go through untouched
 *   and the upstream keeps its own x402 path.
 * - A request body is read into memory only up to `maxRequestBytes` (413 beyond it); the tab
 *   middleware has already read a paid call's body under the same kind of bound.
 * - With AAuth on (`aauth.ts`), the client's own `x-aauth-*` headers are dropped and the gate's
 *   (the verified agent, and how it relates to the tab's buyer) are set.
 */
import type { Context } from 'hono';

/** The header that marks a tab-paid call to a passthrough upstream. */
export const INTERNAL_PAID_HEADER = 'x-opentab-paid';
/** x402 payment headers (v2 and v1) a client may send; the upstream only sees them on unpaid passthrough calls. */
export const PAYMENT_HEADERS: ReadonlySet<string> = new Set(['payment-signature', 'x-payment', 'payment-response']);

/**
 * Headers never forwarded, either way: RFC 9110's hop-by-hop fields, `host` and `content-length`
 * (the gate sets its own), `proxy-connection` (an old hop-by-hop spelling) and `expect`. The gate
 * reads a request body in full before it forwards it, so a `100-continue` is the gate's to answer,
 * and fetch refuses a request that carries it (the call would fail 502). The fields a `connection`
 * header names are dropped too ({@link connectionNamed}).
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'expect',
]);

/** The fields the `connection` header of `headers` names (RFC 9110 §7.6.1), lower-cased. */
function connectionNamed(headers: Headers): Set<string> {
  const named = new Set<string>();
  for (const token of (headers.get('connection') ?? '').split(',')) {
    const name = token.trim().toLowerCase();
    if (name !== '') named.add(name);
  }
  return named;
}

export interface ProxyOptions {
  /** Upstream base URL; the request path is appended to its path. */
  readonly upstream: URL;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  /** Passthrough mode: the secret a tab-paid call carries in {@link INTERNAL_PAID_HEADER}; null in full mode. */
  readonly passthroughSecret: string | null;
  /**
   * Keep {@link PAYMENT_HEADERS} on calls the gate did not take a tab payment for (passthrough mode:
   * the upstream runs its own x402). False in full mode, where every payment is handled here.
   */
  readonly forwardUnpaidPayment: boolean;
  /** Largest request body forwarded, in bytes. Default 1 MiB (the tab middleware's default). */
  readonly maxRequestBytes?: number;
  /** AAuth is on: no `x-aauth-*` header of the client's reaches the upstream (only the gate's own). */
  readonly stripAAuthHeaders?: boolean;
}

/** Default bound on a forwarded request body. */
export const DEFAULT_MAX_REQUEST_BYTES = 1 << 20;

function tooLarge(limit: number): Response {
  return new Response(JSON.stringify({ error: 'request_too_large', message: `request bodies are limited to ${limit} bytes` }), {
    status: 413,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Reads a stream up to `limit` bytes; null (and the stream cancelled) when it is longer. A stream
 * error rejects.
 */
export async function readBounded(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** The request body, bounded; the tab middleware already holds a paid call's body in Hono's cache. */
async function requestBody(c: Context, paid: boolean, limit: number): Promise<ArrayBuffer | Uint8Array | null> {
  if (paid) return c.req.arrayBuffer();
  const declared = c.req.header('content-length');
  if (declared !== undefined && (!/^[0-9]{1,15}$/.test(declared) || Number(declared) > limit)) return null;
  return readBounded(c.req.raw.body, limit);
}

/** The upstream URL for a request path and query. */
export function upstreamUrl(base: URL, pathAndQuery: string): URL {
  const prefix = base.pathname.replace(/\/+$/, '');
  const target = new URL(base.toString());
  const q = pathAndQuery.indexOf('?');
  target.pathname = `${prefix}${q < 0 ? pathAndQuery : pathAndQuery.slice(0, q)}`;
  target.search = q < 0 ? '' : pathAndQuery.slice(q);
  return target;
}

/**
 * Forwards the request; `paid` tells whether the tab middleware admitted it. `extra`: headers the
 * gate sets on the forwarded call (AAuth's).
 */
export async function forward(c: Context, opts: ProxyOptions, paid: boolean, extra: Readonly<Record<string, string>> = {}): Promise<Response> {
  const url = new URL(c.req.url);
  const method = c.req.method;
  const limit = opts.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  let body: ArrayBuffer | Uint8Array | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const read = await requestBody(c, paid, limit);
    if (read === null) return tooLarge(limit);
    body = read;
  }
  return forwardRequest({ method, pathAndQuery: url.pathname + url.search, headers: c.req.raw.headers, ...(body === undefined ? {} : { body }) }, opts, paid, extra);
}

/** A request for the upstream, already read: the path and query are the upstream's. */
export interface UpstreamRequest {
  readonly method: string;
  readonly pathAndQuery: string;
  readonly headers: Headers;
  readonly body?: ArrayBuffer | Uint8Array;
}

/**
 * Forwards a request built here (an MCP tool call's route) or read from the client ({@link forward}),
 * under the same header rules.
 */
export async function forwardRequest(req: UpstreamRequest, opts: ProxyOptions, paid: boolean, extra: Readonly<Record<string, string>> = {}): Promise<Response> {
  const headers = new Headers();
  const stripPayment = paid || !opts.forwardUnpaidPayment;
  const named = connectionNamed(req.headers);
  for (const [name, value] of req.headers) {
    const n = name.toLowerCase();
    if (HOP_BY_HOP.has(n) || named.has(n) || n === INTERNAL_PAID_HEADER) continue;
    if (stripPayment && PAYMENT_HEADERS.has(n)) continue;
    if (opts.stripAAuthHeaders === true && n.startsWith('x-aauth-')) continue;
    headers.append(name, value);
  }
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  headers.set('accept-encoding', 'identity');
  if (paid && opts.passthroughSecret !== null) headers.set(INTERNAL_PAID_HEADER, opts.passthroughSecret);
  const { method, body } = req;
  let res: Response;
  try {
    res = await opts.fetch(upstreamUrl(opts.upstream, req.pathAndQuery), {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  } catch {
    return new Response(JSON.stringify({ error: 'upstream_unavailable', message: 'the upstream API did not answer' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }
  const out = new Headers();
  const namedBack = connectionNamed(res.headers);
  for (const [name, value] of res.headers) {
    const n = name.toLowerCase();
    if (HOP_BY_HOP.has(n) || namedBack.has(n) || n === 'content-encoding') continue;
    out.append(name, value);
  }
  if (res.status === 204 || res.status === 304) {
    await res.body?.cancel().catch(() => undefined);
    return new Response(null, { status: res.status, statusText: res.statusText, headers: out });
  }
  // Streamed: whoever consumes it (the tab or exact middleware's bounded reader, or the client) pulls it.
  return new Response(ownedBody(res.body), { status: res.status, statusText: res.statusText, headers: out });
}

/**
 * The upstream body as a stream that holds the upstream's reader: the upstream stream is locked
 * from here on, so undici's cleanup of the dropped fetch Response cannot cancel it, and it lives as
 * long as the returned stream. Pulled one chunk at a time; a cancel reaches the upstream.
 */
function ownedBody(body: ReadableStream<Uint8Array> | null): ReadableStream<Uint8Array> | null {
  if (body === null) return null;
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
