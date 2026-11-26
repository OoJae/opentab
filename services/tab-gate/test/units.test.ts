import { describe, expect, it } from 'vitest';
import { DEFAULT_HANDSHAKE, loadEnv, maxPrice, parsePrices, priceOf, upstreamUrl } from '../src/index.js';
import { PRICES } from './helpers.js';

describe('price table', () => {
  const rules = parsePrices(PRICES);

  it('matches the first rule by method and exact path or prefix', () => {
    expect(priceOf(rules, 'GET', '/v1/quote')).toBe(1_000n);
    expect(priceOf(rules, 'get', '/v1/quote')).toBe(1_000n);
    expect(priceOf(rules, 'POST', '/v1/anything/deeper')).toBe(5_000n);
    expect(priceOf(rules, 'GET', '/v1/quote/x')).toBeNull();
    expect(priceOf(rules, 'PUT', '/v1/x')).toBeNull();
    expect(priceOf(parsePrices('{"/x": "7"}'), 'DELETE', '/x')).toBe(7n);
    expect(maxPrice(rules)).toBe(5_000n);
  });

  it.each([
    ['not JSON', '{'],
    ['an empty table', '{}'],
    ['a number price', '{"/x": 1}'],
    ['a zero price', '{"/x": "0"}'],
    ['a price above u64', '{"/x": "18446744073709551616"}'],
    ['a relative path', '{"x": "1"}'],
    ['a lowercase method', '{"get /x": "1"}'],
    ['a star inside the path', '{"/a*/b": "1"}'],
  ])('refuses %s', (_name, json) => {
    expect(() => parsePrices(json)).toThrow();
  });
});

describe('upstream URL', () => {
  it('appends the request path and query to the upstream base path', () => {
    expect(upstreamUrl(new URL('https://u.example/base/'), '/v1/a?x=1&y=2').toString()).toBe('https://u.example/base/v1/a?x=1&y=2');
    expect(upstreamUrl(new URL('http://127.0.0.1:9000'), '/v1/a').toString()).toBe('http://127.0.0.1:9000/v1/a');
  });
});

