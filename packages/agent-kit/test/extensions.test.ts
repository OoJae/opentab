/**
 * A2A extensions on the JSON-RPC route (§4.6, and A2A's extensions topic for the echoed header):
 * activation by the `A2A-Extensions` header, the extension answering the messages it claims in
 * place of a skill, the echoed header, and the card declaring every extension served.
 */
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  A2A_ERROR,
  type A2aExtension,
  type A2aExtensionRequest,
  type A2aRouteOptions,
  a2aRoute,
  activatedExtensions,
  CCD_TAB_EXTENSION_URI,
  createAgentApp,
  parseAgentCard,
  silentLogger,
} from '../src/index.js';
import { cardBytes, cardObject, echoSkill } from './fixtures.js';

const URI = CCD_TAB_EXTENSION_URI;
type Rpc = { jsonrpc: string; id: unknown; result?: { message: Record<string, unknown> }; error?: { code: number; message: string } };

/** An extension claiming messages with `metadata[URI].op === 'ping'`, answering with what it saw. */
function pingExtension(seen: A2aExtensionRequest[] = [], over: Partial<A2aExtension> = {}): A2aExtension {
  return {
    uri: URI,
    claims: (m) => {
      const meta = m.metadata?.[URI] as { op?: unknown } | undefined;
      return meta?.op === 'ping';
    },
    handle: (req) => {
      seen.push(req);
      return { parts: [{ data: { pong: req.message.parts.length }, mediaType: 'application/json' }], metadata: { [URI]: { op: 'pong' } } };
    },
    ...over,
  };
}

function makeApp(extensions: readonly A2aExtension[], opts: Partial<A2aRouteOptions> = {}): Hono {
  const app = new Hono();
  a2aRoute(app, { skills: [echoSkill()], extensions, ...opts });
  return app;
}

function ping(extra: Record<string, unknown> = {}) {
  return {
    jsonrpc: '2.0',
    id: 'p-1',
    method: 'SendMessage',
    params: { message: { messageId: 'm-1', role: 'ROLE_USER', parts: [{ data: { x: 1 }, mediaType: 'application/json' }], metadata: { [URI]: { op: 'ping' } }, ...extra } },
  };
}

async function post(app: Hono, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return app.request('/a2a/v1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...headers },
    body: JSON.stringify(body),
  });
}

describe('activatedExtensions', () => {
  it('reads a comma-separated list, trimming and dropping empty entries', () => {
    expect([...activatedExtensions(` ${URI} , https://x.example/ext/v1,,`)]).toEqual([URI, 'https://x.example/ext/v1']);
    expect(activatedExtensions(undefined).size).toBe(0);
    expect(activatedExtensions(Array.from({ length: 40 }, (_, i) => `urn:x:${i}`).join(',')).size).toBe(16);
  });
});

