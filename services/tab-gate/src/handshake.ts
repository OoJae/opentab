/**
 * tab-gate's handshake checks (docs/threat-model.md §5.4). The P0 checks of @opentab/handshake always
 * run. The P1 checks are on by default (`config.ts`, `HANDSHAKE_*`), and `main.ts` builds them from
 * `registryAdapters`:
 *
 * - `badges`: the buyer's badge, recomputed locally (`agentOf`, then its card fetched SSRF-safe and
 *   hashed against `metadata_hash`, then the badge block). An invalid badge is refused `403
 *   badge_invalid` unless the seller policy has `admitBadgeInvalid`; one whose card could not be
 *   fetched is answered `503 chain_unavailable` under the same policy and fetched again next time.
 * - `credentials`: every identity credential of the line owner stays valid through the line's
 *   `valid_until` (`getAccountInfo`), else `403 owner_credential_expired`.
 * - `cards`: this seller's own card hashes to its `metadata_hash` and declares the `aud.url` the
 *   buyer signed, else `503 card_unavailable` or `403 url_not_in_card`; a card that carries a
 *   signature (spec §2.12) must be signed by a key CIS-8 binds to the owner, else `503
 *   card_signature_invalid`. A signature is not required.
 * - `perBadgeLimit`: handshakes per buyer badge, counted as soon as the line authenticates it, so a
 *   hello over budget starts no badge or credential read; `perSourceLimit`: requests per client
 *   (`clientAddress.ts`) before the body is read. Both answer `429 rate_limited` with `Retry-After`.
 *
 * The three ports are cached per token or account for `cacheTtlMs`; a failure is never cached. Their
 * timings, and those of the responder's chain reads, go to /metrics.
 */
import type { BadgeVerifier, CardSource, CredentialSource, HandshakeChain, RateLimitOptions } from '@opentab/handshake';
import type { Context } from 'hono';
import { clientSource, type ProxyMode } from './clientAddress.js';

/** The P1 checks the responder runs; one left out is off. */
export interface HandshakeChecks {
  readonly badges?: BadgeVerifier;
  readonly credentials?: CredentialSource;
  readonly cards?: CardSource;
}

/** How the handshake route limits requests and finds the client. */
export interface HandshakeLimits {
  /** Handshakes per buyer badge, counted once the line authenticated the badge. Absent: off. */
  readonly perBadgeLimit?: RateLimitOptions;
  /** Requests per client source, counted before the body is read. Absent: off. */
  readonly perSourceLimit?: RateLimitOptions;
  /**
   * Which proxy names the client (`clientAddress.ts`): `railway` (`X-Real-IP`, then the leftmost
   * `X-Forwarded-For` entry), `caddy` (the last `X-Forwarded-For` entry) or `none` (the socket's
   * peer). Every per-client limit of the gate counts clients this way. Default: `trustProxy`.
   */
  readonly proxy?: ProxyMode;
  /** The older setting: true is `proxy: 'caddy'`, false (the default) `proxy: 'none'`. */
  readonly trustProxy?: boolean;
}

/** The handshake settings `HANDSHAKE_*` and `TRUST_PROXY` configure. */
export interface HandshakeSettings {
  readonly badgeCheck: boolean;
  readonly credentialCheck: boolean;
  readonly cardCheck: boolean;
  readonly perBadgeLimit: RateLimitOptions | null;
  readonly perSourceLimit: RateLimitOptions | null;
  /** How the client is found (`TRUST_PROXY`, see {@link HandshakeLimits.proxy}). */
  readonly proxy: ProxyMode;
  /** TTL of the badge, card and credential caches, ms. */
  readonly cacheTtlMs: number;
}

/**
 * The defaults: every check on. A buyer opens a tab with a handshake, so a few a day is normal:
 * 5 at once per badge then one every 10 s, and 30 requests at once per client then one a second.
 */
