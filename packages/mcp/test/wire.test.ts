import { jcs, requestHash, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  answerFromToolResult,
  bodyContent,
  CCD_TAB_META_KEY,
  contentBytes,
  MCP_PAYMENT_RESPONSE_META_KEY,
  type PaidTool,
  parsePaidTools,
  paymentFromHeader,
  paymentHeaderOf,
  paymentRequiredOf,
  ToolArgumentError,
  toolPaymentOf,
  toolHttpRequest,
  toolRequestHash,
  toolResultFromAnswer,
} from '../src/wire.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

const AGENT: PaidTool = {
  name: 'meter_agent',
  description: 'One agent.',
  inputSchema: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
  route: { method: 'GET', path: '/v1/agents/{token}' },
};
const KEY: PaidTool = {
  name: 'meter_key',
  description: 'One key.',
  inputSchema: { type: 'object', properties: { namespace: { type: 'string' }, keyId: { type: 'string' }, keyType: { type: 'string' } }, required: ['namespace', 'keyId'] },
  route: { method: 'GET', path: '/v1/cis8/keys/{namespace}/{keyId}', query: ['keyType'] },
};
const ASK: PaidTool = {
  name: 'meter_ask',
  description: 'A question.',
  inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
  route: { method: 'POST', path: '/v1/ask', body: ['question'] },
};

const RECEIPT = { commitmentId: 'ab'.repeat(32), charged: '5000', receipt: 'cd'.repeat(172), sig: 'ef'.repeat(64) };
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const OFFER = [{ scheme: 'batch-settlement', network: NETWORK, asset: 'CCD', amount: '5000', payTo: 'x', maxTimeoutSeconds: 60, extra: { binding: 'ccd-tab/v1' } }];
const ctx = (tool: PaidTool) => ({ tool, network: NETWORK, offer: async () => OFFER });

describe('the request a voucher binds', () => {
  it('is POST /mcp/tools/<name> over the JCS form of the arguments, whatever their key order', () => {
    const a = toolRequestHash('meter_check', { token: '5', payTo: 'abc' });
    const b = toolRequestHash('meter_check', { payTo: 'abc', token: '5' });
    expect(toHex(a)).toBe(toHex(b));
    expect(toHex(a)).toBe(toHex(requestHash('POST', '/mcp/tools/meter_check', jcs({ payTo: 'abc', token: '5' }))));
    expect(toHex(toolRequestHash('meter_check', undefined))).toBe(toHex(requestHash('POST', '/mcp/tools/meter_check', '{}')));
    expect(() => toolRequestHash('bad name', {})).toThrow(ToolArgumentError);
  });
});

describe('a tool over its route', () => {
  it('places path arguments percent-encoded, the query in order, and a POST body as JSON', () => {
    expect(toolHttpRequest(AGENT, { token: '1492' })).toEqual({ method: 'GET', pathAndQuery: '/v1/agents/1492', body: null });
    expect(toolHttpRequest(KEY, { keyId: 'a/b', namespace: 'ccdtab:session-v1', keyType: 'ed25519' }).pathAndQuery).toBe('/v1/cis8/keys/ccdtab%3Asession-v1/a%2Fb?keyType=ed25519');
    expect(toolHttpRequest(KEY, { keyId: 'k', namespace: 'n' }).pathAndQuery).toBe('/v1/cis8/keys/n/k');
    const ask = toolHttpRequest(ASK, { question: 'Who owns 5?' });
    expect(ask.method).toBe('POST');
    expect(new TextDecoder().decode(ask.body ?? new Uint8Array())).toBe('{"question":"Who owns 5?"}');
  });

  it('refuses unknown, missing, empty and non-scalar arguments before anything is paid', () => {
    expect(() => toolHttpRequest(AGENT, { token: '5', extra: 1 })).toThrow(/unknown argument "extra"/);
    expect(() => toolHttpRequest(AGENT, {})).toThrow(/missing argument "token"/);
    expect(() => toolHttpRequest(AGENT, { token: '' })).toThrow(/must not be empty/);
    expect(() => toolHttpRequest(AGENT, { token: '..' })).toThrow(/dot segment/);
    expect(toolHttpRequest(AGENT, { token: '../x' }).pathAndQuery).toBe('/v1/agents/..%2Fx');
    expect(() => toolHttpRequest(AGENT, { token: { a: 1 } })).toThrow(/must be a string/);
  });

  it('parses a tool list and refuses one whose arguments and route disagree', () => {
    expect(parsePaidTools(JSON.stringify([AGENT, KEY, ASK]))).toHaveLength(3);
    expect(() => parsePaidTools(JSON.stringify([AGENT, AGENT]))).toThrow(/unique/);
    expect(() => parsePaidTools(JSON.stringify([{ ...AGENT, route: { method: 'GET', path: '/v1/agents/{token}', query: ['token'] } }]))).toThrow(/placed twice/);
    expect(() => parsePaidTools(JSON.stringify([{ ...AGENT, inputSchema: { type: 'object', properties: { token: {}, more: {} }, required: ['token'] } }]))).toThrow(/"more" is not placed/);
    expect(() => parsePaidTools(JSON.stringify([{ ...AGENT, inputSchema: { type: 'object', properties: { token: {} } } }]))).toThrow(/must be required/);
    expect(() => parsePaidTools(JSON.stringify([{ ...ASK, route: { method: 'GET', path: '/v1/ask', body: ['question'] } }]))).toThrow(/GET route has no body/);
    expect(() => parsePaidTools('not json')).toThrow(/not JSON/);
  });
});