describe('a2aRoute: extensions', () => {
  it('answers a claimed message from the activated extension and echoes A2A-Extensions', async () => {
    const seen: A2aExtensionRequest[] = [];
    const app = makeApp([pingExtension(seen)]);
    const res = await post(app, ping(), { 'a2a-extensions': `https://other.example/ext/v1, ${URI}`, 'x-forwarded-for': '203.0.113.7' });
    expect(res.status).toBe(200);
    expect(res.headers.get('a2a-extensions')).toBe(URI);
    const r = (await res.json()) as Rpc;
    expect(r.id).toBe('p-1');
    expect(r.result?.message).toMatchObject({
      role: 'ROLE_AGENT',
      parts: [{ data: { pong: 1 }, mediaType: 'application/json' }],
      metadata: { [URI]: { op: 'pong' } },
      extensions: [URI],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.uri).toBe(URI);
    expect(seen[0]?.headers.get('x-forwarded-for')).toBe('203.0.113.7');
  });

  it('never consults an extension the request did not activate', async () => {
    const claims = vi.fn(() => true);
    const app = makeApp([pingExtension([], { claims })]);
    const res = await post(app, ping());
    expect(res.headers.get('a2a-extensions')).toBeNull();
    const r = (await res.json()) as Rpc;
    // The only skill answers instead.
    expect((r.result?.message['parts'] as unknown[])[0]).toEqual({ text: 'echo:' });
    expect(claims).not.toHaveBeenCalled();
  });

  it('sends an activated message the extension does not claim to the skills', async () => {
    const app = makeApp([pingExtension()]);
    const res = await post(app, ping({ metadata: { [URI]: { op: 'other' } } }), { 'a2a-extensions': URI });
    expect(res.headers.get('a2a-extensions')).toBe(URI);
    const r = (await res.json()) as Rpc;
    expect(r.result?.message['extensions']).toBeUndefined();
    expect((r.result?.message['parts'] as unknown[])[0]).toEqual({ text: 'echo:' });
  });

  it('treats a claims() that throws as no claim', async () => {
    const app = makeApp([pingExtension([], { claims: () => { throw new Error('boom'); } })]);
    const r = (await (await post(app, ping(), { 'a2a-extensions': URI })).json()) as Rpc;
    expect((r.result?.message['parts'] as unknown[])[0]).toEqual({ text: 'echo:' });
  });

  it('keeps the envelope checks: role, task ids and output modes', async () => {
    const app = makeApp([pingExtension()]);
    const h = { 'a2a-extensions': URI };
    expect(((await (await post(app, ping({ role: 'ROLE_AGENT' }), h)).json()) as Rpc).error?.code).toBe(A2A_ERROR.INVALID_PARAMS);
    expect(((await (await post(app, ping({ taskId: 't' }), h)).json()) as Rpc).error?.code).toBe(A2A_ERROR.TASK_NOT_FOUND);
    const textOnly = { ...ping(), params: { ...ping().params, configuration: { acceptedOutputModes: ['text/plain'] } } };
    expect(((await (await post(app, textOnly, h)).json()) as Rpc).error?.code).toBe(A2A_ERROR.CONTENT_TYPE_NOT_SUPPORTED);
  });

  it('validates the reply and hides handler errors, under the route timeout', async () => {
    const log = vi.fn();
    const h = { 'a2a-extensions': URI };
    const bad = makeApp([pingExtension([], { handle: () => ({ parts: [{ data: 1, extra: true }] }) as never })], { log });
    expect(((await (await post(bad, ping(), h)).json()) as Rpc).error).toEqual({ code: A2A_ERROR.INTERNAL_ERROR, message: 'Internal error' });
    expect(log).toHaveBeenCalledWith('error', 'a2a skill returned an invalid reply', expect.objectContaining({ extension: URI }));
    const throwing = makeApp([pingExtension([], { handle: () => { throw new Error('secret detail'); } })]);
    expect(((await (await post(throwing, ping(), h)).json()) as Rpc).error).toEqual({ code: A2A_ERROR.INTERNAL_ERROR, message: 'Internal error' });
    const slow = makeApp([pingExtension([], { handle: () => new Promise(() => undefined) })], { timeoutMs: 20 });
    expect(((await (await post(slow, ping(), h)).json()) as Rpc).error?.message).toMatch(/did not answer in time/);
  });

  it('validates the extension set at registration', () => {
    const card = parseAgentCard(cardObject());
    if (!card.ok) throw new Error('fixture card invalid');
    expect(() => makeApp([pingExtension(), pingExtension()])).toThrow(/duplicate extension/);
    expect(() => makeApp([pingExtension([], { uri: '' })])).toThrow(/invalid extension uri/);
    expect(() => makeApp([pingExtension([], { uri: 'urn:a,urn:b' })])).toThrow(/invalid extension uri/);
    expect(() => makeApp([pingExtension([], { uri: 'urn:not-in-card' })], { card: card.card })).toThrow(/not declared in the agent card/);
    expect(() => makeApp([pingExtension()], { card: card.card })).not.toThrow();
  });

  it('is wired through createAgentApp', async () => {
    const app = createAgentApp({ name: 'meter', card: cardBytes(), skills: [echoSkill()], a2a: { extensions: [pingExtension()] }, log: silentLogger });
    const res = await app.request('/a2a/v1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0', 'a2a-extensions': URI },
      body: JSON.stringify(ping()),
    });
    expect(res.headers.get('a2a-extensions')).toBe(URI);
    expect(((await res.json()) as Rpc).result?.message['metadata']).toEqual({ [URI]: { op: 'pong' } });
  });
});
