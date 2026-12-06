/**
 * The client a request comes from, for tab-gate's per-client limits (the handshake's per-source
 * bucket and the bucket of refused paid, status and close requests). By deployment (`TRUST_PROXY`):
 *
 * - `railway`: behind Railway's public edge, which sets `X-Real-IP` to the client's address and
 *   replaces any copy the client sent, while its `X-Forwarded-For` handling varies (sometimes
 *   appended, sometimes stripped; the client entry is the leftmost when present). An agent's edge in
 *   front of the gate forwards both headers as Railway set them. So `X-Real-IP` first, then the
 *   leftmost `X-Forwarded-For` entry.
 * - `caddy`: behind a proxy that appends the address it saw to `X-Forwarded-For` (the self-hosted
 *   Caddy front, a local edge): the last entry.
 * - `none`: no proxy; the socket's peer.
 *
 * Each falls back to the socket's peer. An IPv6 client is keyed on its /64 (one host or one
 * customer line gets a whole /64), and an IPv4-mapped IPv6 address is its IPv4 address.
 */
import { isIP } from 'node:net';
import { nodeSocketSource } from '@opentab/handshake';
import type { Context } from 'hono';

export type ProxyMode = 'none' | 'caddy' | 'railway';

/** Variables Railway sets in every service it runs. */
export const RAILWAY_MARKERS: readonly string[] = ['RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'RAILWAY_ENVIRONMENT_ID'];

/**
 * `TRUST_PROXY` as a mode: `0`/`none`, `caddy` or `railway`. `1`, the older spelling, is `railway`
 * when Railway runs the process (one of {@link RAILWAY_MARKERS} is set) and `caddy` otherwise.
 */
export function proxyModeOf(value: '0' | '1' | 'none' | 'caddy' | 'railway', env: Readonly<Record<string, string | undefined>>): ProxyMode {
  if (value === '0' || value === 'none') return 'none';
  if (value !== '1') return value;
  return RAILWAY_MARKERS.some((k) => (env[k] ?? '').trim() !== '') ? 'railway' : 'caddy';
}

/** Longest raw value kept as a key when it is not an IP address. */
const MAX_RAW_LENGTH = 64;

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
  let a = raw.trim().replace(/^"|"$/g, '');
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

/**
 * The limit key of one address: an IPv4 address as it is, an IPv6 address as its /64
 * (`2001:db8:1:2::/64`), an IPv4-mapped IPv6 address as its IPv4 address; null when `raw` is not an
 * IP address. Accepts `[v6]:port`, `v4:port` and a zone suffix.
 */
export function addressKey(raw: string | undefined): string | null {
  const bare = raw === undefined ? null : bareAddress(raw);
  if (bare === null) return null;
  if (bare.family === 4) return bare.address;
  const g = ipv6Groups(bare.address);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const [hi = 0, lo = 0] = g.slice(6);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
}

/** What {@link clientKeyFrom} reads of a request. */
export interface ClientHeaders {
  readonly realIp: string | undefined;
  readonly forwardedFor: string | undefined;
  /** The socket's peer address, when the server exposes it. */
  readonly socket: string | undefined;
}

/** The per-client key of a request under `mode`; `unknown` when nothing names a client. */
export function clientKeyFrom(h: ClientHeaders, mode: ProxyMode): string {
  const entries = (h.forwardedFor ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '');
  let key: string | null = null;
  if (mode === 'railway') key = addressKey(h.realIp) ?? addressKey(entries[0]);
  else if (mode === 'caddy') key = addressKey(entries.at(-1));
  if (key !== null) return key;
  const socket = h.socket === undefined || h.socket === 'unknown' ? undefined : h.socket;
  return addressKey(socket) ?? (socket === undefined ? 'unknown' : socket.slice(0, MAX_RAW_LENGTH));
}

/** The per-client key of a Hono request under `mode` (the socket's peer from `@hono/node-server`). */
export function clientSource(mode: ProxyMode): (c: Context) => string {
  return (c) => clientKeyFrom({ realIp: c.req.header('x-real-ip'), forwardedFor: c.req.header('x-forwarded-for'), socket: nodeSocketSource(c) }, mode);
}
