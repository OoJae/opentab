/** Initiator transports: a guarded `fetch` POST, and an in-process one for tests and benchmarks. */
import { isIpLiteral, isPublicIp } from '@opentab/registry';
import type { HandshakeHttpHandler } from './http.js';
import type { HandshakeTransport, TransportOptions, TransportResponse } from './ports.js';

export interface FetchTransportOptions {
  /** Default: the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * TEST AND LOCAL DEVELOPMENT ONLY: allow `http:` and hosts that are private or loopback IP
   * literals or `localhost`.
   */
  readonly allowPrivateHosts?: boolean;
}

/** Reads a response body, throwing once it exceeds `max` bytes. */
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`response exceeds ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Throws unless `url` may be dialled: https, no credentials, and not `localhost` or a private or
 * loopback IP literal (all allowed with `allowPrivateHosts`, except credentials).
 */
export function assertDialable(url: string, allowPrivateHosts: boolean): void {
  const target = new URL(url);
  if (!allowPrivateHosts) {
    if (target.protocol !== 'https:') throw new Error('only https URLs are dialled');
    // `localhost.` and `127.0.0.1.` name the same hosts as without their trailing dots.
    const host = target.hostname.startsWith('[') ? target.hostname.slice(1, -1) : target.hostname.replace(/\.+$/, '');
    if (host === 'localhost' || host.endsWith('.localhost') || (isIpLiteral(host) && !isPublicIp(host))) {
      throw new Error('refusing to dial a private or loopback host');
    }
  }
  if (target.username !== '' || target.password !== '') throw new Error('URLs with credentials are not dialled');
}

/**
 * POST with `fetch`: https only, no credentials in the URL, redirects refused (the URL dialled is
 * the URL signed into `aud.url`), a deadline and a response cap. Hosts given as IP literals must be
 * public, and `localhost` is refused. Names are not pinned after DNS resolution; deployments that
 * dial untrusted names from a privileged network should supply a transport that pins the address.
 */
export function fetchTransport(options: FetchTransportOptions = {}): HandshakeTransport {
  const doFetch = options.fetch ?? fetch;
  return {
    async post(url: string, body: string, opts: TransportOptions): Promise<TransportResponse> {
      assertDialable(url, options.allowPrivateHosts === true);
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      return { status: res.status, contentType: res.headers.get('content-type'), body: await readCapped(res, opts.maxBytes) };
    },
  };
}

/** A transport that hands requests straight to an in-process handler (tests, benchmarks, demos). */
export function inProcessTransport(handler: HandshakeHttpHandler, source = 'in-process'): HandshakeTransport {
  return {
    async post(_url: string, body: string, opts: TransportOptions): Promise<TransportResponse> {
      const bytes = new TextEncoder().encode(body);
      const res = await handler.handle({ method: 'POST', contentType: 'application/json', contentLength: bytes.length, body: bytes, source });
      const out = new TextEncoder().encode(res.body);
      if (out.length > opts.maxBytes) throw new Error(`response exceeds ${opts.maxBytes} bytes`);
      return { status: res.status, contentType: res.headers['content-type'] ?? null, body: out };
    },
  };
}