describe('response bodies as content', () => {
  it('keeps the exact bytes: UTF-8 with a byte-order mark as text, anything else as a blob', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":"é"}')]);
    const text = bodyContent(bom, 'meter_agent', 'application/json');
    expect(text.type).toBe('text');
    expect(contentBytes([text])).toEqual(bom);
    const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
    const blob = bodyContent(binary, 'meter_agent', 'application/octet-stream');
    expect(blob).toMatchObject({ type: 'resource', resource: { uri: 'mcp://tool/meter_agent/response', mimeType: 'application/octet-stream' } });
    expect(contentBytes([blob])).toEqual(binary);
    expect(contentBytes([text, blob])).toBeNull();
  });
});

describe('the seller: an HTTP answer as a tool result', () => {
  it('puts a tab receipt in x402/payment-response as a SettleResponse, and the body in one content item', async () => {
    const res = new Response('{"agent":5}', { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(RECEIPT) } });
    const out = await toolResultFromAnswer(res, ctx(AGENT));
    expect(out.isError).toBeUndefined();
    expect(out.content).toEqual([{ type: 'text', text: '{"agent":5}' }]);
    expect(out._meta).toEqual({
      [MCP_PAYMENT_RESPONSE_META_KEY]: { success: true, transaction: '', network: NETWORK, amount: '', extra: RECEIPT },
      [CCD_TAB_META_KEY]: { status: 200 },
    });
  });

  it('marks an answer of 400 or more as an error, and a replay whose response was not kept as not retained', async () => {
    const notFound = await toolResultFromAnswer(new Response('{"error":"not_found"}', { status: 404, headers: { 'PAYMENT-RESPONSE': b64({ ...RECEIPT, charged: '0' }) } }), ctx(AGENT));
    expect(notFound).toMatchObject({ isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 404 } } });
    const replay = await toolResultFromAnswer(new Response('{"error":"response_not_retained"}', { status: 409, headers: { 'PAYMENT-RESPONSE': b64(RECEIPT) } }), ctx(AGENT));
    expect((replay._meta?.[MCP_PAYMENT_RESPONSE_META_KEY] as { extra: Record<string, unknown> }).extra).toEqual({ ...RECEIPT, retained: false });
  });

  it("reads an answer up to the pipeline's own response bound", async () => {
    const paid = (body: string) => new Response(body, { status: 200, headers: { 'PAYMENT-RESPONSE': b64(RECEIPT) } });
    expect((await toolResultFromAnswer(paid('{"a":1}'), { ...ctx(AGENT), maxAnswerBytes: 7 })).content).toEqual([{ type: 'text', text: '{"a":1}' }]);
    await expect(toolResultFromAnswer(paid('{"a":12}'), { ...ctx(AGENT), maxAnswerBytes: 7 })).rejects.toThrow(/too large/);
  });

  it('passes an exact payment settlement on as the facilitator gave it', async () => {
    const settled = { success: true, transaction: 'aa'.repeat(32), network: NETWORK, payer: 'p' };
    const out = await toolResultFromAnswer(new Response('{}', { status: 200, headers: { 'PAYMENT-RESPONSE': b64(settled) } }), ctx(AGENT));
    expect(out._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toEqual(settled);
  });

  it('answers a refusal with a PaymentRequired for the tool, keeping the 402 offer and its corrective extension', async () => {
    const extensions = { 'ccd-tab/v1': { corrective: { tabId: '4', lanes: [] } } };
    const header = b64({ x402Version: 2, error: 'lane_out_of_sync', resource: { url: 'https://seller/mcp/tools/meter_agent' }, accepts: OFFER, extensions });
    const body = { error: 'lane_out_of_sync', message: 'resync', tabId: '4', lanes: [] };
    const out = await toolResultFromAnswer(new Response(JSON.stringify(body), { status: 402, headers: { 'PAYMENT-REQUIRED': header } }), ctx(AGENT));
    expect(out.isError).toBe(true);
    expect(out.structuredContent).toEqual({
      x402Version: 2,
      error: 'lane_out_of_sync',
      resource: { url: 'mcp://tool/meter_agent', description: 'One agent.', mimeType: 'application/json' },
      accepts: OFFER,
      extensions,
    });
    expect(JSON.parse((out.content[0] as { text: string }).text)).toEqual(out.structuredContent);
    expect(out._meta).toEqual({ [CCD_TAB_META_KEY]: { status: 402, refusal: body } });
  });

  it('builds the offer of a refusal that carries none (403, 409, 503)', async () => {
    const out = await toolResultFromAnswer(new Response('{"error":"past_due","message":"settle"}', { status: 403 }), ctx(AGENT));
    expect(paymentRequiredOf(out)).toMatchObject({ error: 'past_due', accepts: OFFER });
  });

  it('refuses to translate an unpaid answer below 400 (the pipeline must refuse or receipt every call)', async () => {
    await expect(toolResultFromAnswer(new Response('{}', { status: 200 }), ctx(AGENT))).rejects.toThrow(/without a payment/);
  });
});

