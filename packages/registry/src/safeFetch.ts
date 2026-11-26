/**
 * SSRF-safe GET for untrusted URLs (agent cards and anything else an agent record points at).
 *
 * - https only. A test-only allow-list of exact origins may use http and non-public addresses.
 * - The host is resolved ONCE per hop; every resolved address must be globally routable (see ip.ts),
 *   otherwise the request is refused before any connection is made.
 * - The connection goes to the pinned address (undici Agent with a fixed `lookup`), so a second DNS
 *   answer (DNS rebinding) cannot redirect it; the socket's remote address is checked again.
 * - Redirects are followed manually, at most `maxRedirects` (3) hops, and every hop is re-vetted.
 * - The body is capped at `maxBytes` (64 KiB) and the whole exchange, DNS included, at `timeoutMs`
 *   (5 s). No cookies or credentials are sent, and no content decoding is applied, so the returned
 *   bytes are exactly what the server sent.
 */
// First: Node's fetch must own the process-wide dispatcher before undici loads (nodeFetchFirst.ts).
import './nodeFetchFirst.js';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupFunction, Socket } from 'node:net';
import { Agent, buildConnector, request } from 'undici';
import { concatBytes } from './bytes.js';
import { classifyIp, ipKey, parseIPv4, parseIPv6 } from './ip.js';

export type SafeFetchErrorCode =
  | 'BAD_OPTION'
  | 'BAD_URL'
  | 'SCHEME_NOT_ALLOWED'
  | 'CREDENTIALS_IN_URL'
  | 'DNS_FAILED'
  | 'BLOCKED_ADDRESS'
  | 'TOO_MANY_REDIRECTS'
  | 'BAD_REDIRECT'
  | 'TOO_LARGE'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'NETWORK';

export class SafeFetchError extends Error {
  override readonly name = 'SafeFetchError';
  readonly code: SafeFetchErrorCode;
  /** The URL being fetched when the error happened (userinfo never included). */
  readonly url: string | undefined;

