import { createServer } from 'node:net';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { describe, expect, it, vi } from 'vitest';
import {
  type AgentApp,
  BROWSER_SECURITY_HEADERS,
  cardPath,
  createAgentApp,
  createLogger,
  DEFAULT_EDGE_TIMEOUT_MS,
  edgeForward,
  mountCardA2aPath,
  startServer,
  STRICT_TRANSPORT_SECURITY,
} from '../src/index.js';
import { BASE, cardBytes, echoSkill } from './fixtures.js';

function logged() {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ name: 'meter', level: 'debug', write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  return { lines, log };
}

function make(extra: Partial<Parameters<typeof createAgentApp>[0]> = {}) {
  const { lines, log } = logged();
  const card = cardBytes();
  const app = createAgentApp({ name: 'meter', card, skills: [echoSkill()], log, commit: null, ...extra });
  return { app, lines, card };
}

describe('createAgentApp', () => {
  it('serves /healthz with the card hash', async () => {
    const { app, card } = make();
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', name: 'meter', card: cardPath(card).slice(7, 71) });
  });

  it('serves the card, the well-known card and the A2A endpoint', async () => {
    const { app, card } = make({ publicBaseUrl: BASE });
    expect(new Uint8Array(await (await app.request(cardPath(card))).arrayBuffer())).toEqual(card);
    const wellKnown = await app.request('/.well-known/agent-card.json');
    expect(wellKnown.status).toBe(200);
    expect(new Uint8Array(await wellKnown.arrayBuffer())).toEqual(card);
    expect(wellKnown.headers.get('content-location')).toBe(`${BASE}${cardPath(card)}`);
    const res = await app.request('/a2a/v1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] }, metadata: { skillId: 'registry.lookup' } } }),
    });
    expect(((await res.json()) as { result: { message: { parts: unknown[] } } }).result.message.parts[0]).toEqual({ text: 'echo:hi' });
  });

  it('generates request ids, keeps safe incoming ones and replaces unsafe ones', async () => {
    const { app, lines } = make();
    const a = await app.request('/healthz');
    expect(a.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    const b = await app.request('/healthz', { headers: { 'x-request-id': 'abc-123' } });
    expect(b.headers.get('x-request-id')).toBe('abc-123');
    const c = await app.request('/healthz', { headers: { 'x-request-id': 'bad id <script>' } });
    expect(c.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    const d = await app.request('/healthz', { headers: { 'x-request-id': 'a'.repeat(200) } });
    expect(d.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines.filter((l) => l['msg'] === 'request').map((l) => l['requestId'])).toContain('abc-123');
  });

  it('writes a JSON access log line per request without query strings', async () => {
    const { app, lines } = make();
    await app.request('/nope?token=secret');
    const line = lines.find((l) => l['msg'] === 'request' && l['path'] === '/nope');
    expect(line).toMatchObject({ level: 'info', service: 'meter', method: 'GET', status: 404 });
    expect(typeof line?.['ms']).toBe('number');
    expect(JSON.stringify(lines)).not.toContain('secret');
    await app.request('/healthz');
    expect(lines.at(-1)).toMatchObject({ level: 'debug', path: '/healthz' });
  });

  it('answers JSON 404s and sets nosniff', async () => {
    const { app } = make();
    const res = await app.request('/missing');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found', message: 'no such route' });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('turns thrown errors into JSON without leaking details', async () => {
    const { app, lines } = make();
    app.get('/boom', () => {
      throw new Error('connection string postgres://user:pw@db');
    });
    app.get('/teapot', () => {
      throw new HTTPException(403, { message: 'not for you' });
    });
    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal_error', message: 'internal error' });
    expect(lines.find((l) => l['msg'] === 'unhandled error')).toMatchObject({ level: 'error', path: '/boom' });
    const forbidden = await app.request('/teapot');
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: 'forbidden', message: 'not for you' });
  });

  it('applies the global body limit to routes the agent adds', async () => {
    const { app } = make({ bodyLimitBytes: 100 });
    app.post('/api', async (c) => c.json({ n: (await c.req.text()).length }));
    const small = await app.request('/api', { method: 'POST', body: 'x'.repeat(50) });
    expect(await small.json()).toEqual({ n: 50 });
    const big = await app.request('/api', { method: 'POST', body: 'x'.repeat(101) });
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: 'payload_too_large', message: 'bodies are limited to 100 bytes' });
  });

  it('gives the A2A endpoint its own JSON-RPC body limit and the request id', async () => {
    const seen: string[] = [];
    const { app } = make({
      bodyLimitBytes: 100,
      skills: [{ id: 'registry.lookup', handle: (req) => (seen.push(req.requestId), { parts: [{ text: 'ok' }] }) }],
      a2a: { maxBodyBytes: 400 },
    });
    const body = (text: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text }] } } });
    const headers = { 'content-type': 'application/json', 'a2a-version': '1.0', 'x-request-id': 'rid-1' };
    const ok = await app.request('/a2a/v1', { method: 'POST', headers, body: body('x'.repeat(150)) });
    expect(ok.status).toBe(200);
    expect(seen).toEqual(['rid-1']);
    const big = await app.request('/a2a/v1', { method: 'POST', headers, body: body('x'.repeat(500)) });
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
  });

  it('reports the build commit in /healthz when OPENTAB_COMMIT (or `commit`) is set, and only a hex one', async () => {
    const sha = 'a'.repeat(7) + '0123456789abcdef0123456789abcdef0';
    expect(await (await make({ commit: sha.toUpperCase() }).app.request('/healthz')).json()).toMatchObject({ status: 'ok', commit: sha });
    const { app, lines } = make({ commit: 'main; rm -rf' });
    expect(await (await app.request('/healthz')).json()).not.toHaveProperty('commit');
    expect(lines.find((l) => l['msg'] === 'commit not reported: expected 7 to 64 hex characters')).toMatchObject({ level: 'warn' });
    const before = process.env['OPENTAB_COMMIT'];
    process.env['OPENTAB_COMMIT'] = '41b8883';
    try {
      const fromEnv = createAgentApp({ name: 'meter', card: cardBytes(), skills: [echoSkill()], log: logged().log });
      expect(await (await fromEnv.request('/healthz')).json()).toMatchObject({ commit: '41b8883' });
      expect(await (await make({ commit: null }).app.request('/healthz')).json()).not.toHaveProperty('commit');
    } finally {
      if (before === undefined) delete process.env['OPENTAB_COMMIT'];
      else process.env['OPENTAB_COMMIT'] = before;
    }
  });

  it('sends HSTS and nosniff on every answer, the agent’s own routes and errors included', async () => {
    const { app, card } = make();
    app.get('/own', (c) => c.text('mine'));
    app.get('/proxied', async () => new Response('from the gate', { headers: { 'content-type': 'text/plain' } }));
    for (const path of ['/healthz', cardPath(card), '/.well-known/agent-card.json', '/own', '/proxied', '/missing']) {
      const res = await app.request(path);
      expect(res.headers.get('strict-transport-security'), path).toBe(STRICT_TRANSPORT_SECURITY);
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
    }
    expect(STRICT_TRANSPORT_SECURITY).toBe('max-age=63072000; includeSubDomains');
  });

  it('sends the browser security headers on every answer, and keeps a value a forwarded answer set itself', async () => {
    const { app, card } = make();
    app.get('/own', (c) => c.text('mine'));
    app.get('/proxied', async () => new Response('from the gate', { headers: { 'content-type': 'text/plain', 'referrer-policy': 'same-origin' } }));
    for (const path of ['/healthz', cardPath(card), '/.well-known/agent-card.json', '/own', '/proxied', '/missing']) {
      const res = await app.request(path);
      for (const [name, value] of Object.entries(BROWSER_SECURITY_HEADERS)) {
        expect(res.headers.get(name), `${path} ${name}`).toBe(path === '/proxied' && name === 'Referrer-Policy' ? 'same-origin' : value);
      }
    }
    expect(BROWSER_SECURITY_HEADERS['Content-Security-Policy']).toContain("frame-ancestors 'none'");
  });

  it('serves the card’s own A2A path from the same endpoint: one in-flight budget, the A2A limits', async () => {
    const card = cardBytes({ supportedInterfaces: [{ url: `${BASE}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = { id: 'registry.lookup', handle: async () => (await gate, { parts: [{ text: 'done' }] }) };
    const { log } = logged();
    const app = createAgentApp({ name: 'meter', card, skills: [slow], publicBaseUrl: BASE, bodyLimitBytes: 100, a2a: { maxInFlight: 1, maxBodyBytes: 400 }, log });
    expect(mountCardA2aPath(app, card, [slow], BASE, log)).toBe('/a2a');
    const headers = { 'content-type': 'application/json', 'a2a-version': '1.0' };
    const body = (text: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text }] } } });
    const first = app.request('/a2a/v1', { method: 'POST', headers, body: body('x') });
    await new Promise((r) => setTimeout(r, 5));
    // The alias shares the one slot.
    const second = await app.request('/a2a', { method: 'POST', headers, body: body('x') });
    expect(second.status).toBe(429);
    release();
    expect((await first).status).toBe(200);
    // The alias keeps the A2A body limit (400), not the app's (100), and answers in JSON-RPC.
    expect((await app.request('/a2a', { method: 'POST', headers, body: body('x'.repeat(150)) })).status).toBe(200);
    const big = await app.request('/a2a', { method: 'POST', headers, body: body('x'.repeat(500)) });
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    // Mounting again changes nothing.
    expect(mountCardA2aPath(app, card, [slow], BASE, log)).toBe('/a2a');
  });

  it('mounts the card’s own A2A path on an app without an A2A endpoint as its own endpoint', async () => {
    const card = cardBytes({ supportedInterfaces: [{ url: `${BASE}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] });
    const app = new Hono() as unknown as AgentApp;
    expect(mountCardA2aPath(app, card, [echoSkill()], BASE)).toBe('/a2a');
    expect(mountCardA2aPath(app, cardBytes(), [echoSkill()], BASE)).toBeNull();
    const res = await app.request('/a2a', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] }, metadata: { skillId: 'registry.lookup' } } }),
    });
    expect(res.status).toBe(200);
  });

  it('refuses an invalid card, a skill missing from the card, or a bad limit', () => {
    const { log } = logged();
    expect(() => createAgentApp({ name: 'x', card: new Uint8Array([123, 125]), skills: [echoSkill()], log })).toThrow(/not a valid/);
    expect(() => createAgentApp({ name: 'x', card: cardBytes(), skills: [echoSkill('other.skill')], log })).toThrow(/not declared/);
    expect(() => createAgentApp({ name: 'x', card: cardBytes(), skills: [echoSkill()], log, bodyLimitBytes: 0 })).toThrow(/bodyLimitBytes/);
  });
});

