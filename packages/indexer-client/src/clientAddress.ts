/**
 * Which client a request comes from, for per-client limits (the indexer and the Bureau share this
 * rule). Browser-safe: no Node APIs.
 *
 * - `railway`: behind Railway's public edge, which sets `X-Real-IP` to the client's address and
 *   replaces any copy the client sent. Its handling of `X-Forwarded-For` varies (sometimes appended,
 *   sometimes stripped), so the key is `X-Real-IP`, else the leftmost `X-Forwarded-For` entry. A
 *   request with neither came over Railway's private network from another service (the edge always
 *   sets `X-Real-IP`), so public clients cannot claim that class. A service that calls on behalf of a
 *   public client (the Bureau) passes the client's address on in `X-Forwarded-For`.
 * - `last-hop`: behind a proxy that sets `X-Forwarded-For` itself (Caddy's `header_up
 *   X-Forwarded-For {remote_host}`): the last entry, else the socket address.
 * - `off`: the socket address.
 *
 * Public IPv6 clients are keyed on their /64, so one host cannot spread over its own subnet. A caller
 * over the private network is keyed on its whole address (`private:<address>`): the services there
 * may share one /64, and each should have a window of its own.
 */

export type ProxyMode = 'off' | 'last-hop' | 'railway';

export interface ClientAddress {
  /** The limit key: an IPv4 address, an IPv6 /64 (`2001:db8:1:2::/64`), `private:<whole address>`, or the raw value (at most 64 characters) when it is not an IP address. */
  readonly key: string;
  /** The client's IP address (canonical text), to pass on in `X-Forwarded-For`; null for a private-network caller or a value that is not an IP address. */
  readonly address: string | null;
  /** `private`: a call over Railway's private network (`railway` mode only). */
  readonly network: 'public' | 'private';
}

/** Reads one request header (null or undefined when absent). */
export type HeaderLookup = (name: string) => string | null | undefined;

const MAX_RAW = 64;

function parseIpv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (m === null) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

/** The eight 16-bit groups of an IPv6 address, or null. */
function parseIpv6(text: string): number[] | null {
  let s = text.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(':');
  if (lastColon < 0) return null;
  const end = s.slice(lastColon + 1);
  if (end.includes('.')) {
    // An embedded IPv4 address (`::ffff:1.2.3.4`) is the last two groups.
    const v4 = parseIpv4(end);
    if (v4 === null) return null;
    const [a, b, c, d] = v4 as [number, number, number, number];
    s = `${s.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  if (!/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (t: string): number[] => (t === '' ? [] : t.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN)));
  const head = groups(halves[0] as string);
  const tail = halves.length === 2 ? groups(halves[1] as string) : [];
  if ([...head, ...tail].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/** Strips `[v6]:port`, `[v6]` and `v4:port` forms. */
function bare(value: string): string {
  const v = value.trim().replace(/^"|"$/g, '');
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(v);
  if (bracket !== null) return bracket[1] as string;
  const v4port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(v);
  return v4port === null ? v : (v4port[1] as string);
}

/**
 * The canonical address and the limit key of `value`, or null when it is not an IP address.
 * IPv4-mapped IPv6 addresses (`::ffff:1.2.3.4`) count as their IPv4 address.
 */
export function normalizeAddress(value: string): { readonly address: string; readonly key: string } | null {
  const v = bare(value);
  const v4 = parseIpv4(v);
  if (v4 !== null) {
    const a = v4.join('.');
    return { address: a, key: a };
  }
  const g = parseIpv6(v);
  if (g === null) return null;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const a = [(g[6] as number) >> 8, (g[6] as number) & 255, (g[7] as number) >> 8, (g[7] as number) & 255].join('.');
    return { address: a, key: a };
  }
  const hex = g.map((x) => x.toString(16));
  return { address: hex.join(':'), key: `${hex.slice(0, 4).join(':')}::/64` };
}

function fromValue(value: string, network: 'public' | 'private'): ClientAddress {
  const n = normalizeAddress(value);
  if (n !== null) return network === 'private' ? { key: `private:${n.address}`, address: null, network } : { key: n.key, address: n.address, network };
  const raw = value.trim().slice(0, MAX_RAW) || 'unknown';
  return { key: network === 'private' ? `private:${raw}` : raw, address: null, network };
}

const entries = (v: string | null | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');

/** The client of a request with headers `header` arriving from socket address `socket`. */
export function clientAddress(header: HeaderLookup, socket: string | null | undefined, mode: ProxyMode): ClientAddress {
  const fromSocket = (network: 'public' | 'private'): ClientAddress => fromValue(socket ?? 'unknown', network);
  if (mode === 'railway') {
    const real = entries(header('x-real-ip'))[0];
    if (real !== undefined) return fromValue(real, 'public');
    const first = entries(header('x-forwarded-for'))[0];
    if (first !== undefined) return fromValue(first, 'public');
    return fromSocket('private');
  }
  if (mode === 'last-hop') {
    const last = entries(header('x-forwarded-for')).at(-1);
    if (last !== undefined) return fromValue(last, 'public');
  }
  return fromSocket('public');
}

/**
 * `TRUST_PROXY` as a mode: `railway`; `last-hop`; `true`/`1`, which is `railway` when Railway's own
 * variables are set (`RAILWAY_ENVIRONMENT_ID` or `RAILWAY_PRIVATE_DOMAIN`, which Railway sets on every
 * deployment) and `last-hop` elsewhere; `false`/`0`: `off`. Unset: `unset`.
 */
export function proxyModeOf(value: string | undefined, env: Readonly<Record<string, string | undefined>>, unset: ProxyMode): ProxyMode {
  switch (value) {
    case undefined:
    case '':
      return unset;
    case 'railway':
    case 'last-hop':
      return value;
    case 'true':
    case '1':
      return onRailway(env) ? 'railway' : 'last-hop';
    case 'false':
    case '0':
      return 'off';
    default:
      throw new RangeError('TRUST_PROXY must be railway, last-hop, true, false, 1 or 0');
  }
}

/** Whether Railway's own variables are set (see {@link proxyModeOf}). */
export function onRailway(env: Readonly<Record<string, string | undefined>>): boolean {
  return (env['RAILWAY_ENVIRONMENT_ID'] ?? '') !== '' || (env['RAILWAY_PRIVATE_DOMAIN'] ?? '') !== '';
}
