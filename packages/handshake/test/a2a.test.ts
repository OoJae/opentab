/**
 * The A2A JSON-RPC binding (spec §5.1): the buyer's `a2aTransport` against the seller's
 * `a2aHandshakeExtension` over the same responder as the HTTP binding. The A2A endpoint here is a
 * minimal JSON-RPC server with agent-kit's extension semantics (activation by `A2A-Extensions`,
 * `claims`, an agent Message answer); agent-kit's own route is exercised end to end in e2e/local.
 */
import { fromHex, jcsString, signHello, toHex, utf8, verifyHello } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  A2A_HANDSHAKE_MEDIA_TYPE,
  A2A_SOURCE,
  type A2aHandshakeExtension,
  a2aAnswerToResponse,
  a2aHandshakeExtension,
  a2aHandshakeReply,
  a2aHelloBody,
  a2aTransport,
  CCD_TAB_EXTENSION_URI,
  chooseHandshakeTarget,
  createHandshakeHandler,
  declaredHandshakeBindings,
  a2aEndpointUrl,
  statesHandshakeBindings,
  gateForward,
  HANDSHAKE_PATH,
  HandshakeError,
  handshakeErrorResponse,
  type HandshakeForward,
  type HandshakeHttpHandler,
  type HandshakeHttpResponse,
  type HandshakeResponder,
  handlerForward,
  inProcessTransport,
  isA2aHello,
  lastForwardedFor,
  RESPONDER_ERRORS,
  type ResponderErrorCode,
} from '../src/index.js';
import {
  BUYER_SEED,
  baseHello,
  helloBody,
  makeInitiator,
  makeResponder,
  makeWorld,
  OTHER_SELLER_BADGE,
  REQUEST,
  SELLER_URL,
  type World,
} from './fakes.js';

const URI = CCD_TAB_EXTENSION_URI;
const SELLER_A2A_URL = 'https://seller.example/a2a/v1';
const OTHER_SELLER_A2A_URL = 'https://other-seller.example/a2a/v1';
const TRANSPORT = { timeoutMs: 1000, maxBytes: 16 * 1024 };

interface Seen {
  readonly url: string;
  readonly headers: Headers;
  readonly body: { id: string; method: string; params: { message: Record<string, unknown> & { parts: { data?: unknown; mediaType?: string }[] } } };
}

/**
 * A minimal A2A JSON-RPC endpoint with agent-kit's extension semantics: the extension answers a
 * message it claims when the request activates it; anything else is a JSON-RPC error.
 */
function a2aEndpoint(ext: A2aHandshakeExtension, seen: Seen[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = (await req.json()) as Seen['body'];
    seen.push({ url: req.url, headers: req.headers, body });
    const activated = (req.headers.get('a2a-extensions') ?? '').split(',').map((s) => s.trim());
    const message = body.params.message;
    if (!activated.includes(ext.uri) || !ext.claims(message)) {
      return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'metadata.skillId is required' } });
    }
    const reply = await ext.handle({ message, headers: req.headers });
    return Response.json(
      { jsonrpc: '2.0', id: body.id, result: { message: { messageId: 'r-1', contextId: 'c-1', role: 'ROLE_AGENT', ...reply, extensions: [ext.uri] } } },
      { headers: { 'a2a-extensions': ext.uri } },
    );
  }) as typeof fetch;
}

/** The seller: the responder behind the HTTP handler, served over A2A in process. */
function seller(world: World, publicUrls: readonly string[] = [SELLER_A2A_URL], responder?: HandshakeResponder) {
  const r = responder ?? makeResponder(world, { publicUrls });
  const handler = createHandshakeHandler(r);
  const forwarded: Uint8Array[] = [];
  const forward: HandshakeForward = (body, headers) => {
    forwarded.push(body);
    return handlerForward(handler)(body, headers);
  };
  const seen: Seen[] = [];
  const fetch = a2aEndpoint(a2aHandshakeExtension(forward), seen);
  return { responder: r, handler, forwarded, seen, transport: a2aTransport({ fetch }) };
}

