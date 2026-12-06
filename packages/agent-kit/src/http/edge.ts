/**
 * The public edge in front of this agent's tab-gate. One public origin serves the agent's free
 * routes (card, A2A, catalog, health) and the tab routes: the handshake and terms under
 * `/.well-known/ccd-tab/`, `/tab/:id` status and close, and every priced route. tab-gate answers
 * unpriced routes with 404, so the agent serves its free routes itself and forwards the rest here.
 *
 * Forwarding keeps what the payment protocol signs intact: the method, the path and query, the
 * body bytes and the payment headers in both directions. Hop-by-hop headers are dropped, the gate
 * is asked for an uncompressed body (receipts hash the exact bytes) and its answer is streamed
 * through unchanged. Anything not on the tab-route list answers 404, so tab-gate's own `/metrics`
 * and `/healthz` stay private. A seller adds the gate's other public routes by exact path (`paths`:
 * tab-gate's MCP endpoint, `/mcp`).
 */
import type { Context } from 'hono';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  // An old hop-by-hop spelling.
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  // fetch refuses a request that carries it (the call would fail 502).
  'expect',
]);

/** The fields the `connection` header of `headers` names (RFC 9110 §7.6.1), lower-cased: hop-by-hop too. */
function connectionNamed(headers: Headers): Set<string> {
  const named = new Set<string>();
  for (const token of (headers.get('connection') ?? '').split(',')) {
    const t = token.trim().toLowerCase();
    if (t !== '') named.add(t);
  }
  return named;
}

/** Paths of tab-gate's own ccd-tab/v1 routes (handshake, terms, tab status and close). */
const TAB_ROUTE_RE = /^\/(?:\.well-known\/ccd-tab\/(?:handshake|terms)|tab\/(?:0|[1-9][0-9]{0,19})(?:\/close)?)$/;

/** A matcher over a tab-gate `PRICES` table (`"[METHOD ]PATH"`, a trailing `*` is a prefix). */
export function pricedRoutes(prices: Readonly<Record<string, string>>): (method: string, path: string) => boolean {
  const rules = Object.keys(prices).map((key) => {
    const m = /^(?:([A-Z]{3,7}) )?(\/\S*)$/.exec(key);
    if (m === null) throw new TypeError(`price rule "${key}" is not "[METHOD ]PATH"`);
    const path = m[2] as string;
    const prefix = path.endsWith('*');
    return { method: m[1] ?? null, path: prefix ? path.slice(0, -1) : path, prefix };
  });
  return (method, path) =>
    rules.some((r) => (r.method === null || r.method === method.toUpperCase()) && (r.prefix ? path.startsWith(r.path) : path === r.path));
}

export interface EdgeOptions {
  /** tab-gate's base URL (usually its private-network address). */
  readonly gateUrl: string;
  /** Priced routes forwarded to the gate (see {@link pricedRoutes}). */
  readonly priced: (method: string, path: string) => boolean;
  readonly fetch?: typeof fetch;
  /** Default {@link DEFAULT_EDGE_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Exact paths forwarded besides the tab routes and the priced routes (tab-gate's MCP endpoint, `/mcp`). */
  readonly paths?: readonly string[];
}

/**
 * How long the edge waits for tab-gate's answer: 330 s. An `exact` payment at the gate can take
 * tab-gate's facilitator `/verify` (up to 120 s), then the upstream call (Meter's
 * `UPSTREAM_TIMEOUT_MS` is 60 s), then `/settle` (up to 120 s, finalization included): 300 s in
 * all. The edge waits 30 s longer, so it never answers a bare 502 while the gate is still settling
 * a payment it will mark delivered.
 */
export const DEFAULT_EDGE_TIMEOUT_MS = 330_000;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Whether `path` is one of tab-gate's ccd-tab/v1 routes. */
export function isTabRoute(path: string): boolean {
  return TAB_ROUTE_RE.test(path);
}

/** A catch-all handler that forwards tab routes and priced routes to tab-gate; anything else is 404. */
export function edgeForward(opts: EdgeOptions): (c: Context) => Promise<Response> {
  const base = new URL(opts.gateUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EDGE_TIMEOUT_MS;
  return async (c) => {
    const url = new URL(c.req.url);
    if (!isTabRoute(url.pathname) && !opts.priced(c.req.method, url.pathname) && !(opts.paths?.includes(url.pathname) ?? false)) {
      return json(404, { error: 'not_found', message: 'no such route' });
    }
    const headers = new Headers();
    const named = connectionNamed(c.req.raw.headers);
    for (const [name, value] of c.req.raw.headers) {
      const n = name.toLowerCase();
      if (!HOP_BY_HOP.has(n) && !named.has(n)) headers.append(name, value);
    }
    headers.set('accept-encoding', 'identity');
    const target = new URL(base.toString());
    target.pathname = `${prefix}${url.pathname}`;
    target.search = url.search;
    const method = c.req.method;
    const body = method === 'GET' || method === 'HEAD' ? undefined : await c.req.arrayBuffer();
    let res: Response;
    try {
      res = await doFetch(target, { method, headers, ...(body === undefined ? {} : { body }), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      return json(502, { error: 'gate_unavailable', message: 'the payment gate did not answer' });
    }
    const out = new Headers();
    const namedBack = connectionNamed(res.headers);
    for (const [name, value] of res.headers) {
      const n = name.toLowerCase();
      if (!HOP_BY_HOP.has(n) && !namedBack.has(n) && n !== 'content-encoding') out.append(name, value);
    }
    if (res.status === 204 || res.status === 304) {
      await res.body?.cancel().catch(() => undefined);
      return new Response(null, { status: res.status, headers: out });
    }
    return new Response(res.body, { status: res.status, headers: out });
  };
}
