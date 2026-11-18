/**
 * IP address classification for the SSRF guard. Only globally routable unicast addresses are
 * allowed; everything in the IANA special-purpose registries that is not globally reachable is
 * blocked (private, loopback, link-local, multicast, CGNAT, unspecified, documentation, benchmarking,
 * reserved), for IPv4 and IPv6. IPv4-mapped (`::ffff:a.b.c.d`) and NAT64 (`64:ff9b::/96`) addresses
 * are judged by the IPv4 address they embed.
 */

export type BlockReason =
  | 'invalid'
  | 'unspecified'
  | 'loopback'
  | 'private'
  | 'cgnat'
  | 'link-local'
  | 'multicast'
  | 'broadcast'
  | 'documentation'
  | 'benchmarking'
  | 'reserved';

export interface IpClass {
  readonly version: 4 | 6 | null;
  readonly allowed: boolean;
  /** Why the address is blocked; `undefined` when allowed. */
  readonly reason: BlockReason | undefined;
  /** Set when an IPv6 address was judged by an embedded IPv4 address. */
  readonly embeddedIPv4?: string;
}

/** Strict dotted-quad IPv4 (no leading zeros, no shorthand). */
export function parseIPv4(s: string): Uint8Array | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const p = parts[i] as string;
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    out[i] = v;
  }
  return out;
}

/** IPv6 in any RFC 4291 text form (`::` compression, embedded dotted IPv4 tail). Zone ids are rejected. */
export function parseIPv6(input: string): Uint8Array | null {
  let s = input;
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (s.length === 0 || s.length > 45 || s.includes('%')) return null;
  const words: number[] = [];
  let tail: number[] = [];
  let compressed = false;
  const dbl = s.indexOf('::');
  if (dbl !== -1) {
    if (s.indexOf('::', dbl + 1) !== -1) return null;
    compressed = true;
  }
  const parseGroups = (part: string, allowV4Tail: boolean): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i] as string;
      if (allowV4Tail && i === groups.length - 1 && g.includes('.')) {
        const v4 = parseIPv4(g);
        if (!v4) return null;
        out.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  if (compressed) {
    const head = parseGroups(s.slice(0, dbl), false);
    const rest = parseGroups(s.slice(dbl + 2), true);
    if (!head || !rest) return null;
    if (head.length + rest.length > 7) return null;
    words.push(...head);
    tail = rest;
    while (words.length + tail.length < 8) words.push(0);
    words.push(...tail);
  } else {
    const all = parseGroups(s, true);
    if (!all || all.length !== 8) return null;
    words.push(...all);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    out[2 * i] = (words[i] as number) >> 8;
    out[2 * i + 1] = (words[i] as number) & 0xff;
  }
  return out;
}

function inPrefix(addr: Uint8Array, prefix: readonly number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if (((addr[byte] as number) & mask) !== (((prefix[byte] ?? 0) as number) & mask)) return false;
  }
  return true;
}

const V4_BLOCKS: readonly (readonly [readonly number[], number, BlockReason])[] = [
  [[0, 0, 0, 0], 8, 'unspecified'], // "this network"
  [[10, 0, 0, 0], 8, 'private'],
  [[100, 64, 0, 0], 10, 'cgnat'],
  [[127, 0, 0, 0], 8, 'loopback'],
  [[169, 254, 0, 0], 16, 'link-local'],
  [[172, 16, 0, 0], 12, 'private'],
  [[192, 0, 0, 0], 24, 'reserved'], // IETF protocol assignments
  [[192, 0, 2, 0], 24, 'documentation'],
  [[192, 88, 99, 0], 24, 'reserved'], // deprecated 6to4 relay anycast
  [[192, 168, 0, 0], 16, 'private'],
  [[198, 18, 0, 0], 15, 'benchmarking'],
  [[198, 51, 100, 0], 24, 'documentation'],
  [[203, 0, 113, 0], 24, 'documentation'],
  [[224, 0, 0, 0], 4, 'multicast'],
  [[255, 255, 255, 255], 32, 'broadcast'],
  [[240, 0, 0, 0], 4, 'reserved'],
];

