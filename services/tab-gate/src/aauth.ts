/**
 * AAuth at the gate (opt-in, `AAUTH_ISSUERS`): a buyer agent may present an AAuth agent token
 * (AAuth Protocol draft -11) on any request, signed per request with its session key. The gate
 * verifies it when present and says what it found; it never refuses a request for it, and a
 * request without AAuth is served exactly as before.
 *
 * 1. Verification (`@opentab/aauth`): the RFC 9421 signature over the method, this gate's public
 *    authority, the path (and query), the body digest and the token; the token's signature under
 *    the issuer's published JWKS, a trusted `iss`, `exp` not passed; the request signed by the
 *    token's `cnf` key.
 * 2. On a paid call (HTTP or an MCP tool call), the tab it is paid on: whether the token's key is
 *    the line's pinned session key, and its badge the line's buyer agent with the line's owner
 *    (`match`), only the key (`key_only`), or neither (`mismatch`). The voucher already proves the
 *    key; the token adds that a live badge links it (read on chain by the provider at issuance,
 *    at most an hour ago) and a standard identity the upstream can read without ccd-tab.
 * 3. What it found: `x-aauth-agent`, `x-aauth-issuer`, `x-aauth-badge` and `x-aauth-tab-buyer` on
 *    the forwarded call (the client's own `x-aauth-*` headers are always dropped while this is on),
 *    `tabgate_aauth_requests_total{result}` and `tabgate_aauth_invalid_total{code}`, and one log
 *    line per agent token.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { AAUTH_ERROR_CODES, aauthErrorCode, type AgentTokenClaims, AAuthVerifier, type BadgeRegistry, claimedBadge, type LineBuyer, tabBinding, type TabBinding } from '@opentab/aauth';
import type { Context, MiddlewareHandler } from 'hono';
import type { Metrics } from './metrics.js';
import { readBounded } from './proxy.js';

/** The headers the gate sets on a forwarded call for a verified agent (and drops from clients). */
export const AAUTH_AGENT_HEADER = 'x-aauth-agent';
export const AAUTH_ISSUER_HEADER = 'x-aauth-issuer';
export const AAUTH_BADGE_HEADER = 'x-aauth-badge';
export const AAUTH_TAB_BUYER_HEADER = 'x-aauth-tab-buyer';
export const AAUTH_HEADER_PREFIX = 'x-aauth-';

export interface GateAAuthConfig {
  /** The AAuth agent providers whose tokens are accepted, exactly as their `iss` reads (`AAUTH_ISSUERS`). */
  readonly issuers: readonly string[];
  /**
   * The `@authority` buyers sign for (`AAUTH_AUTHORITY`): the host they dial. Default: the host of
   * the gate's public URL (behind the agent's edge the request's own host is a private address).
   */
  readonly authority?: string;
}

export type AAuthResult = TabBinding | 'verified' | 'invalid';

export interface GateAAuthDeps {
  readonly config: GateAAuthConfig;
  readonly publicUrl: string;
  /** The network and CIS-8004 registry a token's badge must be in to be the line's buyer. */
  readonly registry: BadgeRegistry;
  readonly metrics: Metrics;
  /** The buyer side of the line a tab is on; null when the tab or line cannot be read. */
  readonly buyerOf: (tabId: bigint) => Promise<LineBuyer | null>;
  /** Largest body read to check its digest. */
  readonly maxRequestBytes: number;
  /** Default: a verifier over `config.issuers` with the global fetch. */
  readonly verifier?: AAuthVerifier;
  readonly log?: (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => void;
  /** ms clock of the log limits. */
  readonly now?: () => number;
}

interface RequestState {
  readonly claims: AgentTokenClaims | null;
  readonly code: string | null;
  binding: TabBinding | null;
  tabId: bigint | null;
}

const CODES: ReadonlySet<string> = new Set(AAUTH_ERROR_CODES);
/** Tokens logged, at most (then the set starts over). */
const MAX_LOGGED_TOKENS = 4096;

export class GateAAuth {
  readonly authority: string;
  readonly #deps: GateAAuthDeps;
  readonly #verifier: AAuthVerifier;
  readonly #state = new AsyncLocalStorage<RequestState>();
  readonly #loggedTokens = new Set<string>();
  readonly #loggedCodes = new Map<string, number>();
  readonly #now: () => number;