  constructor(code: SafeFetchErrorCode, message: string, url?: string, cause?: unknown) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.code = code;
    this.url = url;
  }
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** DNS resolver: every address the name resolves to. */
export type Resolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface SafeFetchOptions {
  /** Body cap in bytes. Default 65 536. */
  readonly maxBytes?: number;
  /** Deadline for the whole fetch including DNS and redirects, in ms. Default 5 000. */
  readonly timeoutMs?: number;
  /** Maximum redirects followed. Default 3. */
  readonly maxRedirects?: number;
  /** Extra request headers. `host`, `cookie` and `authorization` are refused. */
  readonly headers?: Readonly<Record<string, string>>;
  /** DNS resolver. Default: the system resolver (`dns.lookup`, all addresses). */
  readonly resolve?: Resolver;
  /**
   * TEST ONLY. Exact origins (e.g. `http://127.0.0.1:43210`) that may use http and resolve to
   * non-public addresses. Never set this in production code.
   */
  readonly testOnlyAllowOrigins?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface SafeFetchResponse {
  /** Final URL after redirects. */
  readonly url: string;
  readonly status: number;
  /** Lowercased header names; repeated headers joined with ", ". */
  readonly headers: Readonly<Record<string, string>>;
  /** Exact response bytes. */
  readonly body: Uint8Array;
  /** URLs of the redirect hops that were followed, in order. */
  readonly redirects: readonly string[];
  /** The pinned address the final response came from. */
  readonly address: string;
}

export const SAFE_FETCH_DEFAULTS = Object.freeze({ maxBytes: 65_536, timeoutMs: 5_000, maxRedirects: 3 });

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const FORBIDDEN_HEADERS = new Set(['host', 'cookie', 'authorization', 'proxy-authorization', 'connection', 'transfer-encoding']);

export const systemResolver: Resolver = async (hostname) => {
  const rows = await dnsLookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

/** URL without userinfo, for messages. */
function display(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
}

function normalizeOrigin(o: string): string {
  try {
    return new URL(o).origin;
  } catch {
    throw new SafeFetchError('BAD_OPTION', `bad allow-list origin ${o}`);
  }
}

function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Check scheme, userinfo and every resolved address of `url`; return the address to pin. */
async function vet(url: URL, allowed: ReadonlySet<string>, resolve: Resolver, signal: AbortSignal): Promise<ResolvedAddress> {
  const testOrigin = allowed.has(url.origin);
  if (url.protocol !== 'https:' && !(testOrigin && url.protocol === 'http:')) {
    throw new SafeFetchError('SCHEME_NOT_ALLOWED', `scheme ${url.protocol} is not allowed`, display(url));
  }
  if (url.username !== '' || url.password !== '') {
    throw new SafeFetchError('CREDENTIALS_IN_URL', 'URLs with credentials are not fetched', display(url));
  }
  const host = url.hostname;
  if (host === '') throw new SafeFetchError('BAD_URL', 'empty host', display(url));

  let candidates: readonly ResolvedAddress[];
  const literal4 = parseIPv4(host);
  const literal6 = literal4 ? null : host.startsWith('[') ? parseIPv6(host) : null;
  if (literal4) candidates = [{ address: host, family: 4 }];
  else if (literal6) candidates = [{ address: host.slice(1, -1), family: 6 }];
  else {
    let answers: readonly ResolvedAddress[];
    try {
      answers = await raceAbort(resolve(host), signal);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new SafeFetchError('DNS_FAILED', `cannot resolve ${host}`, display(url), e);
    }
    if (answers.length === 0) throw new SafeFetchError('DNS_FAILED', `no addresses for ${host}`, display(url));
    // Derive the family from the address text rather than trusting the resolver's label.
    candidates = answers.map((a) => ({ address: a.address, family: parseIPv4(a.address) ? 4 : 6 }));
  }
  if (!testOrigin) {
    for (const c of candidates) {
      const cls = classifyIp(c.address);
      if (!cls.allowed) {
        throw new SafeFetchError('BLOCKED_ADDRESS', `${host} resolves to ${c.address} (${cls.reason})`, display(url));
      }
    }
  }
  // Prefer IPv4 for reachability; every candidate has passed the checks above.
  const pinned = candidates.find((c) => c.family === 4) ?? candidates[0];
  if (!pinned || ipKey(pinned.address) === null) {
    throw new SafeFetchError('DNS_FAILED', `unusable address for ${host}`, display(url));
  }
  return pinned;
}

/** An undici connector that always dials `target` and double-checks the socket's peer address. */
function pinnedConnector(target: ResolvedAddress, timeoutMs: number): buildConnector.connector {
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address: target.address, family: target.family }]);
    else callback(null, target.address, target.family);
  };
  const base = buildConnector({ lookup, timeout: timeoutMs });
  const want = ipKey(target.address);
  return (opts, callback) => {
    base(opts, (err, socket) => {
      if (err !== null) {
        callback(err, null);
        return;
      }
      const remote = (socket as Socket).remoteAddress;
      if (remote === undefined || ipKey(remote) !== want) {
        socket.destroy();
        callback(new SafeFetchError('BLOCKED_ADDRESS', `connected to ${remote ?? 'unknown'}, pinned ${target.address}`), null);
        return;
      }
      callback(null, socket);
    });
  };
}

/** Drop a response body we will not read. Destroying an unread undici body emits an AbortError. */
function discard(body: { on(event: 'error', fn: () => void): unknown; destroy(): unknown }): void {
  body.on('error', () => undefined);
  body.destroy();
}