describe('environment', () => {
  const BASE = {
    PUBLIC_URL: 'https://api.seller.example/ignored',
    UPSTREAM_URL: 'http://upstream:8080',
    SELLER_TOKEN: '77',
    BUREAU: '<5150,0>',
    PRICES,
    FACILITATOR_URL: 'https://fac.example',
  };

  it('applies defaults', () => {
    const env = loadEnv(BASE);
    expect(env).toMatchObject({
      host: '0.0.0.0',
      port: 8403,
      publicUrl: 'https://api.seller.example',
      sellerToken: 77n,
      bureau: { index: 5150n, subindex: 0n },
      mode: 'full',
      keydSocket: null,
      keydSellerKey: 'seller',
      storePath: '/data/tab-gate.sqlite',
      payTo: null,
      exactPriceMicroCcd: null,
      reportIntervalMs: 30_000,
    });
    expect(env.prices).toHaveLength(2);
    expect(loadEnv({ ...BASE, EXACT_PRICE_MICROCCD: '19000000', KEYD_SOCKET: '' }).exactPriceMicroCcd).toBe(19_000_000n);
  });

  it.each([
    [{ PUBLIC_URL: undefined }],
    [{ UPSTREAM_URL: 'ftp://x' }],
    [{ SELLER_TOKEN: '-1' }],
    [{ BUREAU: 'nope' }],
    [{ PRICES: '{"x":"1"}' }],
    [{ MODE: 'proxy' }],
    [{ MODE: 'passthrough' }],
    [{ MODE: 'passthrough', PASSTHROUGH_SECRET_FILE: '/s', EXACT_PRICE_MICROCCD: '1' }],
    [{ PAY_TO: 'not-an-address' }],
    [{ KEYD_SELLER_KEY: 'Bad Key' }],
  ])('refuses %j', (over) => {
    expect(() => loadEnv({ ...BASE, ...over })).toThrow();
  });

  it('serves MCP tools only when MCP_TOOLS lists them over priced routes, in full mode', () => {
    const quote = {
      name: 'quote',
      description: 'A quote.',
      inputSchema: { type: 'object', properties: { i: { type: 'string' } }, required: ['i'] },
      route: { method: 'GET', path: '/v1/quote', query: ['i'] },
    };
    expect(loadEnv(BASE).mcpTools).toBeNull();
    expect(loadEnv({ ...BASE, MCP_TOOLS: JSON.stringify([quote]) }).mcpTools?.map((t) => t.name)).toEqual(['quote']);
    expect(() => loadEnv({ ...BASE, MCP_TOOLS: JSON.stringify([{ ...quote, route: { method: 'GET', path: '/v2/quote' } }]) })).toThrow();
    expect(() => loadEnv({ ...BASE, MCP_TOOLS: JSON.stringify([{ ...quote, route: { ...quote.route, path: '/v9' } }]) })).toThrow(/not in PRICES/);
    expect(() => loadEnv({ ...BASE, MODE: 'passthrough', PASSTHROUGH_SECRET_FILE: '/s', MCP_TOOLS: JSON.stringify([quote]) })).toThrow(/full/);
    expect(() => loadEnv({ ...BASE, MCP_TOOLS: '[]' })).toThrow();
  });

  it('streams finalized blocks on a client whose deadline does not cut the stream', () => {
    // The web-sdk applies a client's call deadline to server streams as well: on the 15 s read
    // client the finalized-block stream is cut every 15 s (seen live on testnet).
    const env = loadEnv(BASE);
    expect(env.grpc.timeoutMs).toBe(15_000);
    expect(env.grpcStream).toEqual({ host: 'grpc.testnet.concordium.com', port: 20000, timeoutMs: 86_400_000 });
    expect(loadEnv({ ...BASE, GRPC_HOST: 'node.example', GRPC_STREAM_TIMEOUT_MS: '3600000' }).grpcStream).toEqual({ host: 'node.example', port: 20000, timeoutMs: 3_600_000 });
    expect(() => loadEnv({ ...BASE, GRPC_STREAM_TIMEOUT_MS: '1000' })).toThrow();
  });

  it('turns every P1 handshake check and both rate limits on by default, and trusts no proxy', () => {
    expect(loadEnv(BASE).handshake).toEqual({
      badgeCheck: true,
      credentialCheck: true,
      cardCheck: true,
      perBadgeLimit: { capacity: 5, refillPerSecond: 0.1 },
      perSourceLimit: { capacity: 30, refillPerSecond: 1 },
      trustProxy: false,
      cacheTtlMs: 300_000,
    });
    expect(loadEnv(BASE).handshake).toEqual(DEFAULT_HANDSHAKE);
  });

  it('configures each handshake check, limit, the client source and the cache TTL', () => {
    const env = loadEnv({
      ...BASE,
      HANDSHAKE_BADGE_CHECK: 'off',
      HANDSHAKE_CREDENTIAL_CHECK: 'off',
      HANDSHAKE_CARD_CHECK: 'off',
      HANDSHAKE_BADGE_BURST: '0',
      HANDSHAKE_SOURCE_BURST: '100',
      HANDSHAKE_SOURCE_PER_MINUTE: '120',
      HANDSHAKE_CACHE_TTL_MS: '0',
      TRUST_PROXY: '1',
    });
    expect(env.handshake).toEqual({
      badgeCheck: false,
      credentialCheck: false,
      cardCheck: false,
      perBadgeLimit: null,
      perSourceLimit: { capacity: 100, refillPerSecond: 2 },
      trustProxy: true,
      cacheTtlMs: 0,
    });
  });

  it.each([
    [{ HANDSHAKE_BADGE_CHECK: 'no' }],
    [{ HANDSHAKE_CARD_CHECK: 'true' }],
    [{ HANDSHAKE_BADGE_BURST: '-1' }],
    [{ HANDSHAKE_SOURCE_PER_MINUTE: '0' }],
    [{ HANDSHAKE_CACHE_TTL_MS: '3600001' }],
    [{ TRUST_PROXY: 'true' }],
  ])('refuses the handshake setting %j', (over) => {
    expect(() => loadEnv({ ...BASE, ...over })).toThrow();
  });

  it('answers the handshake\'s A2A binding only at a configured A2A endpoint, in canonical form', () => {
    expect(loadEnv(BASE).handshakeA2aUrl).toBeNull();
    expect(loadEnv({ ...BASE, HANDSHAKE_A2A_URL: 'https://Meter.Example/a2a/v1' }).handshakeA2aUrl).toBe('https://meter.example/a2a/v1');
    for (const bad of ['not a url', 'ftp://meter.example/a2a', 'https://u:p@meter.example/a2a/v1', 'https://meter.example/a2a/v1#x']) {
      expect(() => loadEnv({ ...BASE, HANDSHAKE_A2A_URL: bad }), bad).toThrow();
    }
  });

  it('accepts passthrough mode with a secret file', () => {
    expect(loadEnv({ ...BASE, MODE: 'passthrough', PASSTHROUGH_SECRET_FILE: '/run/secret' })).toMatchObject({ mode: 'passthrough', passthroughSecretFile: '/run/secret' });
  });
});