function remote(code: string, status: number) {
  return expect.objectContaining({ code: 'seller_rejected', remote: expect.objectContaining({ code, status }) });
}

describe('A2A binding: round trip', () => {
  it('runs the handshake over SendMessage, with the A2A endpoint as aud.url', async () => {
    const world = makeWorld();
    const s = seller(world);
    const out = await makeInitiator(world, s.transport).open({ ...REQUEST, url: SELLER_A2A_URL });
    expect(out.url).toBe(SELLER_A2A_URL);
    expect(out.hello.aud.url).toBe(SELLER_A2A_URL);
    expect(out.openTab.agreement.handshakeHash).toEqual(out.handshakeHash);

    const [req] = s.seen;
    expect(req?.url).toBe(SELLER_A2A_URL);
    expect(req?.headers.get('a2a-version')).toBe('1.0');
    expect(req?.headers.get('a2a-extensions')).toBe(URI);
    expect(req?.headers.get('content-type')).toBe('application/json');
    expect(req?.body.method).toBe('SendMessage');
    expect(req?.body.params.message).toMatchObject({ role: 'ROLE_USER', extensions: [URI], metadata: { [URI]: { handshake: 'hello' } } });
    expect(req?.body.params.message.parts).toEqual([{ data: { hello: out.hello, sig: toHex(out.helloSig) }, mediaType: A2A_HANDSHAKE_MEDIA_TYPE }]);
  });

  it('hands the responder the exact bytes the HTTP binding would carry', async () => {
    const world = makeWorld();
    const s = seller(world);
    const out = await makeInitiator(world, s.transport).open({ ...REQUEST, url: SELLER_A2A_URL });
    const httpBody = jcsString({ hello: out.hello, sig: toHex(out.helloSig) });
    expect(new TextDecoder().decode(s.forwarded[0])).toBe(httpBody);
    // The signature is over JCS(hello), whatever JSON-RPC text carried it.
    expect('sessionKey' in out.hello.iss && verifyHello(out.hello, out.helloSig, fromHex(out.hello.iss.sessionKey, 32), { strict: true })).toBe(true);
  });

  it('answers on one responder for both bindings, sharing its nonce store', async () => {
    const world = makeWorld();
    const s = seller(world, [SELLER_URL, SELLER_A2A_URL]);
    const http = inProcessTransport(s.handler);
    const httpOut = await makeInitiator(world, http).open(REQUEST);
    const a2aOut = await makeInitiator(world, s.transport).open({ ...REQUEST, url: SELLER_A2A_URL });
    expect(httpOut.hello.aud.url).toBe(SELLER_URL);
    expect(a2aOut.hello.aud.url).toBe(SELLER_A2A_URL);

    // One envelope, sent over HTTP first, then over A2A: the second is a replay.
    const body = new TextDecoder().decode(helloBody(baseHello(world, { aud: { badge: httpOut.hello.aud.badge, url: SELLER_A2A_URL } })));
    expect((await http.post(SELLER_URL, body, TRANSPORT)).status).toBe(200);
    const replay = await s.transport.post(SELLER_A2A_URL, body, TRANSPORT);
    expect(replay.status).toBe(409);
    expect(JSON.parse(new TextDecoder().decode(replay.body))).toMatchObject({ error: 'replayed_nonce' });
  });
});

