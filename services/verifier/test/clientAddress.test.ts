import { describe, expect, it } from 'vitest';
import { addressKey, clientKeyFrom, isLoopback } from '../src/clientAddress.js';

describe('addressKey', () => {
  it('keeps an IPv4 address, without a port', () => {
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey(' 203.0.113.7:51234 ')).toBe('203.0.113.7');
  });

  it('keys an IPv6 address on its /64, in any spelling', () => {
    const key = '2001:db8:1:2::/64';
    for (const a of ['2001:db8:1:2::1', '2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd', '[2001:db8:1:2::9]:443', '2001:db8:1:2::1%eth0']) {
      expect(addressKey(a)).toBe(key);
    }
    expect(addressKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
  });

  it('keys an IPv6 address on a shorter prefix when asked: every /64 of a site counts as one client', () => {
    for (const a of ['2001:db8:1:2::1', '2001:db8:1:ffff::9']) expect(addressKey(a, 48)).toBe('2001:db8:1::/48');
    expect(addressKey('2001:db8:1:2ab::1', 56)).toBe('2001:db8:1:200::/56');
    expect(addressKey('2001:db8:1:2ff::1', 56)).toBe('2001:db8:1:200::/56');
    expect(addressKey('203.0.113.7', 48)).toBe('203.0.113.7');
    expect(clientKeyFrom({ realIp: '2001:db8:7:9::1', forwardedFor: undefined, socket: undefined }, 'railway', 48)).toBe('2001:db8:7::/48');
  });

  it('reads an IPv4-mapped IPv6 address as its IPv4 address', () => {
    expect(addressKey('::ffff:198.51.100.4')).toBe('198.51.100.4');
    expect(addressKey('::ffff:c633:6404')).toBe('198.51.100.4');
  });

  it('is null for anything that is not an address', () => {
    for (const a of [undefined, '', 'unknown', 'example.org', '1.2.3', '[2001:db8::1', '300.1.1.1', '1.2.3.4:x']) expect(addressKey(a)).toBeNull();
  });
});

describe('clientKeyFrom', () => {
  const h = (realIp?: string, forwardedFor?: string, socket?: string) => ({ realIp, forwardedFor, socket });

  it('railway: X-Real-IP, then the leftmost X-Forwarded-For entry, then the socket', () => {
    expect(clientKeyFrom(h('203.0.113.1', '192.0.2.9, 100.64.0.1', '100.64.0.1'), 'railway')).toBe('203.0.113.1');
    expect(clientKeyFrom(h(undefined, '192.0.2.9, 100.64.0.1', '100.64.0.1'), 'railway')).toBe('192.0.2.9');
    expect(clientKeyFrom(h('garbage', ' 192.0.2.9 ', '100.64.0.1'), 'railway')).toBe('192.0.2.9');
    expect(clientKeyFrom(h(undefined, undefined, '100.64.0.1'), 'railway')).toBe('100.64.0.1');
  });

  it('caddy: the last X-Forwarded-For entry; X-Real-IP is not trusted', () => {
    expect(clientKeyFrom(h('8.8.8.8', '1.1.1.1, 203.0.113.9', '172.18.0.3'), 'caddy')).toBe('203.0.113.9');
    expect(clientKeyFrom(h('8.8.8.8', undefined, '172.18.0.3'), 'caddy')).toBe('172.18.0.3');
  });

  it('none: the socket only; unknown without one', () => {
    expect(clientKeyFrom(h('8.8.8.8', '1.1.1.1', '::ffff:10.0.0.5'), 'none')).toBe('10.0.0.5');
    expect(clientKeyFrom(h('8.8.8.8', '1.1.1.1', undefined), 'none')).toBe('unknown');
  });
});

describe('isLoopback', () => {
  it('is true for 127.0.0.0/8, ::1 and mapped loopback only', () => {
    for (const a of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1', '[::1]:8080']) expect(isLoopback(a)).toBe(true);
    for (const a of [undefined, '', '10.0.0.1', '::2', '::ffff:10.0.0.1', 'localhost', '2001:db8::1']) expect(isLoopback(a)).toBe(false);
  });
});