function flattenHeaders(h: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

/** GET `input` under the rules in the module comment. */
export async function safeFetch(input: string | URL, opts: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
  const maxBytes = opts.maxBytes ?? SAFE_FETCH_DEFAULTS.maxBytes;
  const timeoutMs = opts.timeoutMs ?? SAFE_FETCH_DEFAULTS.timeoutMs;
  const maxRedirects = opts.maxRedirects ?? SAFE_FETCH_DEFAULTS.maxRedirects;
  const resolve = opts.resolve ?? systemResolver;
  const allowed = new Set((opts.testOnlyAllowOrigins ?? []).map(normalizeOrigin));

  const headers: Record<string, string> = {
    accept: 'application/json, */*;q=0.5',
    'accept-encoding': 'identity',
    'user-agent': 'opentab-registry/0.0',
  };
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) throw new SafeFetchError('BAD_OPTION', `header ${k} may not be set`);
    headers[k.toLowerCase()] = v;
  }

  let url: URL;
  try {
    url = typeof input === 'string' ? new URL(input) : new URL(input.href);
  } catch (e) {
    throw new SafeFetchError('BAD_URL', 'not an absolute URL', undefined, e);
  }

  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const deadline = Date.now() + timeoutMs;
  const redirects: string[] = [];

  try {
    for (let hop = 0; ; hop++) {
      const target = await vet(url, allowed, resolve, signal);
      const remaining = Math.max(1, deadline - Date.now());
      const agent = new Agent({ connect: pinnedConnector(target, remaining), connections: 1, pipelining: 1, allowH2: false });
      try {
        const res = await request(url, {
          dispatcher: agent,
          method: 'GET',
          headers,
          signal,
          headersTimeout: remaining,
          bodyTimeout: remaining,
        });
        const resHeaders = flattenHeaders(res.headers);
        const location = resHeaders.location;
        if (REDIRECTS.has(res.statusCode) && location !== undefined) {
          discard(res.body);
          if (hop >= maxRedirects) {
            throw new SafeFetchError('TOO_MANY_REDIRECTS', `more than ${maxRedirects} redirects`, display(url));
          }
          let next: URL;
          try {
            next = new URL(location, url);
          } catch (e) {
            throw new SafeFetchError('BAD_REDIRECT', 'unparseable Location header', display(url), e);
          }
          url = next;
          redirects.push(display(url));
          continue;
        }
        const declared = resHeaders['content-length'];
        if (declared !== undefined && /^[0-9]+$/.test(declared) && Number(declared) > maxBytes) {
          discard(res.body);
          throw new SafeFetchError('TOO_LARGE', `declared ${declared} bytes, cap is ${maxBytes}`, display(url));
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of res.body) {
          const c = chunk as Uint8Array;
          total += c.length;
          if (total > maxBytes) {
            discard(res.body);
            throw new SafeFetchError('TOO_LARGE', `body exceeds ${maxBytes} bytes`, display(url));
          }
          chunks.push(c);
        }
        return {
          url: display(url),
          status: res.statusCode,
          headers: resHeaders,
          body: concatBytes(...chunks),
          redirects,
          address: target.address,
        };
      } finally {
        await agent.destroy().catch(() => undefined);
      }
    }
  } catch (e) {
    if (timeout.aborted) {
      throw new SafeFetchError('TIMEOUT', `no complete response within ${timeoutMs} ms`, display(url), e);
    }
    if (e instanceof SafeFetchError) throw e;
    if (opts.signal?.aborted) throw new SafeFetchError('ABORTED', 'aborted by caller', display(url), e);
    // A connector refusal surfaces wrapped by undici; keep its code.
    const cause = (e as { cause?: unknown } | null)?.cause;
    if (cause instanceof SafeFetchError) throw cause;
    // undici's own timers run against the same deadline and can fire first.
    const undiciCode = (e as { code?: unknown } | null)?.code;
    if (undiciCode === 'UND_ERR_CONNECT_TIMEOUT' || undiciCode === 'UND_ERR_HEADERS_TIMEOUT' || undiciCode === 'UND_ERR_BODY_TIMEOUT') {
      throw new SafeFetchError('TIMEOUT', `no complete response within ${timeoutMs} ms`, display(url), e);
    }
    throw new SafeFetchError('NETWORK', (e as Error)?.message ?? String(e), display(url), e);
  }
}