describe('the buyer: a tool result as the HTTP answer the tab reads', () => {
  it('round-trips a paid answer: status, exact body bytes and the receipt header', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
    const seller = new Response(bytes, { status: 404, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(RECEIPT) } });
    const res = answerFromToolResult(await toolResultFromAnswer(seller, ctx(AGENT)));
    expect(res.status).toBe(404);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    expect(JSON.parse(Buffer.from(res.headers.get('PAYMENT-RESPONSE') ?? '', 'base64').toString('utf8'))).toEqual(RECEIPT);
  });

  it('round-trips a not-retained replay as 409 response_not_retained', async () => {
    const seller = new Response('{"error":"response_not_retained"}', { status: 409, headers: { 'PAYMENT-RESPONSE': b64(RECEIPT) } });
    const res = answerFromToolResult(await toolResultFromAnswer(seller, ctx(AGENT)));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'response_not_retained' });
  });

  it('round-trips a refusal: status, tab-gate body and PAYMENT-REQUIRED', async () => {
    const body = { error: 'voucher_in_flight', message: 'wait' };
    const seller = new Response(JSON.stringify(body), { status: 409 });
    const res = answerFromToolResult(await toolResultFromAnswer(seller, ctx(AGENT)));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(body);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(JSON.parse(Buffer.from(res.headers.get('PAYMENT-REQUIRED') ?? '', 'base64').toString('utf8'))).toMatchObject({ error: 'voucher_in_flight', accepts: OFFER });
  });

  it('answers a status that has no body without one, and ignores a status no response can carry', async () => {
    const reset = answerFromToolResult({ content: [{ type: 'text', text: '{}' }], _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: { success: true, extra: RECEIPT }, [CCD_TAB_META_KEY]: { status: 205 } } });
    expect([reset.status, reset.body]).toEqual([205, null]);
    const informational = answerFromToolResult({ content: [{ type: 'text', text: 'x' }], isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 101 } } });
    expect(informational.status).toBe(400);
    const required = { x402Version: 2, error: 'past_due', resource: { url: 'mcp://tool/x' }, accepts: [] };
    const refused = answerFromToolResult({ content: [{ type: 'text', text: JSON.stringify(required) }], isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 100 } } });
    expect(refused.status).toBe(402);
  });

  it('reads a result without ccd-tab/v1 fields as a plain answer', async () => {
    expect((await answerFromToolResult({ content: [{ type: 'text', text: 'hi' }] }).text())).toBe('hi');
    expect(answerFromToolResult({ content: [{ type: 'text', text: 'no' }], isError: true }).status).toBe(400);
  });
});

describe('the payment in _meta', () => {
  it('travels as the PAYMENT-SIGNATURE header tab-gate reads, and back', () => {
    const payment = { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: '4', lane: 0, voucher: 'aa', sig: 'bb' } };
    const header = paymentHeaderOf(payment);
    expect(header).not.toBeNull();
    expect(paymentFromHeader(header ?? '')).toEqual(payment);
    expect(paymentHeaderOf(null)).toBeNull();
    expect(paymentFromHeader('not base64 json')).toBeNull();
  });

  it('is a payment only as a JSON object: a string or an array is no payment form', () => {
    const payment = { x402Version: 2, payload: {} };
    expect(toolPaymentOf(payment)).toEqual({ kind: 'payload', payload: payment });
    expect(toolPaymentOf(undefined)).toEqual({ kind: 'none' });
    expect(toolPaymentOf(null)).toEqual({ kind: 'none' });
    for (const v of [JSON.stringify(payment), [payment], 1, true]) expect(toolPaymentOf(v)).toEqual({ kind: 'malformed' });
  });
});