describe('A2A binding: refusals', () => {
  it('carries every responder code with the HTTP binding status and body', async () => {
    for (const code of Object.keys(RESPONDER_ERRORS) as ResponderErrorCode[]) {
      const error = new HandshakeError(code, `refused: ${code}`, {
        ...(code === 'rate_limited' ? { retryAfterSec: 7 } : {}),
        ...(code === 'owner_defaulted' ? { explain: 'https://bureau.example/why' } : {}),
      });
      const http = handshakeErrorResponse(error);
      const transport = a2aTransport({ fetch: a2aEndpoint(a2aHandshakeExtension(async () => http)) });
      const res = await transport.post(SELLER_A2A_URL, text(helloBody(baseHello(makeWorld()))), TRANSPORT);
      expect(res.status, code).toBe(RESPONDER_ERRORS[code]);
      expect(JSON.parse(text(res.body)), code).toEqual(JSON.parse(http.body));
    }
  });

  it('gives the initiator the same seller_rejected for each code as over HTTP', async () => {
    for (const code of Object.keys(RESPONDER_ERRORS) as ResponderErrorCode[]) {
      const http = handshakeErrorResponse(new HandshakeError(code, `refused: ${code}`));
      const world = makeWorld();
      const overA2a = makeInitiator(world, a2aTransport({ fetch: a2aEndpoint(a2aHandshakeExtension(async () => http)) }));
      const overHttp = makeInitiator(world, { post: async () => ({ status: http.status, contentType: 'application/json', body: utf8(http.body) }) });
      const a = await overA2a.open({ ...REQUEST, url: SELLER_A2A_URL }).catch((e: unknown) => e);
      const h = await overHttp.open(REQUEST).catch((e: unknown) => e);
      expect(a, code).toBeInstanceOf(HandshakeError);
      expect((a as HandshakeError).remote, code).toEqual((h as HandshakeError).remote);
      expect((a as HandshakeError).remote, code).toEqual({ status: RESPONDER_ERRORS[code], code, message: code === 'internal_error' ? 'internal error' : `refused: ${code}` });
    }
  });

  it('sends Retry-After as retryAfterSec', async () => {
    const reply = a2aHandshakeReply(handshakeErrorResponse(new HandshakeError('rate_limited', 'slow down', { retryAfterSec: 4 })));
    expect(reply.metadata[URI]).toEqual({ handshake: 'error', status: 429, retryAfterSec: 4 });
  });

  it('refuses a relayed hello and a wrong audience', async () => {
    const world = makeWorld();
    const s = seller(world);
    // A hello for another seller (its badge, its A2A endpoint), relayed to this one.
    await expect(makeInitiator(world, s.transport).open({ ...REQUEST, url: OTHER_SELLER_A2A_URL, sellerBadge: OTHER_SELLER_BADGE })).rejects.toEqual(
      remote('wrong_audience_badge', 403),
    );
    // This seller's badge, another URL.
    await expect(makeInitiator(world, s.transport).open({ ...REQUEST, url: 'https://evil.example/a2a/v1' })).rejects.toEqual(remote('wrong_audience_url', 403));
    // This seller's HTTP URL, while this seller answers the A2A binding only.
    await expect(makeInitiator(world, s.transport).open({ ...REQUEST, url: SELLER_URL })).rejects.toEqual(remote('wrong_audience_url', 403));
  });

  it('runs the responder checks unchanged: expiry, signature, replay, own card', async () => {
    const world = makeWorld();
    const s = seller(world);
    const post = (body: Uint8Array) => s.transport.post(SELLER_A2A_URL, text(body), TRANSPORT);
    const code = async (body: Uint8Array) => (JSON.parse(text((await post(body)).body)) as { error: string }).error;

    const stale = baseHello(world, { aud: { badge: baseHello(world).aud.badge, url: SELLER_A2A_URL } });
    world.clock.ms += 60_000;
    expect(await code(helloBody(stale))).toBe('expired');

    const hello = baseHello(world, { aud: { badge: stale.aud.badge, url: SELLER_A2A_URL } });
    const forged = utf8(jcsString({ hello, sig: toHex(signHello(hello, BUYER_SEED)).replace(/^../, '00') }));
    expect(await code(forged)).toBe('bad_signature');

    const once = helloBody(baseHello(world, { aud: { badge: stale.aud.badge, url: SELLER_A2A_URL } }));
    expect((await post(once)).status).toBe(200);
    expect(await code(once)).toBe('replayed_nonce');

    const card = { supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: 'https://elsewhere.example/a2a/v1' }] };
    const carded = seller(world, [SELLER_A2A_URL], makeResponder(world, { publicUrls: [SELLER_A2A_URL], cards: { verifiedCard: async (t) => ({ tokenId: t, json: card }) } }));
    const fresh = helloBody(baseHello(world, { aud: { badge: stale.aud.badge, url: SELLER_A2A_URL } }));
    const refused = await carded.transport.post(SELLER_A2A_URL, text(fresh), TRANSPORT);
    expect(JSON.parse(text(refused.body))).toMatchObject({ error: 'url_not_in_card' });
    const declared = seller(world, [SELLER_A2A_URL], makeResponder(world, {
      publicUrls: [SELLER_A2A_URL],
      cards: { verifiedCard: async (t) => ({ tokenId: t, json: { supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: SELLER_A2A_URL }] } }) },
    }));
    expect((await declared.transport.post(SELLER_A2A_URL, text(helloBody(baseHello(world, { aud: { badge: stale.aud.badge, url: SELLER_A2A_URL } }))), TRANSPORT)).status).toBe(200);
  });

  it('refuses a malformed part with the responder\'s invalid_hello answer, before any forward', async () => {
    const world = makeWorld();
    const s = seller(world);
    const ext = a2aHandshakeExtension(async () => {
      throw new Error('must not forward');
    });
    const envelope = JSON.parse(text(helloBody(baseHello(world)))) as unknown;
    const meta = { [URI]: { handshake: 'hello' } };
    for (const parts of [
      [],
      [{ text: 'hello' }],
      [{ data: envelope, mediaType: 'text/plain' }],
      // Exactly application/json (spec §5.1): no parameters.
      [{ data: envelope, mediaType: 'application/json; charset=utf-8' }],
      [{ data: envelope }, { data: envelope }],
    ]) {
      const reply = await ext.handle({ message: { parts, metadata: meta }, headers: new Headers() });
      expect(reply.metadata[URI]).toEqual({ handshake: 'error', status: 400 });
      expect(reply.parts[0].data).toMatchObject({ error: 'invalid_hello' });
    }
    // A part without a media type is a JSON data part.
    expect(a2aHelloBody({ parts: [{ data: envelope }] })).toBeInstanceOf(Uint8Array);
    expect(s.forwarded).toEqual([]);
  });
});

