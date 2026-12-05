/**
 * Slow and greedy clients cannot lock the A2A endpoint: a body is read under a deadline before the
 * request takes a concurrency slot, one client holds at most `maxInFlightPerClient` slots and sends
 * at most twice that many bodies at once, an IPv6 client is its /64, and the server cuts requests
 * that arrive too slowly. Over real sockets on a free port where it matters.
 */
import { connect, type Socket } from 'node:net';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { A2A_ERROR, type A2aSkill, a2aRoute, clientAddressKey, createAgentApp, silentLogger, startServer } from '../src/index.js';
import { cardBytes, echoSkill } from './fixtures.js';

const SEND = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'SendMessage',
  params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] }, metadata: { skillId: 'registry.lookup' } },
});
const HEADERS = { 'content-type': 'application/json', 'a2a-version': '1.0' };

/**
 * A socket that sends the headers of a POST with `Content-Length: 1000` (and `X-Real-IP: realIp`, as
 * Railway's edge would), then 10 bytes, then stalls.
 */
function trickler(port: number, realIp: string, path = '/a2a/v1'): Promise<{ socket: Socket; answer: Promise<string> }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Real-IP: ${realIp}\r\nContent-Type: application/json\r\nA2A-Version: 1.0\r\nContent-Length: 1000\r\n\r\n{"jsonrpc"`,
      );
      let got = '';
      const answer = new Promise<string>((done) => {
        socket.on('data', (d) => (got += d.toString('latin1')));
        socket.on('close', () => done(got));
        socket.on('error', () => done(got));
      });
      resolve({ socket, answer });
    });
    socket.once('error', reject);
  });
}

function slowSkill(): { skill: A2aSkill; release: () => void } {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  return { skill: { id: 'registry.lookup', handle: async () => (await gate, { parts: [{ text: 'done' }] }) }, release };
}

/** A body that sends a few bytes and never ends, for in-process requests. */
function endless(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('{"jsonrpc":')) });
}

describe('A2A under slow and greedy clients', () => {
  it('trickling bodies hold no slot: one client sends at most 8 at once, and an honest request is answered', async () => {
    const app = createAgentApp({ name: 'meter', card: cardBytes(), skills: [echoSkill()], a2a: { bodyTimeoutMs: 400 }, commit: null, log: silentLogger });
    const server = await startServer(app, 0, { hostname: '127.0.0.1' });
    const socks: Awaited<ReturnType<typeof trickler>>[] = [];
    try {
      // One client trickles 8 bodies (2 × maxInFlightPerClient) and 8 other clients one each: 16
      // stalled requests, twice maxInFlight.
      for (let i = 0; i < 8; i++) socks.push(await trickler(server.port, '203.0.113.7'));
      for (let i = 0; i < 8; i++) socks.push(await trickler(server.port, `198.51.100.${10 + i}`));
      await new Promise((r) => setTimeout(r, 50));
      // A ninth body from the first client is refused at once, unread, and its connection closed.
      const ninth = await trickler(server.port, '203.0.113.7');
      const refused = await ninth.answer;
      expect(refused).toMatch(/^HTTP\/1\.1 429 /);
      expect(refused.toLowerCase()).toContain('connection: close');
      expect(refused).toContain('busy, retry later');
      const honest = await fetch(`http://127.0.0.1:${server.port}/a2a/v1`, { method: 'POST', headers: { ...HEADERS, 'x-real-ip': '192.0.2.44' }, body: SEND });
      expect(honest.status).toBe(200);
      expect(((await honest.json()) as { result: { message: { parts: { text?: string }[] } } }).result.message.parts[0]?.text).toBe('echo:hi');
      const answers = await Promise.all(socks.map((s) => s.answer));
      for (const a of answers) {
        expect(a).toMatch(/^HTTP\/1\.1 408 /);
        expect(a).toContain(`"code":${A2A_ERROR.INVALID_REQUEST}`);
        expect(a).toContain('request body not received within 400 ms');
      }
      // The reads were given back: the first client is served again.
      const again = await fetch(`http://127.0.0.1:${server.port}/a2a/v1`, { method: 'POST', headers: { ...HEADERS, 'x-real-ip': '203.0.113.7' }, body: SEND });
      expect(again.status).toBe(200);
    } finally {
      for (const s of socks) s.socket.destroy();
      await server.close();
    }
  }, 15_000);

  it('one client sending more than 2 × maxInFlightPerClient bodies gets 429 at once; another client is not affected', async () => {
    const app = new Hono();
    a2aRoute(app, { skills: [echoSkill()], maxInFlightPerClient: 1, bodyTimeoutMs: 300 });
    const post = (ip: string, body: string | ReadableStream<Uint8Array>) => app.request('/a2a/v1', { method: 'POST', headers: { ...HEADERS, 'x-real-ip': ip }, body, duplex: 'half' } as RequestInit);
    const stalled = [post('203.0.113.7', endless()), post('203.0.113.7', endless())];
    await new Promise((r) => setTimeout(r, 5));
    const started = Date.now();
    const third = await post('203.0.113.7', endless());
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('1');
    expect(third.headers.get('connection')).toBe('close');
    expect(Date.now() - started).toBeLessThan(250);
    expect((await post('198.51.100.9', SEND)).status).toBe(200);
    for (const r of await Promise.all(stalled)) expect(r.status).toBe(408);
    expect((await post('203.0.113.7', SEND)).status).toBe(200);
  });

  it('a request that would get no slot is refused before its body is read', async () => {
    const { skill, release } = slowSkill();
    const app = new Hono();
    a2aRoute(app, { skills: [skill], maxInFlight: 1, bodyTimeoutMs: 5_000 });
    const held = app.request('/a2a/v1', { method: 'POST', headers: { ...HEADERS, 'x-real-ip': '192.0.2.1' }, body: SEND });
    await new Promise((r) => setTimeout(r, 5));
    const started = Date.now();
    const res = await app.request('/a2a/v1', { method: 'POST', headers: { ...HEADERS, 'x-real-ip': '192.0.2.2' }, body: endless(), duplex: 'half' } as RequestInit);
    expect(res.status).toBe(429);
    expect(Date.now() - started).toBeLessThan(1_000);
    release();
    expect((await held).status).toBe(200);
  });

  it('keys an IPv6 client on its /64, so rotating addresses inside it does not get around the cap', async () => {
    const { skill, release } = slowSkill();
    const app = new Hono();
    a2aRoute(app, { skills: [skill], maxInFlightPerClient: 1 });
    const from = (ip: string) => app.request('/a2a/v1', { method: 'POST', headers: { ...HEADERS, 'x-real-ip': ip }, body: SEND });
    const held = from('2001:db8:1:2::1');
    await new Promise((r) => setTimeout(r, 5));
    expect((await from('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).status).toBe(429);
    expect((await from('[2001:DB8:1:2::7]')).status).toBe(429);
    const neighbour = from('2001:db8:1:3::1');
    await new Promise((r) => setTimeout(r, 5));
    release();
    expect((await neighbour).status).toBe(200);
    expect((await held).status).toBe(200);
  });

  it('clientAddressKey: IPv4 as is, IPv4-mapped IPv6 as IPv4, other IPv6 as its /64, anything else as given', () => {
    expect(clientAddressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientAddressKey(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(clientAddressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientAddressKey('::ffff:cb00:7107')).toBe('203.0.113.7');
    expect(clientAddressKey('0:0:0:0:0:ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientAddressKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(clientAddressKey('2001:0DB8:0001:0002:ffff:0:0:1')).toBe('2001:db8:1:2::/64');
    expect(clientAddressKey('[2001:db8::1]')).toBe('2001:db8:0:0::/64');
    expect(clientAddressKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(clientAddressKey('::1')).toBe('0:0:0:0::/64');
    expect(clientAddressKey('64:ff9b::203.0.113.7')).toBe('64:ff9b:0:0::/64');
    expect(clientAddressKey('not-an-address')).toBe('not-an-address');
    expect(clientAddressKey('2001:db8::1::2')).toBe('2001:db8::1::2');
    expect(clientAddressKey('x'.repeat(100))).toBe('x'.repeat(64));
  });

  it('answers 408 to an in-process body that never ends', async () => {
    const app = new Hono();
    a2aRoute(app, { skills: [echoSkill()], bodyTimeoutMs: 100 });
    const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode('{"jsonrpc":')) });
    const started = Date.now();
    const res = await app.request('/a2a/v1', { method: 'POST', headers: HEADERS, body, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(408);
    expect(res.headers.get('connection')).toBe('close');
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: A2A_ERROR.INVALID_REQUEST, message: 'request body not received within 100 ms' } });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('caps the slots one client holds, so another client still gets in', async () => {
    const { skill, release } = slowSkill();
    const app = new Hono();
    a2aRoute(app, { skills: [skill], maxInFlight: 8, maxInFlightPerClient: 2 });
    const from = (ip: string) => app.request('/a2a/v1', { method: 'POST', headers: { ...HEADERS, 'x-real-ip': ip }, body: SEND });
    const held = [from('203.0.113.7'), from('203.0.113.7')];
    await new Promise((r) => setTimeout(r, 5));
    const third = await from('203.0.113.7');
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('1');
    const other = from('198.51.100.9');
    await new Promise((r) => setTimeout(r, 5));
    release();
    expect((await other).status).toBe(200);
    for (const r of await Promise.all(held)) expect(r.status).toBe(200);
    // The slots were given back.
    expect((await from('203.0.113.7')).status).toBe(200);
  });

  it('keys a client on X-Real-IP, else its socket address; an in-process request has no per-client cap', async () => {
    const { skill, release } = slowSkill();
    const app = new Hono();
    a2aRoute(app, { skills: [skill], maxInFlightPerClient: 1 });
    const anon = [0, 1, 2].map(() => app.request('/a2a/v1', { method: 'POST', headers: HEADERS, body: SEND }));
    await new Promise((r) => setTimeout(r, 5));
    release();
    for (const r of await Promise.all(anon)) expect(r.status).toBe(200);

    const real = slowSkill();
    const served = createAgentApp({ name: 'meter', card: cardBytes(), skills: [real.skill], a2a: { maxInFlightPerClient: 1 }, commit: null, log: silentLogger });
    const server = await startServer(served, 0, { hostname: '127.0.0.1' });
    try {
      const url = `http://127.0.0.1:${server.port}/a2a/v1`;
      const first = fetch(url, { method: 'POST', headers: HEADERS, body: SEND });
      await new Promise((r) => setTimeout(r, 50));
      // Same socket address, no X-Real-IP: the same client.
      expect((await fetch(url, { method: 'POST', headers: HEADERS, body: SEND })).status).toBe(429);
      // Another X-Real-IP (Railway's edge sets it): another client.
      const other = fetch(url, { method: 'POST', headers: { ...HEADERS, 'x-real-ip': '192.0.2.1' }, body: SEND });
      await new Promise((r) => setTimeout(r, 50));
      real.release();
      expect((await first).status).toBe(200);
      expect((await other).status).toBe(200);
    } finally {
      await server.close();
    }
  }, 15_000);

  it('the server cuts a request whose headers do not arrive in time, but not a slow answer', async () => {
    const app = createAgentApp({ name: 'meter', card: cardBytes(), skills: [echoSkill()], commit: null, log: silentLogger });
    app.get('/slow', async (c) => {
      await new Promise((r) => setTimeout(r, 700));
      return c.json({ ok: true });
    });
    const server = await startServer(app, 0, { hostname: '127.0.0.1', headersTimeoutMs: 200, requestTimeoutMs: 300 });
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        const s = connect(server.port, '127.0.0.1', () => s.write('GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n'));
        let got = '';
        s.on('data', (d) => (got += d.toString('latin1')));
        s.on('close', () => resolve(got));
        s.on('error', reject);
        setTimeout(() => {
          s.destroy();
          resolve(`still open: ${got}`);
        }, 3_000);
      });
      expect(answer).toMatch(/^HTTP\/1\.1 408 /);
      // The request arrived at once; answering takes longer than requestTimeoutMs and is not cut.
      const slow = await fetch(`http://127.0.0.1:${server.port}/slow`);
      expect(slow.status).toBe(200);
    } finally {
      await server.close();
    }
  }, 15_000);

  it('refuses bad server timeouts', async () => {
    const app = createAgentApp({ name: 'meter', card: cardBytes(), skills: [echoSkill()], commit: null, log: silentLogger });
    await expect(startServer(app, 0, { headersTimeoutMs: 0 })).rejects.toThrow(/headersTimeoutMs/);
    await expect(startServer(app, 0, { requestTimeoutMs: 1.5 })).rejects.toThrow(/requestTimeoutMs/);
    await expect(startServer(app, 0, { headersTimeoutMs: 2_000, requestTimeoutMs: 1_000 })).rejects.toThrow(/must not exceed/);
  });

  it('refuses bad A2A limits', () => {
    expect(() => a2aRoute(new Hono(), { skills: [echoSkill()], bodyTimeoutMs: 0 })).toThrow(/bodyTimeoutMs/);
    expect(() => a2aRoute(new Hono(), { skills: [echoSkill()], maxInFlightPerClient: 0 })).toThrow(/maxInFlightPerClient/);
  });
});
