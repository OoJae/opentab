import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contentSecurityPolicy, createWebServer, routeClass } from '../server/app.js';
import { ConfigError, connectOrigins, DEFAULT_NODE_URL, loadServerConfig } from '../server/config.js';
import { jsonLogger } from '../server/log.js';
import { runtimeConfig } from './fakes.js';

const env = {
  INDEXER_URL: 'https://indexer.opentab.example',
  FACILITATOR_URL: 'https://facilitator.opentab.example/',
  VERIFIER_URL: 'https://verifier.opentab.example',
  BUREAU_INDEX: '13064',
};

describe('loadServerConfig', () => {
  it('reads the environment with defaults', () => {
    const c = loadServerConfig(env);
    expect(c.port).toBe(8080);
    expect(c.host).toBe('0.0.0.0');
    expect(c.runtime).toEqual({
      network: 'testnet',
      indexerUrl: 'https://indexer.opentab.example',
      facilitatorUrl: 'https://facilitator.opentab.example',
      verifierUrl: 'https://verifier.opentab.example',
      bureauIndex: '13064',
      evidenceUrl: null,
      nodeUrl: DEFAULT_NODE_URL,
      scoutUrl: null,
    });
    expect(c.distDir.endsWith(join('apps', 'web', 'dist'))).toBe(true);
  });

  it('reads PORT, DIST_DIR and EVIDENCE_URL', () => {
    const c = loadServerConfig({ ...env, PORT: '3000', DIST_DIR: '/srv/web', EVIDENCE_URL: 'https://evidence.opentab.example/demo.json' });
    expect(c.port).toBe(3000);
    expect(c.distDir).toBe('/srv/web');
    expect(c.runtime.evidenceUrl).toBe('https://evidence.opentab.example/demo.json');
  });

  it('treats empty variables as unset', () => {
    expect(loadServerConfig({ ...env, EVIDENCE_URL: '', PORT: '' }).port).toBe(8080);
    expect(loadServerConfig({ ...env, SCOUT_URL: '' }).runtime.scoutUrl).toBeNull();
  });

  it('reads SCOUT_URL, which turns on the verify page\'s live runs', () => {
    expect(loadServerConfig({ ...env, SCOUT_URL: 'https://scout.opentab.example/' }).runtime.scoutUrl).toBe('https://scout.opentab.example');
  });

  it.each([
    ['a missing indexer', { INDEXER_URL: undefined }, 'INDEXER_URL'],
    ['an insecure verifier', { VERIFIER_URL: 'http://verifier.opentab.example' }, 'VERIFIER_URL'],
    ['a bad bureau index', { BUREAU_INDEX: '-1' }, 'BUREAU_INDEX'],
    ['mainnet', { NETWORK: 'mainnet' }, 'NETWORK'],
    ['a bad port', { PORT: '70000' }, 'PORT'],
    ['an insecure Scout', { SCOUT_URL: 'http://verifier.opentab.example' }, 'SCOUT_URL'],
  ])('refuses %s and names the variable without its value', (_n, patch, name) => {
    let error: unknown;
    try {
      loadServerConfig({ ...env, ...patch });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain('verifier.opentab.example');
  });

  it('lists the distinct API origins for connect-src, the node included', () => {
    expect(connectOrigins({ ...runtimeConfig, facilitatorUrl: 'https://indexer.opentab.example/fac' })).toEqual([
      'https://indexer.opentab.example',
      'https://node.opentab.example:20000',
      'https://verifier.opentab.example',
    ]);
    expect(connectOrigins({ ...runtimeConfig, evidenceUrl: 'https://cdn.opentab.example/demo.json' })).toContain('https://cdn.opentab.example');
    expect(connectOrigins({ ...runtimeConfig, scoutUrl: 'https://scout.opentab.example' })).toContain('https://scout.opentab.example');
  });
});

describe('contentSecurityPolicy', () => {
  it('allows no inline script, no eval and no framing', () => {
    const csp = contentSecurityPolicy(runtimeConfig);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toMatch(/'unsafe-eval'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain(
      "connect-src 'self' https://facilitator.opentab.example https://indexer.opentab.example https://node.opentab.example:20000 https://verifier.opentab.example",
    );
    expect(csp).toContain('upgrade-insecure-requests');
  });

  it('does not upgrade requests when a local http service is configured', () => {
    expect(contentSecurityPolicy({ ...runtimeConfig, indexerUrl: 'http://localhost:8090' })).not.toContain('upgrade-insecure-requests');
  });
});

describe('createWebServer', () => {
  let dist: string;
  const lines: string[] = [];
  let app: ReturnType<typeof createWebServer>;

  beforeAll(() => {
    dist = mkdtempSync(join(tmpdir(), 'opentab-web-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>OpenTab</title><div id="root"></div>');
    writeFileSync(join(dist, 'assets', 'index-abc.js'), 'console.log(1)');
    writeFileSync(join(dist, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    app = createWebServer({ runtime: runtimeConfig, distDir: dist, logger: jsonLogger((l) => lines.push(l)), now: () => 0 });
  });

  afterAll(() => rmSync(dist, { recursive: true, force: true }));

  const expectSecurityHeaders = (res: Response): void => {
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('strict-transport-security')).toMatch(/^max-age=\d+; includeSubDomains$/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  };

  it('serves /healthz', async () => {
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expectSecurityHeaders(res);
  });

  it('serves /config.json from the environment, uncached', async () => {
    const res = await app.request('/config.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual(runtimeConfig);
    expectSecurityHeaders(res);
  });

  it('serves hashed assets as immutable', async () => {
    const res = await app.request('/assets/index-abc.js');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('console.log(1)');
    expect(res.headers.get('cache-control')).toContain('immutable');
    expectSecurityHeaders(res);
  });

  it('serves other files with a short cache', async () => {
    const res = await app.request('/favicon.svg');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
  });

  it.each(['/', '/index.html', '/line/7', '/standing/abc', '/verify', '/dashboard/', '/init', '/build', '/guides/agent-wallet'])('falls back to index.html for %s', async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<div id="root">');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(res);
  });

  it.each(['/.git/config', '/.git/HEAD', '/.env', '/.well-known/security.txt', '/assets/.secret', '/%2egit/config'])('answers 404 for the dot-path %s, whatever the method', async (path) => {
    for (const method of ['GET', 'HEAD', 'POST']) {
      const res = await app.request(path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expectSecurityHeaders(res);
    }
    expect(await (await app.request(path)).text()).not.toContain('<div id="root">');
  });

  it.each(['/wp-admin', '/nowhere', '/line', '/init/extra', '/close', '/close/5/x', '/guides/other', '/verify/a/b', '/admin/config'])('answers 404 for %s, a path the app has no page for, with its not-found page', async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(404);
    // index.html, so a person who follows a wrong link still sees the app's "Page not found" page.
    expect(await res.text()).toContain('<div id="root">');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expectSecurityHeaders(res);
  });

  it.each(['/agents', '/verify/2026-11-28-hosted-211449Z', '/verify/not-an-id', '/standing', '/line/1494', '/statement/3', '/sellers', '/close/5'])('still answers 200 for the client route %s', async (path) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<div id="root">');
  });

  it('answers 404 for a missing file', async () => {
    const res = await app.request('/assets/missing.js');
    expect(res.status).toBe(404);
    expectSecurityHeaders(res);
  });

  it('does not serve files outside the build', async () => {
    for (const path of ['/../package.json', '/assets/..%2f..%2fpackage.json', '/%2e%2e/package.json']) {
      const res = await app.request(path);
      expect(await res.text()).not.toContain('"name"');
    }
  });

  it('refuses other methods', async () => {
    const res = await app.request('/config.json', { method: 'POST' });
    expect(res.status).toBe(405);
    expectSecurityHeaders(res);
  });

  it('logs JSON lines without paths that carry data', async () => {
    lines.length = 0;
    await app.request('/standing/3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG?x=1');
    const entry = JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
    expect(entry).toMatchObject({ level: 'info', event: 'request', method: 'GET', route: '/standing', status: 200 });
    expect(lines.join('\n')).not.toContain('3dEYKfpW');
  });

  it('classifies routes for logs', () => {
    expect(routeClass('/line/7')).toBe('/line');
    expect(routeClass('/build')).toBe('/build');
    expect(routeClass('/close/5')).toBe('/close');
    expect(routeClass('/guides/agent-wallet')).toBe('/guides');
    expect(routeClass('/statement/3')).toBe('/statement');
    expect(routeClass('/sellers')).toBe('/sellers');
    expect(routeClass('/')).toBe('/');
    expect(routeClass('/wp-admin')).toBe('other');
  });

  it('fails at start-up without a build', () => {
    expect(() => createWebServer({ runtime: runtimeConfig, distDir: join(dist, 'nope'), logger: jsonLogger(() => undefined) })).toThrow();
  });
});
