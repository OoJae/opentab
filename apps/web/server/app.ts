/**
 * The production web server: serves the Vite build with an SPA fallback, `/config.json` from the
 * environment, `/healthz`, and strict security headers on every response.
 *
 *   GET /healthz        { status: "ok" }
 *   GET /config.json    the runtime configuration (no-store)
 *   GET /evidence/*     run records from the evidence directory, when it exists (server/evidence.ts)
 *   GET /ci/cards/*     CI agent cards from the CI card directory, when it exists (server/ciCards.ts)
 *   GET /agents.json    what the server reads about OpenTab's agents for the pages, when it is given
 *                       a source (server/agents.ts)
 *   GET /catalogs.json  each registered seller's terms document (its catalog) for /sellers, when it
 *                       is given a source (server/catalogs.ts)
 *   GET /assets/*       hashed build assets (immutable)
 *   GET /<file>         other files from the build (1 hour)
 *   GET /<route>        index.html (no-store) for every path the app has a page for (src/routes.ts)
 *
 * Anything else is 404: a missing file; a path with a segment that starts with a dot (`/.git/config`,
 * `/.env`), whatever the method; and an extension-less path the app has no page for, which gets
 * index.html with status 404 so a person still sees the app's "Page not found" page.
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import type { AgentReads } from '../src/lib/agentReads.js';
import type { SellerCatalogs } from '../src/lib/sellerCatalogs.js';
import { matchRoute } from '../src/routes.js';
import type { RuntimeConfig } from '../src/runtimeConfig.js';
import { agentReadRoutes } from './agents.js';
import { sellerCatalogRoutes } from './catalogs.js';
import { connectOrigins } from './config.js';
import { ciCardRoutes } from './ciCards.js';
import { evidenceRoutes } from './evidence.js';
import type { Logger } from './log.js';

export interface WebServerOptions {
  readonly runtime: RuntimeConfig;
  /** Directory holding the Vite build (index.html and assets/). */
  readonly distDir: string;
  /**
   * Directory of the run records served under `/evidence/`. When it is unset or does not exist,
   * `/evidence/*` is served from the build like any other file.
   */
  readonly evidenceDir?: string | null;
  /**
   * Directory of the CI agent cards served under `/ci/cards/` (the bytes CI agents pin with
   * setAgentURI). When it is unset or does not exist, `/ci/cards/*` is 404 like any missing file.
   */
  readonly ciCardsDir?: string | null;
  /**
   * The source of `GET /agents.json` (server/agentsLive.ts: cached live reads of OpenTab's agents).
   * Without one, `/agents.json` is 404 like any missing file.
   */
  readonly agentReads?: (() => Promise<AgentReads>) | null;
  /**
   * The source of `GET /catalogs.json` (server/catalogsLive.ts: cached live reads of the registered
   * sellers' terms documents). Without one, `/catalogs.json` is 404 like any missing file.
   */
  readonly sellerCatalogs?: (() => Promise<SellerCatalogs>) | null;
  readonly logger: Logger;
  readonly now?: () => number;
}

/**
 * The Content-Security-Policy: scripts and styles only from this origin (no inline script, no eval;
 * `wasm-unsafe-eval` lets the wallet SDK compile its WebAssembly), API calls only to the configured
 * services, and no framing.
 */
export function contentSecurityPolicy(runtime: RuntimeConfig): string {
  const origins = connectOrigins(runtime);
  const directives = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${["'self'", ...origins].join(' ')}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ];
  if (origins.every((o) => o.startsWith('https://'))) directives.push('upgrade-insecure-requests');
  return directives.join('; ');
}

/** Headers set on every response. */
export function securityHeaders(runtime: RuntimeConfig): Readonly<Record<string, string>> {
  return {
    'Content-Security-Policy': contentSecurityPolicy(runtime),
    'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
  };
}

const ROUTE_CLASSES: ReadonlySet<string> = new Set(['', 'assets', 'line', 'close', 'init', 'build', 'guides', 'dashboard', 'standing', 'statement', 'sellers', 'brand', 'verify', 'agents', 'agents.json', 'catalogs.json', 'evidence', 'ci', 'config.json', 'healthz']);

