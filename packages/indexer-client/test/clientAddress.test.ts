import { describe, expect, it } from 'vitest';
import { clientAddress, normalizeAddress, proxyModeOf } from '../src/index.js';

const headers =
  (h: Record<string, string>) =>
  (name: string): string | undefined =>
    h[name];

describe('normalizeAddress', () => {
  it('keys IPv4 on the address and IPv6 on its /64', () => {
    expect(normalizeAddress('203.0.113.7')).toEqual({ address: '203.0.113.7', key: '203.0.113.7' });
    expect(normalizeAddress('203.0.113.7:5123')).toEqual({ address: '203.0.113.7', key: '203.0.113.7' });
    expect(normalizeAddress('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toEqual({ address: '2001:db8:1:2:aaaa:bbbb:cccc:dddd', key: '2001:db8:1:2::/64' });
    // Two hosts of one /64 share a key; another /64 does not.
    expect(normalizeAddress('2001:DB8:1:2::1')?.key).toBe(normalizeAddress('[2001:db8:1:2:ffff::9]:443')?.key);
    expect(normalizeAddress('2001:db8:1:3::1')?.key).toBe('2001:db8:1:3::/64');
    expect(normalizeAddress('::1')).toEqual({ address: '0:0:0:0:0:0:0:1', key: '0:0:0:0::/64' });
    expect(normalizeAddress('fe80::1%eth0')?.key).toBe('fe80:0:0:0::/64');
  });

  it('reads IPv4-mapped IPv6 as IPv4', () => {
    expect(normalizeAddress('::ffff:198.51.100.4')).toEqual({ address: '198.51.100.4', key: '198.51.100.4' });
    expect(normalizeAddress('::ffff:c633:6404')).toEqual({ address: '198.51.100.4', key: '198.51.100.4' });
  });

  it('refuses what is not an IP address', () => {
    for (const bad of ['', 'unknown', '1.2.3', '256.1.1.1', '1.2.3.4.5', '1:2:3:4:5:6:7', '1::2::3', ':1', '12345::', 'g::1', '1:2:3:4:5:6:7:8:9']) {
      expect(normalizeAddress(bad), bad).toBeNull();
    }
  });
});

describe('clientAddress', () => {
  it('railway: X-Real-IP, which the edge sets, wins over a client-sent X-Forwarded-For', () => {
    const c = clientAddress(headers({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1, 10.0.0.2' }), '10.250.0.3', 'railway');
    expect(c).toEqual({ key: '203.0.113.7', address: '203.0.113.7', network: 'public' });
  });

  it('railway: without X-Real-IP the leftmost X-Forwarded-For entry (a service passing its client on)', () => {
    expect(clientAddress(headers({ 'x-forwarded-for': '198.51.100.1, 10.0.0.2' }), 'fd12::5', 'railway')).toEqual({
      key: '198.51.100.1',
      address: '198.51.100.1',
      network: 'public',
    });
  });

  it('railway: neither header means a call over the private network, keyed on the caller’s whole address', () => {
    expect(clientAddress(headers({}), 'fd12:3456:789a:1::5', 'railway')).toEqual({ key: 'private:fd12:3456:789a:1:0:0:0:5', address: null, network: 'private' });
    // Services on the private network may share a /64: each still has a key of its own.
    expect(clientAddress(headers({}), 'fd12:3456:789a:1::6', 'railway').key).toBe('private:fd12:3456:789a:1:0:0:0:6');
    expect(clientAddress(headers({}), '::ffff:10.0.0.7', 'railway').key).toBe('private:10.0.0.7');
    // A public client cannot claim the private class: the edge always sets X-Real-IP.
    expect(clientAddress(headers({ 'x-real-ip': '203.0.113.7' }), 'fd12::5', 'railway').network).toBe('public');
  });

  it('last-hop (behind Caddy) keeps the last X-Forwarded-For entry, else the socket', () => {
    expect(clientAddress(headers({ 'x-forwarded-for': '10.0.0.1, 1.1.1.1' }), '172.18.0.4', 'last-hop').key).toBe('1.1.1.1');
    expect(clientAddress(headers({ 'x-real-ip': '9.9.9.9' }), '172.18.0.4', 'last-hop').key).toBe('172.18.0.4');
  });

  it('off ignores every header', () => {
    expect(clientAddress(headers({ 'x-forwarded-for': '1.1.1.1', 'x-real-ip': '2.2.2.2' }), '::ffff:127.0.0.1', 'off')).toEqual({
      key: '127.0.0.1',
      address: '127.0.0.1',
      network: 'public',
    });
    expect(clientAddress(headers({}), undefined, 'off')).toEqual({ key: 'unknown', address: null, network: 'public' });
  });

  it('bounds a value that is not an address', () => {
    const c = clientAddress(headers({ 'x-real-ip': 'x'.repeat(500) }), null, 'railway');
    expect(c.key).toHaveLength(64);
    expect(c.address).toBeNull();
  });
});

describe('proxyModeOf', () => {
  it('maps TRUST_PROXY, reading true as railway only on Railway', () => {
    const railway = { RAILWAY_ENVIRONMENT_ID: 'e1' };
    expect(proxyModeOf('true', railway, 'off')).toBe('railway');
    expect(proxyModeOf('1', { RAILWAY_PRIVATE_DOMAIN: 'indexer.railway.internal' }, 'off')).toBe('railway');
    expect(proxyModeOf('true', {}, 'off')).toBe('last-hop');
    expect(proxyModeOf('last-hop', railway, 'off')).toBe('last-hop');
    expect(proxyModeOf('railway', {}, 'off')).toBe('railway');
    expect(proxyModeOf('false', railway, 'railway')).toBe('off');
    expect(proxyModeOf(undefined, railway, 'railway')).toBe('railway');
    expect(proxyModeOf('', {}, 'off')).toBe('off');
    expect(() => proxyModeOf('yes', {}, 'off')).toThrow(RangeError);
  });
});
