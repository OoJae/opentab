import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { safeFetch, SafeFetchError, type Resolver, type SafeFetchErrorCode } from '../src/index.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

interface Local {
  server: Server;
  port: number;
  origin: string;
  hits: { url: string; host: string | undefined }[];
}

const servers: Server[] = [];

async function serve(handler: Handler): Promise<Local> {
  const hits: Local['hits'] = [];
  const server = createServer((req, res) => {
    hits.push({ url: req.url ?? '', host: req.headers.host });
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, port, origin: `http://127.0.0.1:${port}`, hits };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

/** A resolver that must never be consulted (IP literals, refused URLs). */
const noDns: Resolver = async (host) => {
  throw new Error(`unexpected DNS lookup for ${host}`);
};

function table(map: Record<string, string[]>): Resolver {
  return async (host) => {
    const addrs = map[host];
    if (!addrs) throw new Error(`ENOTFOUND ${host}`);
    return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

async function code(p: Promise<unknown>): Promise<SafeFetchErrorCode | 'resolved'> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    if (e instanceof SafeFetchError) return e.code;
    throw e;
  }
}

describe('safeFetch: URL vetting', () => {
  it('is https-only (http only for test-only allow-listed origins)', async () => {
    expect(await code(safeFetch('http://example.com/card.json', { resolve: noDns }))).toBe('SCHEME_NOT_ALLOWED');
    for (const u of ['file:///etc/passwd', 'ftp://example.com/x', 'gopher://example.com/', 'javascript:alert(1)', 'data:,hi', 'ws://example.com/']) {
      expect(await code(safeFetch(u, { resolve: noDns })), u).toBe('SCHEME_NOT_ALLOWED');
    }
    expect(await code(safeFetch('not a url'))).toBe('BAD_URL');
    expect(await code(safeFetch('https://[fe80::1%25en0]/'))).toBe('BAD_URL');
  });

  it('refuses URLs with credentials and forbidden headers', async () => {
    expect(await code(safeFetch('https://user:pw@example.com/', { resolve: noDns }))).toBe('CREDENTIALS_IN_URL');
    expect(await code(safeFetch('https://example.com/', { resolve: noDns, headers: { Cookie: 'a=b' } }))).toBe('BAD_OPTION');
    expect(await code(safeFetch('https://example.com/', { resolve: noDns, headers: { host: 'internal' } }))).toBe('BAD_OPTION');
  });

  it('refuses blocked IP literals, including every IPv4 spelling the URL parser normalises', async () => {
    const urls = [
      'https://127.0.0.1/',
      'https://127.1/',
      'https://0x7f.0.0.1/',
      'https://2130706433/',
      'https://017700000001/',
      'https://0.0.0.0/',
      'https://10.0.0.5/',
      'https://100.64.1.1/',
      'https://169.254.169.254/latest/meta-data/',
      'https://192.168.0.1:8443/',
      'https://224.0.0.251/',
      'https://[::1]/',
      'https://[::]/',
      'https://[::ffff:127.0.0.1]/',
      'https://[::ffff:a9fe:a9fe]/',
      'https://[64:ff9b::a00:1]/',
      'https://[fe80::1]/',
      'https://[fd00::1]/',
      'https://[ff02::1]/',
    ];
    for (const u of urls) expect(await code(safeFetch(u, { resolve: noDns })), u).toBe('BLOCKED_ADDRESS');
  });

  it('refuses names that resolve to non-public addresses, if ANY answer is non-public', async () => {
    const resolve = table({
      'loopback.test': ['127.0.0.1'],
      'private.test': ['10.1.2.3'],
      'cgnat.test': ['100.100.100.100'],
      'linklocal.test': ['169.254.0.1'],
      'v6loop.test': ['::1'],
      'mapped.test': ['::ffff:192.168.1.1'],
      'ula.test': ['fc00::5'],
      'mixed.test': ['93.184.216.34', '10.0.0.1'],
      'mixed6.test': ['2606:4700:4700::1111', 'fe80::1'],
      'multicast.test': ['239.1.1.1'],
      'zero.test': ['0.0.0.0'],
    });
    for (const host of ['loopback', 'private', 'cgnat', 'linklocal', 'v6loop', 'mapped', 'ula', 'mixed', 'mixed6', 'multicast', 'zero']) {
      expect(await code(safeFetch(`https://${host}.test/card.json`, { resolve })), host).toBe('BLOCKED_ADDRESS');
    }
  });

  it('reports DNS failures', async () => {
    expect(await code(safeFetch('https://nowhere.test/', { resolve: table({}) }))).toBe('DNS_FAILED');
    expect(await code(safeFetch('https://empty.test/', { resolve: table({ 'empty.test': [] }) }))).toBe('DNS_FAILED');
  });
});

describe('safeFetch: pinned connections', () => {
  it('fetches exact bytes from an allow-listed test origin', async () => {
    const body = Buffer.from('{"name":"card"}\n');
    const s = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-a': 'b' });
      res.end(body);
    });
    const r = await safeFetch(`${s.origin}/card.json`, { testOnlyAllowOrigins: [s.origin], resolve: noDns });
    expect(r.status).toBe(200);
    expect(Buffer.from(r.body).equals(body)).toBe(true);
    expect(r.headers['content-type']).toBe('application/json');
    expect(r.address).toBe('127.0.0.1');
    expect(r.redirects).toEqual([]);
  });

  it('resolves once and connects to the pinned address (DNS rebinding)', async () => {
    const s = await serve((_req, res) => res.end('ok'));
    let lookups = 0;
    const rebinding: Resolver = async () => {
      lookups++;
      // First answer is the test server; any later answer would point somewhere else.
      return [{ address: lookups === 1 ? '127.0.0.1' : '10.66.66.66', family: 4 }];
    };
    const origin = `http://rebind.test:${s.port}`;
    const r = await safeFetch(`${origin}/card.json`, { testOnlyAllowOrigins: [origin], resolve: rebinding });
    expect(Buffer.from(r.body).toString()).toBe('ok');
    expect(lookups).toBe(1);
    expect(s.hits).toEqual([{ url: '/card.json', host: `rebind.test:${s.port}` }]);
  });

  it('returns non-2xx responses rather than throwing', async () => {
    const s = await serve((_req, res) => {
      res.writeHead(404);
      res.end('missing');
    });
    const r = await safeFetch(`${s.origin}/x`, { testOnlyAllowOrigins: [s.origin] });
    expect(r.status).toBe(404);
  });
});