describe('A2A binding: what the buyer refuses', () => {
  const answer = (body: unknown, status = 200): typeof fetch => (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const fixedId = () => 'id-1';
  const post = (endpoint: typeof fetch) => a2aTransport({ fetch: endpoint, randomId: fixedId }).post(SELLER_A2A_URL, '{"hello":{},"sig":""}', TRANSPORT);
  const accept = (over: Record<string, unknown> = {}) => ({
    jsonrpc: '2.0',
    id: 'id-1',
    result: { message: { role: 'ROLE_AGENT', parts: [{ data: { accept: {}, sig: '' }, mediaType: 'application/json' }], metadata: { [URI]: { handshake: 'accept' } }, ...over } },
  });

  it('reads an accept and an error answer', async () => {
    await expect(post(answer(accept()))).resolves.toMatchObject({ status: 200 });
    const error = accept({ metadata: { [URI]: { handshake: 'error', status: 403 } }, parts: [{ data: { error: 'same_owner', message: 'x' } }] });
    const res = await post(answer(error));
    expect(res.status).toBe(403);
    expect(text(res.body)).toBe('{"error":"same_owner","message":"x"}');
  });

  it('throws on anything that is not this binding\'s answer', async () => {
    const cases: [string, typeof fetch][] = [
      ['JSON-RPC error', answer({ jsonrpc: '2.0', id: 'id-1', error: { code: -32009, message: 'A2A version not supported' } })],
      ['another id', answer({ ...accept(), id: 'id-2' })],
      ['a task', answer({ jsonrpc: '2.0', id: 'id-1', result: { task: { id: 't-1', status: { state: 'TASK_STATE_WORKING' } } } })],
      ['a user message', answer(accept({ role: 'ROLE_USER' }))],
      ['no extension metadata', answer(accept({ metadata: {} }))],
      ['a status outside 4xx/5xx', answer(accept({ metadata: { [URI]: { handshake: 'error', status: 302 } } }))],
      ['two parts', answer(accept({ parts: [{ data: 1 }, { data: 2 }] }))],
      ['a text part', answer(accept({ parts: [{ text: 'ok' }] }))],
      ['HTTP 429', answer({}, 429)],
      ['not JSON', (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch],
    ];
    for (const [what, fetch] of cases) await expect(post(fetch), what).rejects.toThrow();
    expect(() => a2aAnswerToResponse(utf8('{"jsonrpc":"2.0"'), 'id-1')).toThrow(/not UTF-8 JSON/);
  });

  it('reports a JSON-RPC error as transport_error', async () => {
    const world = makeWorld();
    const rpcError = answer({ jsonrpc: '2.0', id: 'id-1', error: { code: -32602, message: 'metadata.skillId is required' } });
    await expect(makeInitiator(world, a2aTransport({ fetch: rpcError, randomId: fixedId })).open({ ...REQUEST, url: SELLER_A2A_URL })).rejects.toMatchObject({
      code: 'transport_error',
    });
  });

  it('dials https only, without redirects or credentials, unless told to allow local hosts', async () => {
    const calls: RequestInit[] = [];
    const recording = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return Response.json(accept());
    }) as typeof fetch;
    const t = a2aTransport({ fetch: recording, randomId: fixedId });
    for (const url of ['http://seller.example/a2a/v1', 'https://127.0.0.1/a2a/v1', 'https://localhost/a2a/v1', 'https://u:p@seller.example/a2a/v1']) {
      await expect(t.post(url, '{}', TRANSPORT), url).rejects.toThrow();
    }
    await t.post(SELLER_A2A_URL, '{}', TRANSPORT);
    expect(calls[0]).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' });
    const local = a2aTransport({ fetch: recording, randomId: fixedId, allowPrivateHosts: true });
    await expect(local.post('http://127.0.0.1:8080/a2a/v1', '{}', TRANSPORT)).resolves.toMatchObject({ status: 200 });
  });

  it('stops reading at the response cap', async () => {
    await expect(a2aTransport({ fetch: answer(accept()), randomId: fixedId }).post(SELLER_A2A_URL, '{}', { timeoutMs: 1000, maxBytes: 50 })).rejects.toThrow(/exceeds 50 bytes/);
  });
});

