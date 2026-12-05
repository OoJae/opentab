import { describe, expect, it } from 'vitest';
import { addressKey, clientKeyFrom, DEFAULT_HANDSHAKE, forwardRequest, loadEnv, maxPrice, parsePrices, priceOf, upstreamUrl } from '../src/index.js';
import { DEFAULT_LOCAL_POLICY } from '../src/config.js';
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

describe('proxy headers', () => {
  it('drops Expect, Proxy-Connection and the fields Connection names, both ways', async () => {
    let sent: Headers | undefined;
    const upstreamFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent = new Headers(init?.headers);
      // fetch refuses `expect` outright: before it was dropped, the call failed 502.
      if (sent.has('expect')) throw new TypeError('expect header not supported');
      return new Response('ok', { status: 200, headers: { connection: 'x-upstream-hop', 'x-upstream-hop': '1', 'x-kept': 'yes' } });
    }) as typeof fetch;
    const headers = new Headers({
      expect: '100-continue',
      connection: 'X-Internal, keep-alive',
      'x-internal': 'secret',
      'proxy-connection': 'keep-alive',
      'content-type': 'application/json',
    });
    const res = await forwardRequest(
      { method: 'POST', pathAndQuery: '/v1/ask', headers, body: new TextEncoder().encode('{}') },
      { upstream: new URL('https://u.internal'), fetch: upstreamFetch, timeoutMs: 1_000, passthroughSecret: null, forwardUnpaidPayment: false },
      true,
    );
    expect(res.status).toBe(200);
    for (const name of ['expect', 'connection', 'x-internal', 'proxy-connection']) expect(sent?.has(name), name).toBe(false);
    expect(sent?.get('content-type')).toBe('application/json');
    expect(res.headers.has('x-upstream-hop')).toBe(false);
    expect(res.headers.has('connection')).toBe(false);
    expect(res.headers.get('x-kept')).toBe('yes');
  });
});

