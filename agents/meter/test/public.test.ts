import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CCD_TAB_EXTENSION_URI as AGENT_KIT_CCD_TAB_URI, encodeAgentCard, parseAgentCard, silentLogger } from '@opentab/agent-kit';
import { CCD_TAB_EXTENSION_URI, HANDSHAKE_PATH } from '@opentab/handshake';
import { describe, expect, it } from 'vitest';
import { loadCardSet } from '@opentab/agent-kit';
import { BuyerRateLimit, createMeterPublic, MODEL_CALL_HEADER, meterCard } from '../src/index.js';
import { exactHeader, tabHeader, WALLET } from './fixtures.js';

const BASE = 'https://meter.opentab.example';
const BUREAU = { index: 13064n, subindex: 0n };
const card = meterCard({ publicBaseUrl: BASE, bureau: BUREAU });
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function gate(respond: (req: Request) => Response | Promise<Response> = () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': 'cmVjZWlwdA==' } })) {
  const seen: Seen[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    seen.push({ url: req.url, method: req.method, headers: req.headers, body: await req.clone().text() });
    return respond(req);
  };
  return { seen, fetch: fetchFn };
}

function a2a(app: ReturnType<typeof createMeterPublic>, path: string, skillId: string) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'history of agent 5' }] }, metadata: { skillId } },
    }),
  });
}