export function classifyIPv4Bytes(a: Uint8Array): IpClass {
  for (const [prefix, bits, reason] of V4_BLOCKS) {
    if (inPrefix(a, prefix, bits)) return { version: 4, allowed: false, reason };
  }
  return { version: 4, allowed: true, reason: undefined };
}

function words(a: Uint8Array): number[] {
  const w: number[] = [];
  for (let i = 0; i < 8; i++) w.push(((a[2 * i] as number) << 8) | (a[2 * i + 1] as number));
  return w;
}

/** Judge an IPv6 address by the IPv4 address in its last 32 bits. */
function embedded(a: Uint8Array): IpClass {
  const v4 = a.slice(12, 16);
  const inner = classifyIPv4Bytes(v4);
  const embeddedIPv4 = `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`;
  return { version: 6, allowed: inner.allowed, reason: inner.reason, embeddedIPv4 };
}

export function classifyIPv6Bytes(a: Uint8Array): IpClass {
  const w = words(a);
  const block = (reason: BlockReason): IpClass => ({ version: 6, allowed: false, reason });
  const zeroUpTo = (n: number) => w.slice(0, n).every((x) => x === 0);
  if (zeroUpTo(8)) return block('unspecified'); // ::/128
  if (zeroUpTo(7) && w[7] === 1) return block('loopback'); // ::1/128
  if (zeroUpTo(5) && w[5] === 0xffff) return embedded(a); // ::ffff:0:0/96 IPv4-mapped
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return embedded(a); // 64:ff9b::/96 NAT64
  const first = w[0] as number;
  if ((first & 0xff00) === 0xff00) return block('multicast'); // ff00::/8
  if ((first & 0xffc0) === 0xfe80) return block('link-local'); // fe80::/10
  if ((first & 0xffc0) === 0xfec0) return block('private'); // fec0::/10 (deprecated site-local)
  if ((first & 0xfe00) === 0xfc00) return block('private'); // fc00::/7 unique local
  if ((first & 0xe000) !== 0x2000) return block('reserved'); // outside 2000::/3 global unicast
  if (first === 0x2001 && w[1] === 0x0db8) return block('documentation'); // 2001:db8::/32
  if (first === 0x2001 && ((w[1] as number) & 0xfe00) === 0) return block('reserved'); // 2001::/23 (incl. Teredo)
  if (first === 0x2002) return block('reserved'); // 6to4 (deprecated, embeds IPv4)
  if ((first & 0xfff0) === 0x3ff0) return block('documentation'); // 3fff::/20
  return { version: 6, allowed: true, reason: undefined };
}

/** Classify an IP address string (IPv4, IPv6, or bracketed IPv6). Unparseable input is blocked. */
export function classifyIp(address: string): IpClass {
  const v4 = parseIPv4(address);
  if (v4) return classifyIPv4Bytes(v4);
  const v6 = parseIPv6(address);
  if (v6) return classifyIPv6Bytes(v6);
  return { version: null, allowed: false, reason: 'invalid' };
}

export function isPublicIp(address: string): boolean {
  return classifyIp(address).allowed;
}

/** True when `s` is an IP literal (IPv4 dotted quad, or IPv6 with or without brackets). */
export function isIpLiteral(s: string): boolean {
  return parseIPv4(s) !== null || parseIPv6(s) !== null;
}

/**
 * Canonical key for comparing two address strings: IPv4 dotted quad (IPv4-mapped IPv6 collapses to
 * its IPv4), otherwise 32 lowercase hex digits. `null` for unparseable input.
 */
export function ipKey(address: string): string | null {
  const v4 = parseIPv4(address);
  if (v4) return v4.join('.');
  const v6 = parseIPv6(address);
  if (!v6) return null;
  const w = words(v6);
  if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) return Array.from(v6.slice(12)).join('.');
  return Array.from(v6, (b) => b.toString(16).padStart(2, '0')).join('');
}
