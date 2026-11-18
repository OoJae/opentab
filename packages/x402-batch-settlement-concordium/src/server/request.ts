/**
 * The request a voucher's `request_hash` binds: `H(method ‖ " " ‖ path-and-query ‖ "\n" ‖ body)`
 * over the body bytes exactly as received. x402's `HTTPAdapter` only offers a parsed body, so the
 * resource server scheme reads the raw request through a {@link CallRequestReader}.
 */
import { type CallRequest, SellerError } from '@opentab/seller';
import type { HTTPRequestContext } from '@x402/core/server';

/** Reads the paid request from the x402 transport context (`{ request: HTTPRequestContext }` over HTTP). */
export type CallRequestReader = (transportContext: unknown) => Promise<CallRequest>;

/** The slice of a Hono context the reader uses. */
interface HonoRequestLike {
  readonly raw: Request;
  header(name: string): string | undefined;
  bodyCache: Record<string, unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * The reader for `@x402/hono` 2.31.0: its `HonoAdapter` keeps the Hono context as `c`. The body is
 * read with a size bound and left in Hono's body cache, so the route can still call
 * `c.req.json()`, `c.req.text()` or `c.req.arrayBuffer()` (the same technique as
 * @opentab/seller's `tabPayment`). Other frameworks pass their own reader.
 */
export function honoCallRequest(opts: { readonly maxRequestBytes?: number } = {}): CallRequestReader {
  const limit = opts.maxRequestBytes ?? 1 << 20;
  return async (transportContext) => {
    const http = (transportContext as { request?: HTTPRequestContext } | undefined)?.request;
    const req = (http?.adapter as unknown as { c?: { req?: HonoRequestLike } } | undefined)?.c?.req;
    if (http === undefined || req === undefined || !(req.raw instanceof Request)) {
      throw new Error('the transport context is not an @x402/hono request; pass requestOf to read the raw request');
    }
    const url = new URL(http.adapter.getUrl());
    return { method: http.method || http.adapter.getMethod(), pathAndQuery: url.pathname + url.search, body: await readBody(req, limit) };
  };
}

async function readBody(req: HonoRequestLike, limit: number): Promise<Uint8Array> {
  const tooLarge = () => new SellerError(413, 'request_too_large', `request bodies are limited to ${limit} bytes`);
  // Something already read the body: Hono serves it from its cache.
  if (Object.keys(req.bodyCache).length > 0) {
    const cached = new Uint8Array(await req.arrayBuffer());
    if (cached.byteLength > limit) throw tooLarge();
    return cached;
  }
  const declared = req.header('content-length');
  if (declared !== undefined && (!/^[0-9]{1,15}$/.test(declared) || Number(declared) > limit)) throw tooLarge();
  const body = await readLimited(req.raw.body, limit);
  if (body === null) throw tooLarge();
  // Hono keeps body promises in bodyCache (typed as the resolved values).
  req.bodyCache['arrayBuffer'] = Promise.resolve(body.slice().buffer);
  return body;
}

/** Reads a stream up to `limit` bytes; null when it is larger. */
async function readLimited(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