describe('A2A binding: the seller side', () => {
  it('claims hello messages only', () => {
    expect(isA2aHello({ parts: [], metadata: { [URI]: { handshake: 'hello' } } })).toBe(true);
    expect(isA2aHello({ parts: [], metadata: { [URI]: { handshake: 'accept' } } })).toBe(false);
    expect(isA2aHello({ parts: [], metadata: { skillId: 'ask' } })).toBe(false);
    expect(isA2aHello({ parts: [] })).toBe(false);
  });

  it('reads the client from the last X-Forwarded-For entry', () => {
    expect(lastForwardedFor(new Headers({ 'x-forwarded-for': '10.0.0.1, 203.0.113.9' }))).toBe('203.0.113.9');
    expect(lastForwardedFor(new Headers())).toBe(A2A_SOURCE);
  });

  it('lets no client pick its rate-limit source unless told to read X-Forwarded-For', async () => {
    const sources: string[] = [];
    const handler: HandshakeHttpHandler = {
      handle: async (req) => (sources.push(req.source), { status: 400, headers: {}, body: '{}' }),
      fetch: async () => new Response(null, { status: 500 }),
    };
    const spoofed = new Headers({ 'x-forwarded-for': '198.51.100.7' });
    await handlerForward(handler)(utf8('{}'), spoofed);
    await handlerForward(handler, lastForwardedFor)(utf8('{}'), spoofed);
    expect(sources).toEqual([A2A_SOURCE, '198.51.100.7']);
  });

  it('keeps an unreadable error body as the HTTP buyer would read it, and maps non-answers to 502', () => {
    const res = (status: number, body: string, headers: Record<string, string> = {}): HandshakeHttpResponse => ({ status, headers, body });
    expect(a2aHandshakeReply(res(503, 'upstream down')).parts[0].data).toBeNull();
    expect(a2aHandshakeReply(res(503, 'upstream down')).metadata[URI]).toEqual({ handshake: 'error', status: 503 });
    expect(a2aHandshakeReply(res(429, '{"error":"rate_limited","message":"x"}', { 'Retry-After': '99999999' })).metadata[URI]).toEqual({ handshake: 'error', status: 429 });
    expect(a2aHandshakeReply(res(302, '')).metadata[URI]).toEqual({ handshake: 'error', status: 502 });
  });

  it('forwards to the gate\'s handshake route with X-Real-IP and X-Forwarded-For, and answers 502 when it is down', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const gate = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response('{"error":"rate_limited","message":"x"}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '6' } });
    }) as typeof fetch;
    const forward = gateForward({ gateUrl: 'http://gate.internal:8403/', fetch: gate });
    const res = await forward(utf8('{"hello":1}'), new Headers({ 'x-forwarded-for': '198.51.100.4', 'x-real-ip': '203.0.113.9', cookie: 'secret' }));
    expect(calls[0]?.url).toBe(`http://gate.internal:8403${HANDSHAKE_PATH}`);
    const sent = new Headers(calls[0]?.init.headers);
    expect(sent.get('x-forwarded-for')).toBe('198.51.100.4');
    // The edge's client address, which the gate keys on first behind Railway.
    expect(sent.get('x-real-ip')).toBe('203.0.113.9');
    expect(sent.get('cookie')).toBeNull();
    expect(sent.get('content-type')).toBe('application/json');
    expect(res).toMatchObject({ status: 429, headers: { 'retry-after': '6' }, body: '{"error":"rate_limited","message":"x"}' });

    const prefixed = gateForward({ gateUrl: 'http://gate.internal/base/', fetch: gate });
    await prefixed(utf8('{}'), new Headers());
    expect(calls[1]?.url).toBe(`http://gate.internal/base${HANDSHAKE_PATH}`);

    const down = gateForward({ gateUrl: 'http://gate.internal', fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    const failed = await down(utf8('{}'), new Headers());
    expect(failed.status).toBe(502);
    expect(JSON.parse(failed.body)).toEqual({ error: 'gate_unavailable', message: 'the payment gate did not answer' });
  });
});

