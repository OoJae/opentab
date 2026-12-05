/**
 * Admission and caching for Notary's free checks (`POST /v1/lint`, `POST /v1/recheck/:token` and
 * the A2A `lint` skill), which read the chain and fetch cards for anyone.
 *
 * - **Per-client slots.** Each client may run {@link FreeChecksOptions.perClient} checks at once,
 *   and all clients together {@link FreeChecksOptions.max}; beyond either, the route answers 429.
 *   So a few slow lints from one client (a card host that stalls until the fetch timeout) cannot
 *   keep the checks busy for everyone else. The client is found as the Bureau and the indexer find
 *   it ({@link clientKey}, `TRUST_PROXY`): behind Railway's edge, the address it puts in
 *   `X-Real-IP` (it replaces any copy the client sent); elsewhere the socket address, unless a proxy
 *   is trusted. IPv6 clients are keyed on their /64.
 * - **A2A.** A skill is not told its caller's address, so A2A lints ({@link A2A_CLIENT}) are not
 *   split per client here: they have their own {@link FreeChecksOptions.max} slots, apart from the
 *   HTTP routes', and the A2A endpoint admits each caller itself (agent-kit's per-client in-flight
 *   limit). So stalled A2A lints never turn HTTP clients away, and one A2A caller cannot take every
 *   A2A slot.
 * - **Cache.** A check's answer is kept for {@link FreeChecksOptions.cacheTtlMs} (default 60 s) by
 *   what it was computed from: the token and the agent's registry record (its agent_uri and the
 *   card hash pinned on chain among it), and the inline card's SHA-256. A new pin or any other
 *   registry change is a new key. Concurrent identical checks share one computation, and only the
 *   one that computes holds a slot. Failures (the chain could not be read) are not kept. Within the
 *   TTL a cached answer does not see a card re-hosted under the same pin or a CIS-8 key change.
 */
import { createHash } from 'node:crypto';
import type { AgentView } from '@opentab/registry';
import type { Context } from 'hono';
import { type LintReport, lintSubject } from './lint.js';
import { type HostedBadgeCheck, recheck, type RecheckResult } from './recheck.js';
import { inlineBytes, type LintRequest, readAgent, resolveSubject, type SubjectDeps } from './subject.js';

/** The client of a lint made over A2A (no client address reaches a skill): A2A lints have their own slots. */
export const A2A_CLIENT: unique symbol = Symbol('a2a');

/** Who a free check is for: an HTTP client's {@link clientKey}, or {@link A2A_CLIENT}. */
export type FreeClient = string | typeof A2A_CLIENT;

/**
 * How the client of a request is found, as `TRUST_PROXY` says (the Bureau's and the indexer's rule):
 * - `railway`: behind Railway's public edge, which sets `X-Real-IP` and replaces any copy the client
 *   sent: `X-Real-IP`, else the leftmost `X-Forwarded-For` entry; a request with neither came over
 *   Railway's private network (`private:<socket address>`).
 * - `last-hop`: behind a proxy that sets `X-Forwarded-For` itself: its last entry, else the socket.
 * - `off`: the socket address; headers are not read.
 */
export type ProxyMode = 'off' | 'last-hop' | 'railway';

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** The /64 of an IPv6 address (`2001:db8:1:2::/64`), its IPv4 address when IPv4-mapped, or null. */
export function ipv6Key(address: string): string | null {
  const s = (address.toLowerCase().split('%')[0] ?? '').replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped !== null) return mapped[1] as string;
  if (!s.includes(':') || !/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = (t: string | undefined): string[] => (t === undefined || t === '' ? [] : t.split(':'));
  const head = part(halves[0]);
  const tail = part(halves[1]);
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...new Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}

/** The limit key of one address: an IPv4 address, an IPv6 /64, or the raw value (at most 64 characters). */
export function addressKey(address: string): string {
  const a = address.trim();
  const v4 = IPV4_RE.exec(a);
  if (v4 !== null && v4.slice(1).every((p) => Number(p) <= 255)) return a;
  return ipv6Key(a) ?? (a.slice(0, 64) || 'unknown');
}