/** The first path segment, for logs: paths can carry account addresses, which are not logged. */
export function routeClass(path: string): string {
  const first = path.split('/')[1] ?? '';
  return ROUTE_CLASSES.has(first) ? `/${first}` : 'other';
}

/** True when the last path segment has a file extension (`/assets/x.js`, `/favicon.svg`). */
function looksLikeFile(path: string): boolean {
  return /\.[A-Za-z0-9]{1,8}$/.test(path.split('/').at(-1) ?? '');
}

/** True when a path segment starts with a dot (`/.git/config`, `/.env`, `/%2e%2e/x`): never a page of the app. */
export function hasDotSegment(path: string): boolean {
  return path.split('/').some((raw) => {
    let segment = raw;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      // A malformed escape is checked as it is.
    }
    return segment.startsWith('.');
  });
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function createWebServer(opts: WebServerOptions): Hono {
  const now = opts.now ?? Date.now;
  const indexHtml = readFileSync(join(opts.distDir, 'index.html'), 'utf8');
  const evidenceDir = opts.evidenceDir !== undefined && opts.evidenceDir !== null && isDirectory(opts.evidenceDir) ? opts.evidenceDir : null;
  const ciCardsDir = opts.ciCardsDir !== undefined && opts.ciCardsDir !== null && isDirectory(opts.ciCardsDir) ? opts.ciCardsDir : null;
  const headers = securityHeaders(opts.runtime);
  const configBody = JSON.stringify(opts.runtime);
  const app = new Hono();

  app.use('*', async (c, next) => {
    const started = now();
    await next();
    for (const [name, value] of Object.entries(headers)) c.header(name, value);
    if (c.res.headers.get('Cache-Control') === null) {
      const path = c.req.path;
      c.header('Cache-Control', c.res.status === 200 && path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
    }
    opts.logger.info('request', { method: c.req.method, route: routeClass(c.req.path), status: c.res.status, ms: now() - started });
  });

  app.onError((err, c) => {
    opts.logger.error('unhandled_error', { name: err.name });
    return c.text('Internal Server Error', 500, { 'Cache-Control': 'no-store' });
  });

  const notFound = (c: Context): Response => c.text('Not Found', 404, { 'Cache-Control': 'no-store' });

  // Dot-paths (`/.git/config`, `/.env`) are 404 for every method, before any route or file.
  app.use('*', async (c, next) => {
    if (hasDotSegment(c.req.path)) return notFound(c);
    await next();
  });

  app.get('/healthz', (c) => c.json({ status: 'ok' }, 200, { 'Cache-Control': 'no-store' }));

  app.get('/config.json', (c) =>
    c.body(configBody, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }),
  );

  const spa = (c: Context): Response => c.html(indexHtml, 200, { 'Cache-Control': 'no-store' }) as Response;
  app.get('/', spa);
  app.get('/index.html', spa);

  if (evidenceDir !== null) evidenceRoutes(app, evidenceDir);
  if (ciCardsDir !== null) ciCardRoutes(app, ciCardsDir);
  if (opts.agentReads !== undefined && opts.agentReads !== null) agentReadRoutes(app, opts.agentReads, opts.logger);
  if (opts.sellerCatalogs !== undefined && opts.sellerCatalogs !== null) sellerCatalogRoutes(app, opts.sellerCatalogs, opts.logger);

  app.use('*', serveStatic({ root: opts.distDir }));

  app.get('*', (c) => {
    if (looksLikeFile(c.req.path)) return notFound(c);
    // A path the app has no page for: the app's own not-found page, with a 404 status.
    if (matchRoute(c.req.path).name === 'notFound') return c.html(indexHtml, 404, { 'Cache-Control': 'no-store' }) as Response;
    return spa(c);
  });

  app.all('*', (c) => c.text('Method Not Allowed', 405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }));

  return app;
}
