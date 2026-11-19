import { createServer } from 'node:net';
import { HTTPException } from 'hono/http-exception';
import { describe, expect, it } from 'vitest';
import { cardPath, createAgentApp, createLogger, startServer } from '../src/index.js';
import { BASE, cardBytes, echoSkill } from './fixtures.js';

function logged() {
  const lines: Record<string, unknown>[] = [];
  const log = createLogger({ name: 'meter', level: 'debug', write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) });
  return { lines, log };
}

function make(extra: Partial<Parameters<typeof createAgentApp>[0]> = {}) {
  const { lines, log } = logged();
  const card = cardBytes();
  const app = createAgentApp({ name: 'meter', card, skills: [echoSkill()], log, ...extra });
  return { app, lines, card };
}

describe('createAgentApp', () => {
  it('serves /healthz with the card hash', async () => {
    const { app, card } = make();
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', name: 'meter', card: cardPath(card).slice(7, 71) });
  });

  it('serves the card, the redirect and the A2A endpoint', async () => {
    const { app, card } = make({ publicBaseUrl: BASE });
    expect(new Uint8Array(await (await app.request(cardPath(card))).arrayBuffer())).toEqual(card);
    expect((await app.request('/.well-known/agent-card.json')).headers.get('location')).toBe(`${BASE}${cardPath(card)}`);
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