export const DEFAULT_HANDSHAKE: HandshakeSettings = Object.freeze({
  badgeCheck: true,
  credentialCheck: true,
  cardCheck: true,
  perBadgeLimit: Object.freeze({ capacity: 5, refillPerSecond: 0.1 }),
  perSourceLimit: Object.freeze({ capacity: 30, refillPerSecond: 1 }),
  proxy: 'none',
  cacheTtlMs: 300_000,
});

/** The P1 checks `settings` turn on, taken from `adapters` (`registryAdapters` in main.ts). */
export function handshakeChecks(settings: HandshakeSettings, adapters: Required<HandshakeChecks>): HandshakeChecks {
  return {
    ...(settings.badgeCheck ? { badges: adapters.badges } : {}),
    ...(settings.credentialCheck ? { credentials: adapters.credentials } : {}),
    ...(settings.cardCheck ? { cards: adapters.cards } : {}),
  };
}

/** The rate limits and client source of `settings`. */
export function handshakeLimits(settings: HandshakeSettings): HandshakeLimits {
  return {
    ...(settings.perBadgeLimit === null ? {} : { perBadgeLimit: settings.perBadgeLimit }),
    ...(settings.perSourceLimit === null ? {} : { perSourceLimit: settings.perSourceLimit }),
    proxy: settings.proxy,
  };
}

/** The proxy mode of `limits`: `proxy`, else `caddy` for `trustProxy: true`, else `none`. */
export function proxyModeOfLimits(limits: HandshakeLimits): ProxyMode {
  return limits.proxy ?? (limits.trustProxy === true ? 'caddy' : 'none');
}

/** One timed call: what was called, whether it answered or threw, and how long it took (seconds). */
export type TimingObserver = (name: string, result: 'ok' | 'error', seconds: number) => void;

async function timed<T>(name: string, observe: TimingObserver, now: () => number, call: () => Promise<T>): Promise<T> {
  const start = now();
  let result: 'ok' | 'error' = 'error';
  try {
    const value = await call();
    result = 'ok';
    return value;
  } finally {
    try {
      observe(name, result, (now() - start) / 1000);
    } catch {
      // Metrics never change an answer.
    }
  }
}

/** The checks with each call timed as `badge`, `credentials` or `card`. A cache hit is timed too. */
export function timedChecks(checks: HandshakeChecks, observe: TimingObserver, now: () => number = () => performance.now()): HandshakeChecks {
  const { badges, credentials, cards } = checks;
  return {
    ...(badges === undefined ? {} : { badges: { verifyBadge: (t) => timed('badge', observe, now, () => badges.verifyBadge(t)) } }),
    ...(credentials === undefined
      ? {}
      : { credentials: { credentialExpiries: (a) => timed('credentials', observe, now, () => credentials.credentialExpiries(a)) } }),
    ...(cards === undefined ? {} : { cards: { verifiedCard: (t) => timed('card', observe, now, () => cards.verifiedCard(t)) } }),
  };
}

/** The responder's chain with every read timed under its method name. */
export function timedChain(chain: HandshakeChain, observe: TimingObserver, now: () => number = () => performance.now()): HandshakeChain {
  return {
    agentOf: (t) => timed('agentOf', observe, now, () => chain.agentOf(t)),
    ownerOfKey: (k) => timed('ownerOfKey', observe, now, () => chain.ownerOfKey(k)),
    lineOf: (l) => timed('lineOf', observe, now, () => chain.lineOf(l)),
    sellerOf: (t) => timed('sellerOf', observe, now, () => chain.sellerOf(t)),
    standingOf: (k) => timed('standingOf', observe, now, () => chain.standingOf(k)),
    registryModulesOk: () => timed('registryModulesOk', observe, now, () => chain.registryModulesOk()),
  };
}

/**
 * The client source the per-source limit counts (see {@link HandshakeLimits.proxy}): a proxy mode,
 * or the older boolean (true: `caddy`, false: `none`).
 */
export function handshakeSource(mode: ProxyMode | boolean): (c: Context) => string {
  return clientSource(typeof mode === 'boolean' ? (mode ? 'caddy' : 'none') : mode);
}