describe('choosing a binding', () => {
  const origin = 'https://seller.example';
  const card = (bindings?: unknown, a2a: string | null = SELLER_A2A_URL) => ({
    supportedInterfaces: a2a === null ? [] : [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: a2a }],
    capabilities: { extensions: [{ uri: URI, params: { binding: 'ccd-tab/v1', ...(bindings === undefined ? {} : { handshakeBindings: bindings }) } }] },
  });

  it('reads the bindings a card declares (HTTP when it names none)', () => {
    expect(declaredHandshakeBindings(card())).toEqual(['http']);
    expect(declaredHandshakeBindings(card(['a2a']))).toEqual(['a2a']);
    expect(declaredHandshakeBindings(card(['a2a', 'http', 'a2a']))).toEqual(['a2a', 'http']);
    expect(declaredHandshakeBindings(card(['grpc']))).toEqual(['http']);
    expect(declaredHandshakeBindings(card('a2a'))).toEqual(['http']);
    expect(declaredHandshakeBindings(null)).toEqual(['http']);
  });

  it('tells a stated list from the default', () => {
    expect(statesHandshakeBindings(card())).toBe(false);
    expect(statesHandshakeBindings(card(['http']))).toBe(true);
    expect(statesHandshakeBindings(card('a2a'))).toBe(false);
    expect(statesHandshakeBindings({ capabilities: { extensions: [{ uri: URI }] } })).toBe(false);
    expect(statesHandshakeBindings(null)).toBe(false);
  });

  it('the card readers load without the rest of the package (@opentab/handshake/card)', async () => {
    const card = await import('@opentab/handshake/card');
    expect(card.declaredHandshakeBindings).toBe(declaredHandshakeBindings);
    expect(typeof card.a2aEndpointUrl).toBe('function');
  });

  it('finds the card\'s A2A 1.x JSON-RPC endpoint', () => {
    expect(a2aEndpointUrl(card())).toBe(SELLER_A2A_URL);
    expect(a2aEndpointUrl(card(undefined, null))).toBeNull();
    expect(a2aEndpointUrl({ supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '0.3', url: SELLER_A2A_URL }] })).toBeNull();
    expect(a2aEndpointUrl({ supportedInterfaces: [{ protocolBinding: 'GRPC', protocolVersion: '1.0', url: SELLER_A2A_URL }, { protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: 'HTTPS://Seller.Example/a2a/v1' }] })).toBe(SELLER_A2A_URL);
    expect(a2aEndpointUrl({ supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: 'ftp://seller.example/x' }] })).toBeNull();
  });

  it('finds only an endpoint at the origin given', () => {
    const elsewhere = { protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: OTHER_SELLER_A2A_URL };
    const here = { protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: SELLER_A2A_URL };
    expect(a2aEndpointUrl({ supportedInterfaces: [elsewhere] }, origin)).toBeNull();
    expect(a2aEndpointUrl({ supportedInterfaces: [elsewhere, here] }, origin)).toBe(SELLER_A2A_URL);
    expect(a2aEndpointUrl({ supportedInterfaces: [here] }, 'http://seller.example')).toBeNull();
    expect(a2aEndpointUrl({ supportedInterfaces: [here] }, 'not a url')).toBeNull();
  });

  it('dials HTTP by default, A2A when the card declares it alone or when told to', () => {
    const http = { binding: 'http', url: `${origin}${HANDSHAKE_PATH}` };
    expect(chooseHandshakeTarget('auto', `${origin}/v1/x?y=1`, null)).toEqual(http);
    expect(chooseHandshakeTarget('auto', origin, card())).toEqual(http);
    expect(chooseHandshakeTarget('auto', origin, card(['http', 'a2a']))).toEqual(http);
    expect(chooseHandshakeTarget('auto', origin, card(['a2a']))).toEqual({ binding: 'a2a', url: SELLER_A2A_URL });
    // Declared A2A alone, but no endpoint to dial.
    expect(chooseHandshakeTarget('auto', origin, card(['a2a'], null))).toEqual(http);
    expect(chooseHandshakeTarget('http', origin, card(['a2a']))).toEqual(http);
    expect(chooseHandshakeTarget('a2a', origin, card())).toEqual({ binding: 'a2a', url: SELLER_A2A_URL });
    expect(chooseHandshakeTarget('a2a', origin, null)).toEqual({ binding: 'a2a', url: `${origin}/a2a/v1` });
  });

  it('never dials a host the card alone names', () => {
    const http = { binding: 'http', url: `${origin}${HANDSHAKE_PATH}` };
    // The card's only A2A endpoint is on another host: `auto` keeps HTTP, `a2a` dials the origin's.
    expect(chooseHandshakeTarget('auto', origin, card(['a2a'], OTHER_SELLER_A2A_URL))).toEqual(http);
    expect(chooseHandshakeTarget('a2a', origin, card(['a2a'], OTHER_SELLER_A2A_URL))).toEqual({ binding: 'a2a', url: `${origin}/a2a/v1` });
    expect(chooseHandshakeTarget('a2a', `${origin}/v1/x`, card(['a2a'], 'https://seller.example:8443/a2a/v1'))).toEqual({ binding: 'a2a', url: `${origin}/a2a/v1` });
  });
});

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
