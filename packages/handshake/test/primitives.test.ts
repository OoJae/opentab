import { describe, expect, it } from 'vitest';
import { declaredUrls, isUrlDeclared, MemoryReplayStore, RateLimiter } from '../src/index.js';
import { memoize, memoizeByKey } from '../src/cache.js';

describe('MemoryReplayStore', () => {
  it('answers fresh once, then replay until expiry', () => {
    let now = 1_000;
    const store = new MemoryReplayStore({ now: () => now });
    expect(store.checkAndSet('k', 2_000)).toBe('fresh');
    expect(store.checkAndSet('k', 2_000)).toBe('replay');
    now = 2_000;
    expect(store.checkAndSet('k', 3_000)).toBe('fresh');
  });

  it('never evicts a live entry: it refuses when full', () => {
    let now = 0;
    const store = new MemoryReplayStore({ maxEntries: 2, now: () => now });
    expect(store.checkAndSet('a', 100)).toBe('fresh');
    expect(store.checkAndSet('b', 50)).toBe('fresh');
    expect(store.checkAndSet('c', 100)).toBe('full');
    expect(store.checkAndSet('a', 100)).toBe('replay');
    now = 60;
    // 'a' (first in order) is still live, so the prefix purge stops; the full sweep frees 'b'.
    expect(store.checkAndSet('c', 100)).toBe('fresh');
    expect(store.size).toBe(2);
    now = 100;
    // Both 'a' and 'c' have expired; the prefix purge drops them.
    expect(store.checkAndSet('d', 200)).toBe('fresh');
    expect(store.size).toBe(1);
  });

  it('validates its size', () => {
    expect(() => new MemoryReplayStore({ maxEntries: 0 })).toThrow(RangeError);
  });
});

describe('RateLimiter', () => {
  it('allows a burst, then refills at the configured rate', () => {
    let now = 0;
    const limiter = new RateLimiter({ capacity: 2, refillPerSecond: 1 }, () => now);
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterSec: 1 });
    expect(limiter.take('b')).toEqual({ ok: true });
    now = 1_000;
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a').ok).toBe(false);
  });

  it('reports how long to wait at slow refill rates', () => {
    const limiter = new RateLimiter({ capacity: 1, refillPerSecond: 0.1 }, () => 0);
    limiter.take('a');
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterSec: 10 });
  });

  it('takes a token given back again, never beyond the burst', () => {
    const limiter = new RateLimiter({ capacity: 1, refillPerSecond: 0.001 }, () => 0);
    expect(limiter.take('a')).toEqual({ ok: true });
    limiter.give('a');
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a').ok).toBe(false);
    limiter.give('a');
    limiter.give('a');
    expect(limiter.take('a')).toEqual({ ok: true });
    expect(limiter.take('a').ok).toBe(false);
    // A key never taken has nothing to give back.
    limiter.give('b');
    expect(limiter.take('b')).toEqual({ ok: true });
    expect(limiter.take('b').ok).toBe(false);
  });

  it('bounds the keys it tracks', () => {
    const limiter = new RateLimiter({ capacity: 1, refillPerSecond: 1, maxKeys: 2 }, () => 0);
    limiter.take('a');
    limiter.take('b');
    limiter.take('c');
    // 'a' was dropped, so it starts again with a full bucket.
    expect(limiter.take('a')).toEqual({ ok: true });
  });

  it('validates its options', () => {
    expect(() => new RateLimiter({ capacity: 0, refillPerSecond: 1 })).toThrow(RangeError);
    expect(() => new RateLimiter({ capacity: 1, refillPerSecond: 0 })).toThrow(RangeError);
    expect(() => new RateLimiter({ capacity: 1, refillPerSecond: 1, maxKeys: 0 })).toThrow(RangeError);
  });
});

