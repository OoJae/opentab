import { utf8 } from '@opentab/codec';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  createHandshakeHandler,
  fetchTransport,
  HANDSHAKE_PATH,
  handshakeRoutes,
  type HandshakeObservation,
  inProcessTransport,
  nodeSocketSource,
  sourceKey,
} from '../src/index.js';
import {
  baseHello,
  DAY,
  helloBody,
  makeResponder,
  makeWorld,
  NOW_MS,
  SUBJECT_KEY,
  text,
} from './fakes.js';

function request(body: Uint8Array, init: Partial<{ method: string; contentType: string | null; source: string }> = {}) {
  return {
    method: init.method ?? 'POST',
    contentType: init.contentType === undefined ? 'application/json' : init.contentType,
    contentLength: body.length,
    body,
    source: init.source ?? '198.51.100.1',
  };
}

const untouchable = () =>
  new ReadableStream<Uint8Array>({
    pull() {
      throw new Error('the body must not be read');
    },
  });

describe('createHandshakeHandler', () => {
  it('answers 200 with the JCS accept envelope and no-store', async () => {
    const world = makeWorld();
    const res = await createHandshakeHandler(makeResponder(world)).handle(request(helloBody(baseHello(world))));
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ 'content-type': 'application/json', 'cache-control': 'no-store' });
    expect(Object.keys(JSON.parse(res.body) as object)).toEqual(['accept', 'sig']);
  });

  it('allows POST only', async () => {
    const world = makeWorld();
    const res = await createHandshakeHandler(makeResponder(world)).handle({ ...request(new Uint8Array()), method: 'GET', body: untouchable() });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe('POST');
  });

  it('requires application/json, optionally with charset=utf-8', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world));
    for (const contentType of [null, 'text/plain', 'application/json; charset=latin1', 'application/jsonx']) {
      const res = await handler.handle({ ...request(new Uint8Array(), { contentType }), body: untouchable() });
      expect(res.status).toBe(415);
    }
    const ok = await handler.handle(request(helloBody(baseHello(world)), { contentType: 'Application/JSON; charset=UTF-8' }));
    expect(ok.status).toBe(200);
  });

  it('rate-limits per source before reading the body', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world), { perSourceLimit: { capacity: 1, refillPerSecond: 1 }, now: world.clock.now });
    expect((await handler.handle(request(helloBody(baseHello(world)), { source: 'a' }))).status).toBe(200);
    const limited = await handler.handle({ ...request(new Uint8Array(), { source: 'a' }), body: untouchable() });
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
    expect((await handler.handle(request(helloBody(baseHello(world)), { source: 'b' }))).status).toBe(200);
  });

  it('counts an IPv6 client by its /64, and an IPv4-mapped address as its IPv4 address', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world), { perSourceLimit: { capacity: 1, refillPerSecond: 0.001 }, now: world.clock.now });
    const send = (source: string) => handler.handle(request(helloBody(baseHello(world)), { source }));
    expect((await send('2001:db8:1:2::1')).status).toBe(200);
    // Every address of one /64 is one client: a host that rotates through it gets no fresh bucket.
    for (const next of ['2001:db8:1:2::2', '2001:0db8:0001:0002:ffff:ffff:ffff:fffe', '[2001:db8:1:2::3]', '2001:db8:1:2::4%eth0']) {
      expect((await handler.handle({ ...request(new Uint8Array(), { source: next }), body: untouchable() })).status).toBe(429);
    }
    expect((await send('2001:db8:1:3::1')).status).toBe(200);
    expect((await send('::ffff:192.0.2.1')).status).toBe(200);
    expect((await handler.handle({ ...request(new Uint8Array(), { source: '192.0.2.1' }), body: untouchable() })).status).toBe(429);
  });

  it('sourceKey: an IPv6 address as its /64, anything else unchanged', () => {
    expect(sourceKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(sourceKey('2001:DB8:0:0::1')).toBe('2001:db8:0:0::/64');
    expect(sourceKey('::1')).toBe('0:0:0:0::/64');
    expect(sourceKey('[2001:db8::7]')).toBe('2001:db8:0:0::/64');
    expect(sourceKey('2001:db8::7%en0')).toBe('2001:db8:0:0::/64');
    expect(sourceKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
    expect(sourceKey('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(sourceKey('192.0.2.1')).toBe('192.0.2.1');
    // A key a proxy-aware caller derived already (tab-gate's), and other non-addresses, stay as they are.
    expect(sourceKey('2001:db8:1:2::/64')).toBe('2001:db8:1:2::/64');
    expect(sourceKey('a2a')).toBe('a2a');
    expect(sourceKey('unknown')).toBe('unknown');
    expect(sourceKey('1:2:3')).toBe('1:2:3');
    expect(sourceKey('1::2::3')).toBe('1::2::3');
    expect(sourceKey('x'.repeat(100))).toBe('x'.repeat(64));
  });

  it('answers a used-up daily allowance 429 with Retry-After to 00:00 UTC', async () => {
    const world = makeWorld();
    world.clock.ms = NOW_MS + DAY - 90_000;
    const handler = createHandshakeHandler(makeResponder(world, { localPolicy: { maxNewTabsPerOwnerPerDay: 1 } }));
    expect((await handler.handle(request(helloBody(baseHello(world))))).status).toBe(200);
    const res = await handler.handle(request(helloBody(baseHello(world))));
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('90');
    expect(JSON.parse(res.body)).toMatchObject({ error: 'daily_budget_exhausted' });
  });

  it('sends Retry-After for a per-badge limit and the explanation link for a flagged owner', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world, { perBadgeLimit: { capacity: 1, refillPerSecond: 0.25 } }));
    await handler.handle(request(helloBody(baseHello(world))));
    const limited = await handler.handle(request(helloBody(baseHello(world))));
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('4');

    const flagged = makeWorld();
    flagged.chain.setStanding({ kind: 'subject', subjectKey: SUBJECT_KEY }, { openDefaults: 1, flagUntil: BigInt(NOW_MS + DAY) });
    const res = await createHandshakeHandler(makeResponder(flagged, { explainUrl: () => 'https://bureau.example/why' })).handle(
      request(helloBody(baseHello(flagged))),
    );
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: 'owner_defaulted', message: expect.any(String), explain: 'https://bureau.example/why' });
  });

  it('masks internal errors and reports every request to the observer', async () => {
    const world = makeWorld();
    const seen: HandshakeObservation[] = [];
    const handler = createHandshakeHandler(makeResponder(world), {
      observe: (o) => {
        seen.push(o);
        throw new Error('observers cannot break answers');
      },
    });
    const broken = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('socket reset: secret detail');
      },
    });
    const res = await handler.handle({ ...request(new Uint8Array()), contentLength: null, body: broken });
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: 'internal_error', message: 'internal error' });
    await handler.handle(request(helloBody(baseHello(world))));
    expect(seen.map((o) => [o.status, o.code])).toEqual([
      [500, 'internal_error'],
      [200, null],
    ]);
    expect(seen.every((o) => o.durationMs >= 0 && o.source === '198.51.100.1')).toBe(true);
  });

  it('treats a missing body as empty', async () => {
    const world = makeWorld();
    const res = await createHandshakeHandler(makeResponder(world)).handle({ ...request(new Uint8Array()), body: null });
    expect(JSON.parse(res.body)).toMatchObject({ error: 'malformed_json' });
  });

  it('validates maxBodyBytes', () => {
    expect(() => createHandshakeHandler(makeResponder(makeWorld()), { maxBodyBytes: 0 })).toThrow(RangeError);
  });

  it('serves Fetch API requests', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world));
    const res = await handler.fetch(
      new Request(`https://seller.example${HANDSHAKE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: helloBody(baseHello(world)),
      }),
      '192.0.2.1',
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
  });
});

describe('Hono binding', () => {
  it('mounts the route and passes the source to the per-source limit', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world), { perSourceLimit: { capacity: 1, refillPerSecond: 0.01 } });
    const app = new Hono();
    app.route('/', handshakeRoutes(handler, { sourceOf: (c) => c.req.header('x-test-source') ?? 'none' }));
    const post = (source: string) =>
      app.request(HANDSHAKE_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-source': source },
        body: helloBody(baseHello(world)),
      });
    expect((await post('a')).status).toBe(200);
    expect((await post('a')).status).toBe(429);
    expect((await post('b')).status).toBe(200);
    expect((await app.request(HANDSHAKE_PATH, { method: 'GET' })).status).toBe(405);
    expect((await app.request('/other', { method: 'POST' })).status).toBe(404);
  });

  it('reads the Node socket address by default', async () => {
    const world = makeWorld();
    const app = handshakeRoutes(createHandshakeHandler(makeResponder(world)));
    const res = await app.request(
      HANDSHAKE_PATH,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: helloBody(baseHello(world)) },
      { incoming: { socket: { remoteAddress: '203.0.113.9' } } },
    );
    expect(res.status).toBe(200);
    const fake = (env: unknown) => nodeSocketSource({ env } as Parameters<typeof nodeSocketSource>[0]);
    expect(fake({ incoming: { socket: { remoteAddress: '203.0.113.9' } } })).toBe('203.0.113.9');
    expect(fake(undefined)).toBe('unknown');
    expect(fake({ incoming: { socket: { remoteAddress: '' } } })).toBe('unknown');
  });
});

describe('fetchTransport', () => {
  function fakeFetch(status = 200, body = '{"ok":true}', contentType = 'application/json') {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(body, { status, headers: { 'content-type': contentType } });
    }) as typeof fetch;
    return { calls, impl };
  }

  it('POSTs JSON without following redirects or sending credentials', async () => {
    const f = fakeFetch(201, '{"a":1}');
    const res = await fetchTransport({ fetch: f.impl }).post(`https://seller.example${HANDSHAKE_PATH}`, '{"x":1}', { timeoutMs: 1000, maxBytes: 100 });
    expect(res).toEqual({ status: 201, contentType: 'application/json', body: utf8('{"a":1}') });
    expect(f.calls[0]!.init).toMatchObject({ method: 'POST', body: '{"x":1}', redirect: 'error', credentials: 'omit' });
    expect(f.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses http, private and loopback hosts, and credentials', async () => {
    const t = fetchTransport({ fetch: fakeFetch().impl });
    const opts = { timeoutMs: 1000, maxBytes: 100 };
    for (const url of [
      'http://seller.example/x',
      'https://localhost/x',
      'https://api.localhost/x',
      'https://127.0.0.1/x',
      'https://10.1.2.3/x',
      'https://169.254.169.254/latest',
      'https://[::1]/x',
      'https://[fd00::1]/x',
      'https://u:p@seller.example/x',
    ]) {
      await expect(t.post(url, '{}', opts)).rejects.toThrow();
    }
    // A trailing dot names the same host (SEC-26).
    for (const url of ['https://localhost./x', 'https://localhost../x', 'https://api.localhost./x', 'https://127.0.0.1./x']) {
      await expect(t.post(url, '{}', opts), url).rejects.toThrow(/private or loopback/);
    }
    await expect(t.post('https://93.184.216.34/x', '{}', opts)).resolves.toMatchObject({ status: 200 });
  });

  it('allows local hosts only when told to', async () => {
    const t = fetchTransport({ fetch: fakeFetch().impl, allowPrivateHosts: true });
    await expect(t.post('http://127.0.0.1:8787/x', '{}', { timeoutMs: 1000, maxBytes: 100 })).resolves.toMatchObject({ status: 200 });
  });

  it('stops reading at the response cap', async () => {
    const t = fetchTransport({ fetch: fakeFetch(200, 'x'.repeat(1000)).impl });
    await expect(t.post('https://seller.example/x', '{}', { timeoutMs: 1000, maxBytes: 999 })).rejects.toThrow(/exceeds 999 bytes/);
    await expect(t.post('https://seller.example/x', '{}', { timeoutMs: 1000, maxBytes: 1000 })).resolves.toMatchObject({ status: 200 });
  });

  it('in-process transport enforces the cap too', async () => {
    const world = makeWorld();
    const t = inProcessTransport(createHandshakeHandler(makeResponder(world)));
    const body = text(helloBody(baseHello(world)));
    await expect(t.post('https://seller.example/x', body, { timeoutMs: 1, maxBytes: 10 })).rejects.toThrow(/exceeds/);
  });
});