  constructor(deps: GateAAuthDeps) {
    this.#deps = deps;
    this.authority = (deps.config.authority ?? new URL(deps.publicUrl).host).toLowerCase();
    this.#verifier = deps.verifier ?? new AAuthVerifier({ issuers: deps.config.issuers });
    this.#now = deps.now ?? Date.now;
  }

  /** Verifies the AAuth signature of a request that carries one; the request goes on either way. */
  middleware(): MiddlewareHandler {
    return async (c, next) => {
      if (c.req.header('signature-key') === undefined && c.req.header('signature-input') === undefined) return next();
      const state = await this.#verify(c);
      try {
        await this.#state.run(state, () => next());
      } finally {
        this.#account(state);
      }
    };
  }

  /**
   * The headers for the forwarded call of the request being served, paid on tab `tabId` (null: not a
   * tab payment): the agent and how it relates to the tab's buyer. Empty without a verified token.
   */
  async upstreamHeaders(tabId: bigint | null): Promise<Record<string, string>> {
    const s = this.#state.getStore();
    if (s === undefined || s.claims === null) return {};
    const claims = s.claims;
    const headers: Record<string, string> = { [AAUTH_AGENT_HEADER]: claims.agent, [AAUTH_ISSUER_HEADER]: claims.issuer };
    const badge = claimedBadge(claims, this.#deps.registry);
    if (badge !== null) headers[AAUTH_BADGE_HEADER] = badge.toString();
    if (tabId !== null) {
      let line: LineBuyer | null = null;
      try {
        line = await this.#deps.buyerOf(tabId);
      } catch {
        line = null;
      }
      const binding = line === null ? 'mismatch' : tabBinding(claims, line, this.#deps.registry);
      s.binding = binding;
      s.tabId = tabId;
      headers[AAUTH_TAB_BUYER_HEADER] = binding;
    }
    return headers;
  }

  async #verify(c: Context): Promise<RequestState> {
    const url = new URL(c.req.url);
    let body: Uint8Array | null = null;
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      try {
        // A copy: the original body is the route's to read.
        body = await readBounded(c.req.raw.clone().body, this.#deps.maxRequestBytes);
      } catch {
        body = null;
      }
      if (body === null) return { claims: null, code: 'digest_mismatch', binding: null, tabId: null };
    }
    try {
      const v = await this.#verifier.verifyRequest({
        method: c.req.method,
        authority: this.authority,
        path: url.pathname,
        query: url.search.length > 1 ? url.search.slice(1) : null,
        headers: c.req.raw.headers,
        body,
      });
      return { claims: v.token, code: null, binding: null, tabId: null };
    } catch (e) {
      const code = aauthErrorCode(e);
      return { claims: null, code: CODES.has(code) ? code : 'internal', binding: null, tabId: null };
    }
  }

  #account(s: RequestState): void {
    const m = this.#deps.metrics;
    if (s.claims === null) {
      m.inc('tabgate_aauth_requests_total', { result: 'invalid' });
      m.inc('tabgate_aauth_invalid_total', { code: s.code ?? 'internal' });
      this.#logInvalid(s.code ?? 'internal');
      return;
    }
    const result: AAuthResult = s.binding ?? 'verified';
    m.inc('tabgate_aauth_requests_total', { result });
    const key = `${s.claims.issuer} ${s.claims.jti ?? s.claims.agent} ${s.claims.issuedAt}`;
    if (this.#loggedTokens.has(key)) return;
    if (this.#loggedTokens.size >= MAX_LOGGED_TOKENS) this.#loggedTokens.clear();
    this.#loggedTokens.add(key);
    const badge = claimedBadge(s.claims, this.#deps.registry);
    this.#deps.log?.('info', 'AAuth agent', {
      agent: s.claims.agent,
      issuer: s.claims.issuer,
      badge: badge?.toString() ?? null,
      expiresAt: new Date(s.claims.expiresAt * 1000).toISOString(),
      result,
      ...(s.tabId === null ? {} : { tabId: s.tabId.toString() }),
    });
  }

  #logInvalid(code: string): void {
    const now = this.#now();
    const last = this.#loggedCodes.get(code);
    if (last !== undefined && now - last < 60_000) return;
    this.#loggedCodes.set(code, now);
    this.#deps.log?.('warn', 'AAuth signature not verified; request served without it', { code });
  }
}
