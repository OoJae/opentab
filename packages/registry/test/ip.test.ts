import { isIP } from 'node:net';
import { describe, expect, it } from 'vitest';
import { classifyIp, ipKey, isIpLiteral, isPublicIp, parseIPv4, parseIPv6 } from '../src/index.js';

const BLOCKED: [string, string][] = [
  // IPv4
  ['0.0.0.0', 'unspecified'],
  ['0.1.2.3', 'unspecified'],
  ['10.0.0.1', 'private'],
  ['10.255.255.255', 'private'],
  ['100.64.0.1', 'cgnat'],
  ['100.127.255.254', 'cgnat'],
  ['127.0.0.1', 'loopback'],
  ['127.255.0.9', 'loopback'],
  ['169.254.169.254', 'link-local'], // cloud metadata
  ['172.16.0.1', 'private'],
  ['172.31.255.255', 'private'],
  ['192.0.0.1', 'reserved'],
  ['192.0.2.10', 'documentation'],
  ['192.88.99.1', 'reserved'],
  ['192.168.1.1', 'private'],
  ['198.18.0.1', 'benchmarking'],
  ['198.19.255.255', 'benchmarking'],
  ['198.51.100.7', 'documentation'],
  ['203.0.113.9', 'documentation'],
  ['224.0.0.1', 'multicast'],
  ['239.255.255.250', 'multicast'],
  ['240.0.0.1', 'reserved'],
  ['255.255.255.255', 'broadcast'],
  // IPv6
  ['::', 'unspecified'],
  ['::1', 'loopback'],
  ['[::1]', 'loopback'],
  ['0:0:0:0:0:0:0:1', 'loopback'],
  ['fe80::1', 'link-local'],
  ['febf::1', 'link-local'],
  ['fec0::1', 'private'],
  ['fc00::1', 'private'],
  ['fd12:3456:789a::1', 'private'],
  ['ff02::1', 'multicast'],
  ['ff0e::1', 'multicast'],
  ['2001:db8::1', 'documentation'],
  ['3fff::1', 'documentation'],
  ['2001::1', 'reserved'], // Teredo
  ['2001:2::1', 'reserved'], // benchmarking
  ['2002:7f00:1::1', 'reserved'], // 6to4
  ['100::1', 'reserved'], // discard-only
  ['64:ff9b:1::1', 'reserved'], // local-use NAT64
  ['::a00:1', 'reserved'], // deprecated IPv4-compatible
  ['::ffff:0:7f00:1', 'reserved'], // IPv4-translated
  ['5f00::1', 'reserved'], // SRv6, outside 2000::/3
  // IPv4-mapped and NAT64 forms of blocked IPv4 addresses
  ['::ffff:127.0.0.1', 'loopback'],
  ['::ffff:7f00:1', 'loopback'],
  ['[::ffff:7f00:1]', 'loopback'],
  ['::ffff:10.1.2.3', 'private'],
  ['::ffff:a9fe:a9fe', 'link-local'],
  ['::ffff:100.64.0.1', 'cgnat'],
  ['::ffff:0.0.0.0', 'unspecified'],
  ['0:0:0:0:0:ffff:c0a8:101', 'private'],
  ['64:ff9b::7f00:1', 'loopback'],
  ['64:ff9b::192.168.0.1', 'private'],
  // Not IP addresses at all
  ['fe80::1%en0', 'invalid'],
  ['localhost', 'invalid'],
  ['1.2.3', 'invalid'],
  ['1.2.3.4.5', 'invalid'],
  ['01.2.3.4', 'invalid'],
  ['0x7f.0.0.1', 'invalid'],
  ['2130706433', 'invalid'],
  ['256.1.1.1', 'invalid'],
  ['1::2::3', 'invalid'],
  ['1:2:3:4:5:6:7:8:9', 'invalid'],
  ['', 'invalid'],
];

const ALLOWED = [
  '1.1.1.1',
  '8.8.8.8',
  '93.184.216.34',
  '100.63.255.255', // just below CGNAT
  '100.128.0.0', // just above CGNAT
  '172.15.255.255',
  '172.32.0.0',
  '192.169.0.1',
  '198.20.0.1',
  '223.255.255.255',
  '2606:4700:4700::1111',
  '2a00:1450:4001:80b::200e',
  '2001:4860:4860::8888',
  '::ffff:8.8.8.8',
  '64:ff9b::808:808',
];

describe('IP classification', () => {
  it.each(BLOCKED)('blocks %s (%s)', (addr, reason) => {
    const c = classifyIp(addr);
    expect(c.allowed).toBe(false);
    expect(c.reason).toBe(reason);
  });

  it.each(ALLOWED.map((a) => [a]))('allows %s', (addr) => {
    expect(isPublicIp(addr)).toBe(true);
  });

  it('agrees with node:net on what is an IP literal', () => {
    for (const s of ['1.2.3.4', '::', '::ffff:1.2.3.4', 'fe80::1', '1:2:3:4:5:6:7:8', '::1:2:3:4:5:6:7', '1:2:3:4:5:6:7::']) {
      expect(isIP(s), s).not.toBe(0);
      expect(isIpLiteral(s), s).toBe(true);
    }
    for (const s of ['1.2.3', '01.2.3.4', '1::2::3', ':1', '1:', 'g::1', '1.2.3.4::']) {
      expect(isIP(s), s).toBe(0);
      expect(isIpLiteral(s), s).toBe(false);
    }
  });

  it('parses and keys addresses canonically', () => {
    expect(parseIPv4('10.0.0.1')).toEqual(Uint8Array.of(10, 0, 0, 1));
    expect(parseIPv6('::ffff:1.2.3.4')).toEqual(parseIPv6('::ffff:102:304'));
    expect(ipKey('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(ipKey('[2001:db8::1]')).toBe(ipKey('2001:0db8:0000:0000:0000:0000:0000:0001'));
    expect(ipKey('nope')).toBeNull();
    expect(classifyIp('::ffff:7f00:1').embeddedIPv4).toBe('127.0.0.1');
  });
});