describe('client address', () => {
  it('keys IPv4 as it is, IPv6 on its /64 and a mapped IPv4 as IPv4, with ports, brackets and zones', () => {
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey('203.0.113.7:4431')).toBe('203.0.113.7');
    expect(addressKey('2001:DB8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(addressKey('[2001:db8:1:2::9]:443')).toBe('2001:db8:1:2::/64');
    expect(addressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(addressKey('::ffff:198.51.100.4')).toBe('198.51.100.4');
    expect(addressKey('not an address')).toBeNull();
    expect(addressKey(undefined)).toBeNull();
  });

  it('finds the client by proxy mode, falling back to the socket', () => {
    const h = { realIp: '203.0.113.7', forwardedFor: '198.51.100.1, 100.64.0.2', socket: '10.0.0.2' };
    expect(clientKeyFrom(h, 'railway')).toBe('203.0.113.7');
    expect(clientKeyFrom({ ...h, realIp: undefined }, 'railway')).toBe('198.51.100.1');
    expect(clientKeyFrom({ ...h, realIp: 'garbage', forwardedFor: undefined }, 'railway')).toBe('10.0.0.2');
    expect(clientKeyFrom(h, 'caddy')).toBe('100.64.0.2');
    expect(clientKeyFrom(h, 'none')).toBe('10.0.0.2');
    expect(clientKeyFrom({ realIp: undefined, forwardedFor: undefined, socket: 'unknown' }, 'none')).toBe('unknown');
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

  it('keeps tabs under 1 CCD out, and caps each line owner at 3 new tabs a UTC day, by default', () => {
    expect(loadEnv(BASE).localPolicy).toEqual({ minTabLimit: 1_000_000n, maxNewTabsPerOwnerPerDay: 3 });
    expect(loadEnv(BASE).localPolicy).toEqual(DEFAULT_LOCAL_POLICY);
    expect(loadEnv({ ...BASE, HANDSHAKE_MIN_TAB_LIMIT_MICROCCD: '5000000', HANDSHAKE_NEW_TABS_PER_OWNER_PER_DAY: '10' }).localPolicy).toEqual({
      minTabLimit: 5_000_000n,
      maxNewTabsPerOwnerPerDay: 10,
    });
    // 0 (or a floor of 1 microCCD) turns each off.
    expect(loadEnv({ ...BASE, HANDSHAKE_MIN_TAB_LIMIT_MICROCCD: '0', HANDSHAKE_NEW_TABS_PER_OWNER_PER_DAY: '0' }).localPolicy).toEqual({});
    expect(loadEnv({ ...BASE, HANDSHAKE_MIN_TAB_LIMIT_MICROCCD: '1' }).localPolicy).toEqual({ maxNewTabsPerOwnerPerDay: 3 });
    for (const bad of [{ HANDSHAKE_MIN_TAB_LIMIT_MICROCCD: '-1' }, { HANDSHAKE_MIN_TAB_LIMIT_MICROCCD: '1.5' }, { HANDSHAKE_NEW_TABS_PER_OWNER_PER_DAY: '-1' }, { HANDSHAKE_NEW_TABS_PER_OWNER_PER_DAY: '2.5' }]) {
      expect(() => loadEnv({ ...BASE, ...bad }), JSON.stringify(bad)).toThrow();
    }
  });

  it('turns every P1 handshake check and both rate limits on by default, and trusts no proxy', () => {
    expect(loadEnv(BASE).handshake).toEqual({
      badgeCheck: true,
      credentialCheck: true,
      cardCheck: true,
      perBadgeLimit: { capacity: 5, refillPerSecond: 0.1 },
      perSourceLimit: { capacity: 30, refillPerSecond: 1 },
      proxy: 'none',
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
      proxy: 'caddy',
      cacheTtlMs: 0,
    });
  });

  it('finds the client as TRUST_PROXY says: 1 is railway on Railway and caddy elsewhere', () => {
    const proxy = (env: Record<string, string>) => loadEnv({ ...BASE, ...env }).handshake.proxy;
    expect(proxy({})).toBe('none');
    expect(proxy({ TRUST_PROXY: '0', RAILWAY_ENVIRONMENT_ID: 'e1' })).toBe('none');
    expect(proxy({ TRUST_PROXY: 'none' })).toBe('none');
    expect(proxy({ TRUST_PROXY: '1' })).toBe('caddy');
    expect(proxy({ TRUST_PROXY: '1', RAILWAY_ENVIRONMENT_ID: 'e1' })).toBe('railway');
    expect(proxy({ TRUST_PROXY: '1', RAILWAY_SERVICE_ID: ' ' })).toBe('caddy');
    expect(proxy({ TRUST_PROXY: 'caddy', RAILWAY_PROJECT_ID: 'p1' })).toBe('caddy');
    expect(proxy({ TRUST_PROXY: 'railway' })).toBe('railway');
  });

  it('keeps the pending timeout above the upstream timeout: derived from it, or refused at start', () => {
    expect(loadEnv(BASE)).toMatchObject({ upstreamTimeoutMs: 30_000, pendingTimeoutMs: 120_000 });
    expect(loadEnv({ ...BASE, UPSTREAM_TIMEOUT_MS: '100000' }).pendingTimeoutMs).toBe(130_000);
    expect(loadEnv({ ...BASE, UPSTREAM_TIMEOUT_MS: '600000' }).pendingTimeoutMs).toBe(630_000);
    expect(loadEnv({ ...BASE, UPSTREAM_TIMEOUT_MS: '60000', PENDING_TIMEOUT_MS: '60001' }).pendingTimeoutMs).toBe(60_001);
    expect(() => loadEnv({ ...BASE, UPSTREAM_TIMEOUT_MS: '60000', PENDING_TIMEOUT_MS: '60000' })).toThrow(/UPSTREAM_TIMEOUT_MS/);
    expect(() => loadEnv({ ...BASE, UPSTREAM_TIMEOUT_MS: '200000', PENDING_TIMEOUT_MS: '120000' })).toThrow(/UPSTREAM_TIMEOUT_MS/);
  });

  it('bounds unacknowledged charges at two of the dearest calls and the cheapest on every lane unless set, and refuses a bound below the highest price', () => {
    // PRICES: 1,000 and 5,000 microCCD.
    expect(loadEnv(BASE).maxUnprovenMicroCcd).toBe(2n * 5_000n + 16n * 1_000n);
    expect(loadEnv({ ...BASE, MAX_UNPROVEN_MICROCCD: '5000' }).maxUnprovenMicroCcd).toBe(5_000n);
    expect(loadEnv({ ...BASE, MAX_UNPROVEN_MICROCCD: '0' }).maxUnprovenMicroCcd).toBeNull();
    expect(() => loadEnv({ ...BASE, MAX_UNPROVEN_MICROCCD: '4999' })).toThrow(/highest price/);
    expect(() => loadEnv({ ...BASE, MAX_UNPROVEN_MICROCCD: '-1' })).toThrow();
  });

  it('limits refused paid, status and close requests per client by default, and turns that off with a burst of 0', () => {
    expect(loadEnv(BASE).paidRefusalLimit).toEqual({ capacity: 60, refillPerSecond: 1 });
    expect(loadEnv({ ...BASE, PAID_REFUSAL_BURST: '10', PAID_REFUSAL_PER_MINUTE: '6' }).paidRefusalLimit).toEqual({ capacity: 10, refillPerSecond: 0.1 });
    expect(loadEnv({ ...BASE, PAID_REFUSAL_BURST: '0' }).paidRefusalLimit).toBeNull();
    expect(() => loadEnv({ ...BASE, PAID_REFUSAL_PER_MINUTE: '0' })).toThrow();
  });

  it('refuses tab ids more than 100 above the highest one known unread, unless MAX_TAB_ID_AHEAD says otherwise', () => {
    expect(loadEnv(BASE).maxTabIdAhead).toBe(100n);
    expect(loadEnv({ ...BASE, MAX_TAB_ID_AHEAD: '1000' }).maxTabIdAhead).toBe(1_000n);
    for (const bad of ['0', '-1', '1.5', 'many']) expect(() => loadEnv({ ...BASE, MAX_TAB_ID_AHEAD: bad }), bad).toThrow();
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