describe('safeFetch: redirects', () => {
  it('follows same-origin redirects up to the limit and records each hop', async () => {
    const s = await serve((req, res) => {
      const n = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('n') ?? '0');
      if (n > 0) {
        res.writeHead(n % 2 ? 302 : 307, { location: `/hop?n=${n - 1}` });
        res.end();
      } else res.end('done');
    });
    const opts = { testOnlyAllowOrigins: [s.origin], resolve: noDns };
    const ok = await safeFetch(`${s.origin}/hop?n=3`, opts);
    expect(Buffer.from(ok.body).toString()).toBe('done');
    expect(ok.redirects).toHaveLength(3);
    expect(ok.url).toBe(`${s.origin}/hop?n=0`);
    expect(await code(safeFetch(`${s.origin}/hop?n=4`, opts))).toBe('TOO_MANY_REDIRECTS');
    expect(await code(safeFetch(`${s.origin}/hop?n=2`, { ...opts, maxRedirects: 1 }))).toBe('TOO_MANY_REDIRECTS');
  });

  it('re-vets every hop: a redirect to a private or non-allow-listed target is refused before connecting', async () => {
    const inner = await serve((_req, res) => res.end('secret'));
    const targets: Record<string, string> = {
      '/to-other-port': `http://127.0.0.1:${inner.port}/`,
      '/to-metadata': 'https://169.254.169.254/latest/meta-data/',
      '/to-internal-name': 'https://internal.test/admin',
      '/to-mapped': `https://[::ffff:127.0.0.1]:${inner.port}/`,
      '/to-loopback-https': `https://127.0.0.1:${inner.port}/`,
      '/to-file': 'file:///etc/passwd',
      '/bad-location': 'http://[::1',
    };
    const outer = await serve((req, res) => {
      res.writeHead(302, { location: targets[req.url ?? ''] ?? '/' });
      res.end();
    });
    const opts = { testOnlyAllowOrigins: [outer.origin], resolve: table({ 'internal.test': ['192.168.10.10'] }) };
    expect(await code(safeFetch(`${outer.origin}/to-other-port`, opts))).toBe('SCHEME_NOT_ALLOWED');
    expect(await code(safeFetch(`${outer.origin}/to-metadata`, opts))).toBe('BLOCKED_ADDRESS');
    expect(await code(safeFetch(`${outer.origin}/to-internal-name`, opts))).toBe('BLOCKED_ADDRESS');
    expect(await code(safeFetch(`${outer.origin}/to-mapped`, opts))).toBe('BLOCKED_ADDRESS');
    expect(await code(safeFetch(`${outer.origin}/to-loopback-https`, opts))).toBe('BLOCKED_ADDRESS');
    expect(await code(safeFetch(`${outer.origin}/to-file`, opts))).toBe('SCHEME_NOT_ALLOWED');
    expect(await code(safeFetch(`${outer.origin}/bad-location`, opts))).toBe('BAD_REDIRECT');
    expect(inner.hits).toEqual([]);
  });
});

