/**
 * A fetch that presents the agent's AAuth token on every request to the given origins: the buyer's
 * calls, handshakes, status reads and closes to its sellers. Identity is an addition, never a
 * condition: when no token can be had (the provider refuses or is down, keyd refuses the authority),
 * the request goes out as it would have without AAuth, and the reason is logged once per minute.
 */
import { AAuthError, type AAuthErrorCode } from './errors.js';
import type { AAuthAgent } from './agent.js';

export type AAuthLog = (level: 'info' | 'warn', message: string, fields: Readonly<Record<string, unknown>>) => void;

export interface AAuthFetchOptions {
  readonly agent: AAuthAgent;
  /** The fetch the signed request goes through. */
  readonly fetch: typeof fetch;
  /** Only requests to these origins are signed (e.g. `https://meter.useopentab.com`); default: every request. */
  readonly origins?: readonly string[];
  readonly log?: AAuthLog;
  /** ms clock (for the log's once-a-minute limit). */
  readonly now?: () => number;
}

/** The AAuth headers a request may not bring along: they are set here, or not at all. */
const AAUTH_HEADERS = ['signature', 'signature-input', 'signature-key', 'content-digest'] as const;

export function aauthFetch(opts: AAuthFetchOptions): typeof fetch {
  const origins = opts.origins === undefined ? null : new Set(opts.origins.map((o) => new URL(o).origin));
  const now = opts.now ?? Date.now;
  const logged = new Map<string, number>();
  const note = (code: AAuthErrorCode | 'internal', message: string): void => {
    const last = logged.get(code);
    if (last !== undefined && now() - last < 60_000) return;
    logged.set(code, now());
    opts.log?.('warn', 'AAuth: request sent without an agent token', { code, message });
  };
  const signed = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (origins !== null && !origins.has(url.origin)) return opts.fetch(input, init);
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const body = hasBody ? new Uint8Array(await req.arrayBuffer()) : null;
    const headers = new Headers(req.headers);
    for (const h of AAUTH_HEADERS) headers.delete(h);
    try {
      const added = await opts.agent.sign({ method: req.method, url, contentType: headers.get('content-type'), body });
      for (const [k, v] of Object.entries(added)) headers.set(k, v);
    } catch (e) {
      note(e instanceof AAuthError ? e.code : 'internal', (e as Error).message ?? String(e));
    }
    return opts.fetch(url, {
      method: req.method,
      headers,
      ...(body === null ? {} : { body }),
      redirect: req.redirect,
      signal: req.signal,
      ...(init?.keepalive === undefined ? {} : { keepalive: init.keepalive }),
    });
  };
  return signed as typeof fetch;
}
