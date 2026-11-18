/**
 * The reverse proxy to the upstream API.
 *
 * - Hop-by-hop headers, `host`, and every copy of the internal paid-call header the client sent are
 *   dropped; on a tab-paid call the voucher header is dropped too (the upstream never sees it).
 * - The upstream is asked for an uncompressed body (`accept-encoding: identity`) because the
 *   receipt hashes the exact bytes the buyer receives; any `content-encoding` the upstream still
 *   sets is removed after fetch decoded the body.
 * - In passthrough mode a tab-paid call carries the internal header with the per-deployment
 *   secret, so the upstream can skip its own x402 check for it; other calls go through untouched
 *   and the upstream keeps its own x402 path.
 * - A request body is read into memory only up to `maxRequestBytes` (413 beyond it); the tab
 *   middleware has already read a paid call's body under the same kind of bound.
 */
import type { Context } from 'hono';

/** The header that marks a tab-paid call to a passthrough upstream. */
export const INTERNAL_PAID_HEADER = 'x-opentab-paid';
/** The voucher header of a tab call. */
const PAYMENT_SIGNATURE = 'payment-signature';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

export interface ProxyOptions {
  /** Upstream base URL; the request path is appended to its path. */
  readonly upstream: URL;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  /** Passthrough mode: the secret a tab-paid call carries in {@link INTERNAL_PAID_HEADER}; null in full mode. */
  readonly passthroughSecret: string | null;
  /** Largest request body forwarded, in bytes. Default 1 MiB (the tab middleware's default). */
  readonly maxRequestBytes?: number;
}

/** Default bound on a forwarded request body. */
export const DEFAULT_MAX_REQUEST_BYTES = 1 << 20;

function tooLarge(limit: number): Response {
  return new Response(JSON.stringify({ error: 'request_too_large', message: `request bodies are limited to ${limit} bytes` }), {
    status: 413,
    headers: { 'content-type': 'application/json' },
  });
}

/** Reads a stream up to `limit` bytes; null (and the stream cancelled) when it is longer. */
async function readBounded(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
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

/** Forwards the request; `paid` tells whether the tab middleware admitted it. */
export async function forward(c: Context, opts: ProxyOptions, paid: boolean): Promise<Response> {
  const url = new URL(c.req.url);
  const headers = new Headers();
  for (const [name, value] of c.req.raw.headers) {
    const n = name.toLowerCase();
    if (HOP_BY_HOP.has(n) || n === INTERNAL_PAID_HEADER) continue;
    if (paid && n === PAYMENT_SIGNATURE) continue;
    headers.append(name, value);
  }
  headers.set('accept-encoding', 'identity');
  if (paid && opts.passthroughSecret !== null) headers.set(INTERNAL_PAID_HEADER, opts.passthroughSecret);
  const method = c.req.method;
  const limit = opts.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  let body: ArrayBuffer | Uint8Array | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const read = await requestBody(c, paid, limit);
    if (read === null) return tooLarge(limit);
    body = read;
  }
  let res: Response;
  try {
    res = await opts.fetch(upstreamUrl(opts.upstream, url.pathname + url.search), {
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
  for (const [name, value] of res.headers) {
    const n = name.toLowerCase();
    if (HOP_BY_HOP.has(n) || n === 'content-encoding') continue;
    out.append(name, value);
  }
  const bytes = res.status === 204 || res.status === 304 ? null : new Uint8Array(await res.arrayBuffer());
  return new Response(bytes, { status: res.status, statusText: res.statusText, headers: out });
}