describe('safeFetch: size and time limits', () => {
  it('accepts exactly 64 KiB and refuses one byte more (declared or streamed)', async () => {
    const s = await serve((req, res) => {
      const n = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('n'));
      if (req.url?.startsWith('/chunked')) {
        res.writeHead(200);
        for (let sent = 0; sent < n; sent += 1000) res.write(Buffer.alloc(Math.min(1000, n - sent), 97));
        res.end();
      } else {
        res.writeHead(200, { 'content-length': String(n) });
        res.end(Buffer.alloc(n, 97));
      }
    });
    const opts = { testOnlyAllowOrigins: [s.origin] };
    expect((await safeFetch(`${s.origin}/fixed?n=65536`, opts)).body).toHaveLength(65536);
    expect(await code(safeFetch(`${s.origin}/fixed?n=65537`, opts))).toBe('TOO_LARGE');
    expect((await safeFetch(`${s.origin}/chunked?n=65536`, opts)).body).toHaveLength(65536);
    expect(await code(safeFetch(`${s.origin}/chunked?n=65537`, opts))).toBe('TOO_LARGE');
    expect(await code(safeFetch(`${s.origin}/chunked?n=2001`, { ...opts, maxBytes: 2000 }))).toBe('TOO_LARGE');
  });

  it('times out a server that stalls before headers or mid-body', async () => {
    const s = await serve((req, res) => {
      if (req.url === '/drip') {
        res.writeHead(200);
        res.write('{');
        // never ends
      }
      // '/stall': never responds
    });
    const opts = { testOnlyAllowOrigins: [s.origin], timeoutMs: 300 };
    const t0 = Date.now();
    expect(await code(safeFetch(`${s.origin}/stall`, opts))).toBe('TIMEOUT');
    expect(await code(safeFetch(`${s.origin}/drip`, opts))).toBe('TIMEOUT');
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('times out a slow DNS answer', async () => {
    const slow: Resolver = () => new Promise(() => undefined); // never answers
    expect(await code(safeFetch('https://slow.test/', { resolve: slow, timeoutMs: 100 }))).toBe('TIMEOUT');
  });

  it('honours a caller abort', async () => {
    const s = await serve(() => undefined);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    expect(await code(safeFetch(`${s.origin}/`, { testOnlyAllowOrigins: [s.origin], signal: ac.signal }))).toBe('ABORTED');
  });
});
