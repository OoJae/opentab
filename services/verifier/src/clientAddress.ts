/**
 * The client address the per-client limits key on, by deployment:
 *
 * - `railway`: Railway's public edge overwrites `X-Real-IP` with the client's address (a copy the
 *   client sends is replaced), while its `X-Forwarded-For` handling varies (the client entry is the
 *   leftmost when present). So `X-Real-IP` first, then the leftmost `X-Forwarded-For` entry.
 * - `caddy`: the self-hosted Caddy front sets `X-Forwarded-For` to one entry, the client
 *   (`header_up X-Forwarded-For {remote_host}`), so its last entry.
 * - `none`: no proxy; the socket's peer.
 *
 * Each falls back to the socket's peer. An IPv6 client is keyed on its /64 (one site or one
 * customer line gets many addresses from it), or a shorter prefix where one client must not count
 * as many (verification requests key on the /48: a site is often given a /48 or a /56); an
 * IPv4-mapped IPv6 address is its IPv4 address.
 */
import { isIP } from 'node:net';

export type ProxyMode = 'none' | 'caddy' | 'railway';

/** Eight 16-bit groups of a valid IPv6 address (`isIP(a) === 6`, no zone). */
function ipv6Groups(a: string): number[] {
  const parse = (part: string): number[] => {
    if (part === '') return [];
    const out: number[] = [];
    for (const p of part.split(':')) {
      if (p.includes('.')) {
        const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = p.split('.').map(Number);
        out.push((b0 << 8) | b1, (b2 << 8) | b3);
      } else {
        out.push(Number.parseInt(p, 16));
      }
    }
    return out;
  };
  const gap = a.indexOf('::');
  if (gap < 0) return parse(a);
  const head = parse(a.slice(0, gap));
  const tail = parse(a.slice(gap + 2));
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/** `raw` without brackets, port or zone when it is an IP address, else null. */
function bareAddress(raw: string): { readonly address: string; readonly family: 4 | 6 } | null {
  let a = raw.trim();
  if (a.startsWith('[')) {
    const end = a.indexOf(']');
    if (end < 0) return null;
    a = a.slice(1, end);
  }
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const kind = isIP(a);
  if (kind === 4 || kind === 6) return { address: a.toLowerCase(), family: kind };
  const withPort = /^([0-9.]+):[0-9]{1,5}$/.exec(a);
  return withPort?.[1] !== undefined && isIP(withPort[1]) === 4 ? { address: withPort[1], family: 4 } : null;
}

/** The IPv4 address an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) carries, else null. */
function mappedIpv4(groups: readonly number[]): string | null {
  if (!groups.slice(0, 5).every((x) => x === 0) || groups[5] !== 0xffff) return null;
  const [hi = 0, lo = 0] = groups.slice(6);
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** The IPv6 prefix lengths a client may be keyed on. */
export type V6Prefix = 48 | 56 | 64;

/**
 * The rate-limit key of one address: an IPv4 address as it is, an IPv6 address as its /64 (or the
 * `v6Prefix` given), or null when `raw` is not an address. Accepts `[v6]:port`, `v4:port` and a
 * zone suffix.
 */
export function addressKey(raw: string | undefined, v6Prefix: V6Prefix = 64): string | null {
  const bare = raw === undefined ? null : bareAddress(raw);
  if (bare === null) return null;
  if (bare.family === 4) return bare.address;
  const g = ipv6Groups(bare.address);
  const v4 = mappedIpv4(g);
  if (v4 !== null) return v4;
  const groups = g.slice(0, Math.ceil(v6Prefix / 16));
  if (v6Prefix % 16 !== 0) groups[groups.length - 1] = (groups.at(-1) ?? 0) & (0xffff << (16 - (v6Prefix % 16))) & 0xffff;
  return `${groups.map((x) => x.toString(16)).join(':')}::/${v6Prefix}`;
}

export interface ClientHeaders {
  readonly realIp: string | undefined;
  readonly forwardedFor: string | undefined;
  /** The TCP peer, when the server exposes it. */
  readonly socket: string | undefined;
}

/**
 * The per-client key of a request under `mode` (an IPv6 client by its `v6Prefix`, /64 by default);
 * `unknown` when nothing names an address.
 */
export function clientKeyFrom(h: ClientHeaders, mode: ProxyMode, v6Prefix: V6Prefix = 64): string {
  const entries = h.forwardedFor === undefined ? [] : h.forwardedFor.split(',');
  let key: string | null = null;
  if (mode === 'railway') key = addressKey(h.realIp, v6Prefix) ?? addressKey(entries[0], v6Prefix);
  else if (mode === 'caddy') key = addressKey(entries.at(-1), v6Prefix);
  return key ?? addressKey(h.socket, v6Prefix) ?? 'unknown';
}

/** True for a loopback peer: 127.0.0.0/8, `::1`, or a loopback IPv4 address mapped into IPv6. */
export function isLoopback(socket: string | undefined): boolean {
  const bare = socket === undefined ? null : bareAddress(socket);
  if (bare === null) return false;
  if (bare.family === 4) return bare.address.startsWith('127.');
  const g = ipv6Groups(bare.address);
  const v4 = mappedIpv4(g);
  if (v4 !== null) return v4.startsWith('127.');
  return g.slice(0, 7).every((x) => x === 0) && g[7] === 1;
}