const entries = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '');

/** The client a free request comes from, read as `mode` says ({@link ProxyMode}). */
export function clientKey(c: Context, mode: ProxyMode = 'off'): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const remote = env?.incoming?.socket?.remoteAddress;
  const socket = typeof remote === 'string' && remote !== '' ? addressKey(remote) : 'unknown';
  if (mode === 'railway') {
    const forwarded = entries(c.req.header('x-real-ip'))[0] ?? entries(c.req.header('x-forwarded-for'))[0];
    return forwarded === undefined ? `private:${socket}` : addressKey(forwarded);
  }
  if (mode === 'last-hop') {
    const last = entries(c.req.header('x-forwarded-for')).at(-1);
    if (last !== undefined) return addressKey(last);
  }
  return socket;
}

/**
 * `TRUST_PROXY` as a {@link ProxyMode}: `railway`; `last-hop`; `true`/`1`, which is `railway` on
 * Railway (`RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PRIVATE_DOMAIN` set, as Railway does on every
 * deployment) and `last-hop` elsewhere; `false`/`0`: `off`. Unset: `railway` on Railway, else `off`.
 */
export function proxyModeOf(value: string | undefined, env: Readonly<Record<string, string | undefined>>): ProxyMode {
  const onRailway = (env['RAILWAY_ENVIRONMENT_ID'] ?? '') !== '' || (env['RAILWAY_PRIVATE_DOMAIN'] ?? '') !== '';
  switch (value) {
    case undefined:
    case '':
      return onRailway ? 'railway' : 'off';
    case 'railway':
    case 'last-hop':
      return value;
    case 'true':
    case '1':
      return onRailway ? 'railway' : 'last-hop';
    case 'false':
    case '0':
      return 'off';
    default:
      throw new RangeError('TRUST_PROXY must be railway, last-hop, true, false, 1 or 0');
  }
}

/** At most `perClient` runs at once per client and `max` in all. */
export class ClientLimiter {
  readonly max: number;
  readonly perClient: number;
  #active = 0;
  readonly #byClient = new Map<string, number>();

  constructor(max: number, perClient: number) {
    if (!(max >= 1) || !(perClient >= 1)) throw new RangeError('max and perClient must be at least 1');
    this.max = max;
    this.perClient = Math.min(perClient, max);
  }