describe('memoize', () => {
  it('shares one in-flight load and caches it for the TTL', async () => {
    let now = 0;
    let loads = 0;
    const get = memoize(async () => ++loads, 100, () => now);
    expect(await Promise.all([get(), get(), get()])).toEqual([1, 1, 1]);
    now = 99;
    expect(await get()).toBe(1);
    now = 100;
    expect(await get()).toBe(2);
  });

  it('never caches a failure', async () => {
    let fail = true;
    const get = memoize(async () => {
      if (fail) throw new Error('boom');
      return 'ok';
    }, 1_000);
    await expect(get()).rejects.toThrow('boom');
    fail = false;
    expect(await get()).toBe('ok');
  });

  it('memoizeByKey keeps at most maxKeys entries', async () => {
    let loads = 0;
    const get = memoizeByKey(async (k: number) => `${k}:${++loads}`, String, 1_000, 2, () => 0);
    expect(await get(1)).toBe('1:1');
    expect(await get(2)).toBe('2:2');
    expect(await get(1)).toBe('1:1');
    expect(await get(3)).toBe('3:3');
    expect(await get(1)).toBe('1:1');
    expect(await get(2)).toBe('2:4');
  });
});

describe('card URLs', () => {
  const card = {
    url: 'https://seller.example/a2a',
    supportedInterfaces: [{ url: 'https://api.seller.example/v1', protocolBinding: 'HTTP+JSON' }, 'junk', { url: 42 }],
    additionalInterfaces: [{ url: 'https://grpc.seller.example/', transport: 'GRPC' }],
    services: [{ name: 'MCP', endpoint: 'https://mcp.seller.example/mcp' }, { url: 'ftp://files.seller.example/' }],
    endpoints: [{ endpoint: 'not a url' }],
  };

  it('collects every declared http(s) URL', () => {
    expect(declaredUrls(card).map((u) => u.href)).toEqual([
      'https://seller.example/a2a',
      'https://api.seller.example/v1',
      'https://grpc.seller.example/',
      'https://mcp.seller.example/mcp',
    ]);
    expect(declaredUrls(null)).toEqual([]);
    expect(declaredUrls([card])).toEqual([]);
  });

  it('matches exact URLs and the well-known handshake path at a declared origin', () => {
    expect(isUrlDeclared('https://api.seller.example/v1', card)).toBe(true);
    expect(isUrlDeclared('https://api.seller.example/.well-known/ccd-tab/handshake', card)).toBe(true);
    expect(isUrlDeclared('https://seller.example/.well-known/ccd-tab/handshake', card)).toBe(true);
    expect(isUrlDeclared('https://api.seller.example/v2', card)).toBe(false);
    expect(isUrlDeclared('https://clone.example/.well-known/ccd-tab/handshake', card)).toBe(false);
    expect(isUrlDeclared('http://seller.example/.well-known/ccd-tab/handshake', card)).toBe(false);
    expect(isUrlDeclared('https://seller.example/.well-known/ccd-tab/handshake?x', card)).toBe(false);
    expect(isUrlDeclared('https://files.seller.example/.well-known/ccd-tab/handshake', card)).toBe(false);
    expect(isUrlDeclared('not a url', card)).toBe(false);
  });

  it('reads the handshake URL of the ccd-tab/v1 extension, at any origin', () => {
    const gateElsewhere = {
      url: 'https://agent.seller.example/a2a',
      capabilities: {
        extensions: [
          { uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1', params: { handshakeUrl: 'https://badge.example/.well-known/ccd-tab/handshake' } },
          { uri: 'urn:ccd-tab:v1', params: { handshakeUrl: 'https://api.seller.example/.well-known/ccd-tab/handshake', termsUrl: 'https://terms.example/' } },
        ],
      },
    };
    expect(isUrlDeclared('https://api.seller.example/.well-known/ccd-tab/handshake', gateElsewhere)).toBe(true);
    // Only the ccd-tab/v1 extension's handshakeUrl counts.
    expect(isUrlDeclared('https://badge.example/.well-known/ccd-tab/handshake', gateElsewhere)).toBe(false);
    expect(isUrlDeclared('https://terms.example/.well-known/ccd-tab/handshake', gateElsewhere)).toBe(false);
    expect(isUrlDeclared('https://api.seller.example/.well-known/ccd-tab/handshake', { capabilities: { extensions: [{ uri: 'urn:ccd-tab:v1', params: 'junk' }] } })).toBe(false);
  });

  it('reads at most 64 entries per list', () => {
    const many = { services: [...Array.from({ length: 64 }, () => ({ endpoint: 'https://a.example/' })), { endpoint: 'https://late.example/' }] };
    expect(isUrlDeclared('https://late.example/', many)).toBe(false);
  });
});