describe('startServer', () => {
  it('listens on a real port, serves the app and closes', async () => {
    const { app } = make();
    const server = await startServer(app, 0, { hostname: '127.0.0.1' });
    try {
      expect(server.port).toBeGreaterThan(0);
      const res = await fetch(`http://127.0.0.1:${server.port}/healthz`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { status: string }).status).toBe('ok');
    } finally {
      await server.close();
    }
    await expect(fetch(`http://127.0.0.1:${server.port}/healthz`)).rejects.toThrow();
  });

  it('rejects when the port is taken, and on an invalid port', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const port = (blocker.address() as { port: number }).port;
    try {
      await expect(startServer(make().app, port, { hostname: '127.0.0.1' })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      blocker.close();
    }
    await expect(startServer(make().app, 70_000)).rejects.toThrow(/port/);
  });

  it('listens on IPv4 and IPv6 by default', async () => {
    const server = await startServer(make().app, 0);
    try {
      expect((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status).toBe(200);
      expect((await fetch(`http://[::1]:${server.port}/healthz`)).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe('edgeForward', () => {
  it('waits longer for tab-gate than the gate’s worst case for an exact payment (verify 120 s + upstream 60 s + settle 120 s)', async () => {
    expect(DEFAULT_EDGE_TIMEOUT_MS).toBeGreaterThan(120_000 + 60_000 + 120_000);
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const app = new Hono();
      const fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      app.all('*', edgeForward({ gateUrl: 'http://gate.internal:8080', priced: () => true, fetch: fetch as typeof globalThis.fetch }));
      expect((await app.request('/v1/ask', { method: 'POST', body: '{}' })).status).toBe(200);
      expect(spy).toHaveBeenCalledWith(DEFAULT_EDGE_TIMEOUT_MS);
      const short = new Hono();
      short.all('*', edgeForward({ gateUrl: 'http://gate.internal:8080', priced: () => true, fetch: fetch as typeof globalThis.fetch, timeoutMs: 5_000 }));
      await short.request('/v1/ask', { method: 'POST', body: '{}' });
      expect(spy).toHaveBeenLastCalledWith(5_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('drops hop-by-hop fields both ways: expect, proxy-connection and every field connection names (COR-28)', async () => {
    let sent: Headers | null = null;
    const fetch = async (_url: URL, init: RequestInit) => {
      sent = new Headers(init.headers);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json', connection: 'x-gate-hop', 'x-gate-hop': '1', 'x-kept': 'yes' } });
    };
    const app = new Hono();
    app.all('*', edgeForward({ gateUrl: 'http://gate.internal:8080', priced: () => true, fetch: fetch as unknown as typeof globalThis.fetch }));
    const res = await app.request('/v1/ask', {
      method: 'POST',
      body: '{}',
      headers: { expect: '100-continue', 'proxy-connection': 'keep-alive', connection: 'x-hop-a, X-Hop-B', 'x-hop-a': '1', 'x-hop-b': '2', 'x-payment': 'kept' },
    });
    expect(res.status).toBe(200);
    for (const name of ['expect', 'proxy-connection', 'connection', 'x-hop-a', 'x-hop-b']) expect(sent!.has(name), name).toBe(false);
    expect(sent!.get('x-payment')).toBe('kept');
    expect(res.headers.has('x-gate-hop')).toBe(false);
    expect(res.headers.get('x-kept')).toBe('yes');
  });
});