  /** Runs `fn` if `client` and the whole have a free slot; null when either is full. */
  async run<T>(client: string, fn: () => Promise<T>): Promise<T | null> {
    const mine = this.#byClient.get(client) ?? 0;
    if (this.#active >= this.max || mine >= this.perClient) return null;
    this.#active++;
    this.#byClient.set(client, mine + 1);
    try {
      return await fn();
    } finally {
      this.#active--;
      const left = (this.#byClient.get(client) ?? 1) - 1;
      if (left <= 0) this.#byClient.delete(client);
      else this.#byClient.set(client, left);
    }
  }
}

/** Answers kept for a while by key; concurrent lookups of one key share one computation. */
export class TtlCache<T> {
  readonly #ttlMs: number;
  readonly #size: number;
  readonly #now: () => number;
  readonly #kept = new Map<string, { readonly at: number; readonly value: T }>();
  readonly #inFlight = new Map<string, Promise<T | null>>();

  constructor(opts: { readonly ttlMs: number; readonly size: number; readonly now?: () => number }) {
    this.#ttlMs = opts.ttlMs;
    this.#size = opts.size;
    this.#now = opts.now ?? Date.now;
  }

  /** The kept answer for `key`, or `compute`'s; a null answer (busy) or a throw is not kept. */
  async get(key: string, compute: () => Promise<T | null>): Promise<T | null> {
    if (this.#ttlMs <= 0 || this.#size <= 0) return compute();
    const now = this.#now();
    for (const [k, v] of this.#kept) {
      if (now - v.at < this.#ttlMs) break;
      this.#kept.delete(k);
    }
    const hit = this.#kept.get(key);
    if (hit !== undefined) return hit.value;
    const pending = this.#inFlight.get(key);
    if (pending !== undefined) return pending;
    const run = compute();
    this.#inFlight.set(key, run);
    try {
      const value = await run;
      if (value !== null) {
        this.#kept.delete(key);
        this.#kept.set(key, { at: this.#now(), value });
        for (const k of this.#kept.keys()) {
          if (this.#kept.size <= this.#size) break;
          this.#kept.delete(k);
        }
      }
      return value;
    } finally {
      this.#inFlight.delete(key);
    }
  }

  /** Answers kept now. */
  get size(): number {
    return this.#kept.size;
  }
}

/** A stable key for what a check of `token` reads from the registry. */
function agentKey(agent: AgentView | null | undefined): string {
  if (agent === undefined) return '-';
  return createHash('sha256')
    .update(JSON.stringify(agent, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)))
    .digest('hex');
}

export interface FreeChecksOptions extends SubjectDeps {
  readonly hosted: HostedBadgeCheck | null;
  /** Checks running at once in all. */
  readonly max: number;
  /** Checks running at once per client. */
  readonly perClient: number;
  /** How long an answer is kept, ms (default 60 000; 0 keeps none). */
  readonly cacheTtlMs?: number;
  /** Answers kept at most (default 512). */
  readonly cacheSize?: number;
  readonly now?: () => number;
}

/** The free lint and recheck, admitted per client and cached (see the module comment). */
export class FreeChecks {
  readonly #deps: SubjectDeps;
  readonly #hosted: HostedBadgeCheck | null;
  readonly #limiter: ClientLimiter;
  /** A2A lints: their own `max` slots, one client (the A2A endpoint admits each caller). */
  readonly #a2a: ClientLimiter;
  readonly #lints: TtlCache<LintReport>;
  readonly #rechecks: TtlCache<RecheckResult>;

  constructor(opts: FreeChecksOptions) {
    this.#deps = { chain: opts.chain, fetchCard: opts.fetchCard };
    this.#hosted = opts.hosted;
    this.#limiter = new ClientLimiter(opts.max, opts.perClient);
    this.#a2a = new ClientLimiter(opts.max, opts.max);
    const cache = { ttlMs: opts.cacheTtlMs ?? 60_000, size: opts.cacheSize ?? 512, ...(opts.now === undefined ? {} : { now: opts.now }) };
    this.#lints = new TtlCache(cache);
    this.#rechecks = new TtlCache(cache);
  }

  /** Runs `fn` in a slot of `client`'s; null when there is none. */
  #run<T>(client: FreeClient, fn: () => Promise<T>): Promise<T | null> {
    return client === A2A_CLIENT ? this.#a2a.run('a2a', fn) : this.#limiter.run(client, fn);
  }

  /** The lint of `req` for `client`; null when the free checks are busy for it. Chain failures throw. */
  async lint(client: FreeClient, req: LintRequest): Promise<LintReport | null> {
    const token = req.token === undefined ? undefined : BigInt(req.token);
    const read: { readonly agent?: AgentView | null } | null =
      token === undefined ? {} : await this.#run(client, async () => ({ agent: await readAgent(this.#deps.chain, token) }));
    if (read === null) return null;
    const card = req.card === undefined ? '-' : createHash('sha256').update(inlineBytes(req.card)).digest('hex');
    const key = `${req.token ?? '-'}:${agentKey(read.agent)}:${card}`;
    return this.#lints.get(key, () => this.#run(client, async () => lintSubject(await resolveSubject(req, this.#deps, read))));
  }

  /** The recheck of `token` for `client`; null when the free checks are busy for it. Chain failures throw. */
  async recheck(client: FreeClient, token: bigint): Promise<RecheckResult | null> {
    const read = await this.#run(client, async () => ({ agent: await readAgent(this.#deps.chain, token) }));
    if (read === null) return null;
    const key = `${token}:${agentKey(read.agent)}`;
    return this.#rechecks.get(key, () => this.#run(client, () => recheck(token, { ...this.#deps, hosted: this.#hosted }, read.agent)));
  }
}