describe('meterCard', () => {
  it('is a valid A2A v1.0 card with the ccd-tab/v1 extension and the registered skill ids', () => {
    const parsed = parseAgentCard(card);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.card.supportedInterfaces[0]).toEqual({ url: `${BASE}/a2a/v1`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' });
    expect(parsed.card.skills.map((s) => s.id)).toEqual(['agent-history', 'ask']);
    expect(parsed.card.capabilities.extensions?.[0]?.params).toMatchObject({ binding: 'ccd-tab/v1', bureau: { index: '13064', subindex: '0' }, termsUrl: `${BASE}/.well-known/ccd-tab/terms` });
    expect(meterCard({ publicBaseUrl: `${BASE}/`, bureau: BUREAU })).toEqual(card);
  });
});

describe('Meter public app', () => {
  it('serves the free catalog, health and the card by hash', async () => {
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE });
    expect(await (await app.request('/v1/catalog')).json()).toMatchObject({ name: 'Meter', baseUrl: BASE });
    expect(await (await app.request('/healthz')).json()).toMatchObject({ status: 'ok', name: 'meter', card: sha(card) });
    const served = await app.request(`/cards/${sha(card)}.json`);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(card);
    // The well-known path answers the current card itself (no redirect) and names its hash URL.
    const wellKnown = await app.request('/.well-known/agent-card.json');
    expect(wellKnown.status).toBe(200);
    expect(wellKnown.headers.get('content-location')).toBe(`${BASE}/cards/${sha(card)}.json`);
    expect(new Uint8Array(await wellKnown.arrayBuffer())).toEqual(card);
  });

  it('answers A2A skills with how to buy, never with paid data', async () => {
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE });
    for (const skill of ['agent-history', 'ask']) {
      const res = await a2a(app, '/a2a/v1', skill);
      const body = (await res.json()) as { result: { message: { parts: { text?: string; data?: { paid: boolean; endpoints: { path: string }[] } }[] } } };
      const parts = body.result.message.parts;
      const data = parts.find((p) => p.data !== undefined)?.data;
      expect(data?.paid, skill).toBe(true);
      expect(data?.endpoints.length, skill).toBeGreaterThan(0);
      expect(parts[0]?.text).toContain('/.well-known/ccd-tab/handshake');
    }
  });

  it("also serves A2A at the card's own interface path", async () => {
    const parsed = parseAgentCard(card);
    if (!parsed.ok) throw new Error('card');
    const onboarded = encodeAgentCard({ ...parsed.card, supportedInterfaces: [{ url: `${BASE}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] });
    const app = createMeterPublic({ log: silentLogger, card: onboarded, publicBaseUrl: BASE });
    expect((await a2a(app, '/a2a', 'ask')).status).toBe(200);
    expect((await a2a(app, '/a2a/v1', 'ask')).status).toBe(200);
  });

  it('forwards paid routes and tab routes to tab-gate with method, path, query, body and payment headers intact', async () => {
    const g = gate();
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE, gate: { url: 'http://tab-gate.internal:8403/', fetch: g.fetch } });
    const res = await app.request('/v1/ask?x=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': tabHeader(7), connection: 'keep-alive', 'accept-encoding': 'gzip' },
      body: '{"question":"agent 5?"}',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBe('cmVjZWlwdA==');
    expect(await res.text()).toBe('{"ok":true}');
    const s = g.seen[0];
    expect(s?.url).toBe('http://tab-gate.internal:8403/v1/ask?x=1');
    expect(s?.method).toBe('POST');
    expect(s?.body).toBe('{"question":"agent 5?"}');
    expect(s?.headers.get('payment-signature')).toBe(tabHeader(7));
    expect(s?.headers.get('accept-encoding')).toBe('identity');
    expect(s?.headers.get('connection')).toBeNull();

    for (const p of ['/.well-known/ccd-tab/handshake', '/.well-known/ccd-tab/terms', '/tab/12', '/tab/12/close', '/v1/agents/5', '/v1/check?token=5']) {
      const method = p.endsWith('close') || p.endsWith('handshake') ? 'POST' : 'GET';
      expect((await app.request(p, { method, ...(method === 'POST' ? { body: '{}' } : {}) })).status, p).toBe(200);
    }
    expect(g.seen).toHaveLength(7);
  });

  it("keeps tab-gate's private routes private and does not forward unpriced routes", async () => {
    const g = gate();
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE, gate: { url: 'http://tab-gate.internal:8403', fetch: g.fetch } });
    for (const [method, p] of [
      ['GET', '/metrics'],
      ['GET', '/tab/abc'],
      ['GET', '/tab/1/close/x'],
      ['DELETE', '/v1/agents/5'],
      ['POST', '/v1/agents'],
      ['GET', '/.well-known/ccd-tab/other'],
    ] as const) {
      expect((await app.request(p, { method })).status, `${method} ${p}`).toBe(404);
    }
    expect(g.seen).toHaveLength(0);
    // The catalog stays local even though GET /v1/* is priced.
    expect((await app.request('/v1/catalog')).status).toBe(200);
    expect(g.seen).toHaveLength(0);
  });

  it('answers 502 when tab-gate is down and 404 for paid routes without a gate', async () => {
    const down = createMeterPublic({
      log: silentLogger,
      card,
      publicBaseUrl: BASE,
      gate: {
        url: 'http://tab-gate.internal:8403',
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      },
    });
    expect(await (await down.request('/v1/agents/5')).json()).toMatchObject({ error: 'gate_unavailable' });
    const none = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE });
    expect((await none.request('/v1/agents/5')).status).toBe(404);
  });

  it('limits model calls per tab and per payer at the edge with a clear 429, before tab-gate', async () => {
    const modelCalled = { 'content-type': 'application/json', 'PAYMENT-RESPONSE': 'cmVjZWlwdA==', [MODEL_CALL_HEADER]: '1' };
    const g = gate(() => new Response('{"ok":true}', { headers: modelCalled }));
    const askLimit = new BuyerRateLimit({ perMinute: 1, burst: 2, now: () => 0 });
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE, gate: { url: 'http://tab-gate.internal:8403', fetch: g.fetch }, askLimit });
    const ask = (payment?: string) =>
      app.request('/v1/ask', { method: 'POST', headers: { 'content-type': 'application/json', ...(payment === undefined ? {} : { 'PAYMENT-SIGNATURE': payment }) }, body: '{"question":"agent 5?"}' });

    const first = await ask(tabHeader(7));
    expect(first.status).toBe(200);
    expect(first.headers.get(MODEL_CALL_HEADER)).toBeNull(); // internal: the buyer does not see it
    expect((await ask(tabHeader(7))).status).toBe(200);
    const limited = await ask(tabHeader(7));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(limited.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(await limited.json()).toMatchObject({ error: 'rate_limited', retryAfterSeconds: 60 });
    expect(g.seen).toHaveLength(2); // the third voucher never reached tab-gate

    // Other tabs and exact payers have their own budget; a call without a payment goes on to tab-gate's 402.
    expect((await ask(tabHeader(8))).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await ask(exactHeader(WALLET))).status).toBe(200);
    expect((await ask(exactHeader(WALLET))).status).toBe(429);
    for (let i = 0; i < 3; i++) expect((await ask()).status).toBe(200);
    // Only ask is limited.
    expect((await app.request('/v1/agents/5', { headers: { 'PAYMENT-SIGNATURE': tabHeader(7) } })).status).toBe(200);
  });

  it('refuses an ask whose payment names no buyer with a clear 400, before tab-gate, as over MCP', async () => {
    const modelCalled = { 'content-type': 'application/json', 'PAYMENT-RESPONSE': 'cmVjZWlwdA==', [MODEL_CALL_HEADER]: '1' };
    const g = gate(() => new Response('{"ok":true}', { headers: modelCalled }));
    const askLimit = new BuyerRateLimit({ perMinute: 1, burst: 1, now: () => 0 });
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE, gate: { url: 'http://tab-gate.internal:8403', fetch: g.fetch }, askLimit });
    const ask = (payment: string) => app.request('/v1/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': payment }, body: '{"question":"agent 5?"}' });
    const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
    for (const payment of [
      '',
      'dm91Y2hlcg==', // "voucher": not JSON
      'not base64!',
      b64({ x402Version: 2, payload: {} }),
      b64({ x402Version: 2, scheme: 'batch-settlement', payload: { tabId: '07' } }),
      b64({ x402Version: 2, accepted: { scheme: 'exact' }, payload: { signedTransaction: { header: { sender: 'nobody' } } } }),
    ]) {
      const res = await ask(payment);
      expect(res.status, payment).toBe(400);
      expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe('malformed_payment');
      expect(body.message).toContain('nothing was charged');
    }
    // None reached tab-gate, and no budget was used.
    expect(g.seen).toHaveLength(0);
    expect(askLimit.check('tab:7')).toEqual({ ok: true });
    // A readable payment is still forwarded and limited; so is an exact payment without padding.
    expect((await ask(tabHeader(7))).status).toBe(200);
    expect((await ask(tabHeader(7))).status).toBe(429);
    const unpadded = exactHeader(WALLET).replace(/=+$/, '');
    expect((await ask(unpadded)).status).toBe(200);
    expect((await ask(exactHeader(WALLET))).status).toBe(429);
    expect(g.seen).toHaveLength(2);
  });

  it('counts only answers that called the model, so forged payments cannot use up a buyer budget', async () => {
    // tab-gate refuses a voucher it cannot verify: nothing reaches Meter's API, nothing is marked.
    const g = gate(() => new Response('{"error":"invalid_voucher"}', { status: 402, headers: { 'content-type': 'application/json' } }));
    const askLimit = new BuyerRateLimit({ perMinute: 1, burst: 1, now: () => 0 });
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE, gate: { url: 'http://tab-gate.internal:8403', fetch: g.fetch }, askLimit });
    for (let i = 0; i < 5; i++) {
      const res = await app.request('/v1/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': tabHeader(7) }, body: '{"question":"agent 5?"}' });
      expect(res.status).toBe(402);
    }
    expect(askLimit.check('tab:7')).toEqual({ ok: true });
  });

  it('relays the handshake\'s A2A binding to tab-gate\'s handshake route and wraps its answer', async () => {
    const accept = '{"accept":{"agreement":"00","helloHash":"11","iat":1,"sellerSig":"22"},"sig":"33"}';
    const g = gate((req) =>
      new URL(req.url).pathname === HANDSHAKE_PATH
        ? new Response(accept, { headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404 }),
    );
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE, gate: { url: 'http://tab-gate.internal:8403', fetch: g.fetch } });
    const envelope = { hello: { aud: { url: `${BASE}/a2a/v1` } }, sig: 'ab' };
    const hello = (activate: boolean) =>
      app.request('/a2a/v1', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'A2A-Version': '1.0',
          'x-forwarded-for': '198.51.100.7',
          ...(activate ? { 'A2A-Extensions': CCD_TAB_EXTENSION_URI } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'h-1',
          method: 'SendMessage',
          params: {
            message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ data: envelope, mediaType: 'application/json' }], metadata: { [CCD_TAB_EXTENSION_URI]: { handshake: 'hello' } } },
          },
        }),
      });

    const res = await hello(true);
    expect(res.headers.get('a2a-extensions')).toBe(CCD_TAB_EXTENSION_URI);
    const body = (await res.json()) as { result: { message: Record<string, unknown> } };
    expect(body.result.message).toMatchObject({
      role: 'ROLE_AGENT',
      parts: [{ data: JSON.parse(accept), mediaType: 'application/json' }],
      metadata: { [CCD_TAB_EXTENSION_URI]: { handshake: 'accept' } },
      extensions: [CCD_TAB_EXTENSION_URI],
    });
    // The gate got the JCS envelope at its handshake route, with the client's address.
    expect(g.seen).toHaveLength(1);
    expect(g.seen[0]?.url).toBe(`http://tab-gate.internal:8403${HANDSHAKE_PATH}`);
    expect(g.seen[0]?.body).toBe('{"hello":{"aud":{"url":"https://meter.opentab.example/a2a/v1"}},"sig":"ab"}');
    expect(g.seen[0]?.headers.get('x-forwarded-for')).toBe('198.51.100.7');

    // Without activation the message is an ordinary A2A request: no relay.
    const plain = (await (await hello(false)).json()) as { error?: { code: number } };
    expect(plain.error?.code).toBe(-32602);
    expect(g.seen).toHaveLength(1);
  });

  it('pins the extension URI agent-kit builds into cards to the one the handshake activates', () => {
    expect(AGENT_KIT_CCD_TAB_URI).toBe(CCD_TAB_EXTENSION_URI);
    const parsed = parseAgentCard(card);
    expect(parsed.ok && parsed.card.capabilities.extensions?.some((e) => e.uri === CCD_TAB_EXTENSION_URI)).toBe(true);
  });

  it('caps public request bodies', async () => {
    const g = gate();
    const app = createMeterPublic({ log: silentLogger, card, publicBaseUrl: BASE, gate: { url: 'http://tab-gate.internal:8403', fetch: g.fetch } });
    const res = await app.request('/v1/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(20_000) });
    expect(res.status).toBe(413);
    expect(g.seen).toHaveLength(0);
  });
});

describe('loadCardSet', () => {
  it('loads onboarding cards by hash and serves earlier ones too', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meter-cards-'));
    const older = meterCard({ publicBaseUrl: 'https://old.opentab.example', bureau: BUREAU });
    await writeFile(join(dir, `${sha(card)}.json`), card);
    await writeFile(join(dir, `${sha(older)}.json`), older);
    await writeFile(join(dir, 'README.txt'), 'ignored');
    const set = await loadCardSet(dir, sha(card));
    expect(set.current).toEqual(card);
    expect(set.previous).toEqual([older]);
    const app = createMeterPublic({ log: silentLogger, card: set.current, previousCards: set.previous, publicBaseUrl: BASE });
    expect((await app.request(`/cards/${sha(older)}.json`)).status).toBe(200);
  });

  it('refuses a file that does not hash to its name, a missing current card and a bad hash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'meter-cards-'));
    await writeFile(join(dir, `${'0'.repeat(64)}.json`), card);
    await expect(loadCardSet(dir, sha(card))).rejects.toThrow('does not hash to its name');
    const empty = await mkdtemp(join(tmpdir(), 'meter-cards-'));
    await expect(loadCardSet(empty, sha(card))).rejects.toThrow('is not in');
    await expect(loadCardSet(empty, 'XYZ')).rejects.toThrow('64 lowercase hex');
  });
});
