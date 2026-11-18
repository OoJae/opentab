/** Hono binding of the handshake route. */
import { type Context, type Handler, Hono } from 'hono';
import type { HandshakeHttpHandler } from './http.js';
import { HANDSHAKE_PATH } from './wire.js';

export interface HonoHandshakeOptions {
  /**
   * The client identity used by the per-source limit. Default: the socket's remote address under
   * `@hono/node-server`, otherwise `"unknown"`. Behind a proxy, derive it from a header the proxy
   * sets and the client cannot.
   */
  readonly sourceOf?: (c: Context) => string;
}

/** The remote address `@hono/node-server` exposes as `c.env.incoming.socket.remoteAddress`. */
export function nodeSocketSource(c: Context): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const address = env?.incoming?.socket?.remoteAddress;
  return typeof address === 'string' && address !== '' ? address : 'unknown';
}

/** A Hono handler for the handshake, to mount at {@link HANDSHAKE_PATH} for every method. */
export function handshakeHonoHandler(handler: HandshakeHttpHandler, options: HonoHandshakeOptions = {}): Handler {
  const sourceOf = options.sourceOf ?? nodeSocketSource;
  return (c) => handler.fetch(c.req.raw, sourceOf(c));
}

/** A Hono app serving the handshake at `/.well-known/ccd-tab/handshake`; mount it with `app.route('/', ...)`. */
export function handshakeRoutes(handler: HandshakeHttpHandler, options: HonoHandshakeOptions = {}): Hono {
  const app = new Hono();
  app.all(HANDSHAKE_PATH, handshakeHonoHandler(handler, options));
  return app;
}
