import { silentLogger } from '@opentab/agent-kit';
import { CCD_TAB_META_KEY, MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, parsePaidTools, toolHttpRequest } from '@opentab/mcp/wire';
import { checkMcpTools, parsePrices, priceOf, toolPrice } from '@opentab/tab-gate';
import { describe, expect, it } from 'vitest';
import {
  ASK_ANSWER_ERRORS,
  ASK_TOOL,
  BuyerRateLimit,
  createMeterPublic,
  isCountedAnswer,
  isPaidAnswer,
  mcpAsk,
  METER_ENDPOINTS,
  METER_MCP_TOOLS,
  meterCard,
  meterMcpToolsJson,
  meterPricesJson,
} from '../src/index.js';
import { exactHeader, tabHeader, WALLET } from './fixtures.js';

const utf8 = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const decode = (header: string) => JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as unknown;

describe("Meter's MCP tools", () => {
  it('are exactly the paid routes of the catalog, at the prices tab-gate charges for them', () => {
    const prices = parsePrices(meterPricesJson());
    checkMcpTools(METER_MCP_TOOLS, prices);
    const routes = METER_MCP_TOOLS.map((t) => `${t.route.method} ${t.route.path.replace(/\{(\w+)\}/g, ':$1')}`).sort();
    const paid = METER_ENDPOINTS.filter((e) => e.payment === 'tab').map((e) => `${e.method} ${e.path}`).sort();
    expect(routes).toEqual(paid);
    for (const t of METER_MCP_TOOLS) {
      const listed = METER_ENDPOINTS.find((e) => `${e.method} ${e.path}` === `${t.route.method} ${t.route.path.replace(/\{(\w+)\}/g, ':$1')}`);
      expect(toolPrice(prices, t)?.toString(), t.name).toBe(listed?.priceMicroCcd);
    }
    expect(METER_ENDPOINTS.find((e) => e.payment === 'free')?.path).toBe('/v1/catalog');
    expect(parsePaidTools(meterMcpToolsJson())).toEqual(METER_MCP_TOOLS);
  });

  it('never tell a host that a paid tool is read-only or idempotent, so it asks before each call and does not retry freely', () => {
    for (const t of METER_MCP_TOOLS) {
      expect(t.annotations?.['readOnlyHint'], t.name).not.toBe(true);
      expect(t.annotations?.['idempotentHint'], t.name).not.toBe(true);
      expect(t.annotations?.['destructiveHint'], t.name).toBe(false);
    }
    expect(JSON.parse(meterMcpToolsJson())).toEqual(expect.not.arrayContaining([expect.objectContaining({ annotations: expect.objectContaining({ readOnlyHint: true }) })]));
  });

  it('map their arguments onto the routes and queries the paid API parses', () => {
    const tool = (name: string) => METER_MCP_TOOLS.find((t) => t.name === name) ?? (() => { throw new Error(name); })();
    expect(toolHttpRequest(tool('meter_agent'), { token: '1492' }).pathAndQuery).toBe('/v1/agents/1492');
    expect(toolHttpRequest(tool('meter_check'), { token: '1492', payTo: WALLET }).pathAndQuery).toBe(`/v1/check?token=1492&payTo=${WALLET}`);
    expect(toolHttpRequest(tool('meter_key'), { namespace: 'ccdtab:session-v1', keyId: 'ab' }).pathAndQuery).toBe('/v1/cis8/keys/ccdtab%3Asession-v1/ab');
    expect(toolHttpRequest(tool('meter_list_agents'), { status: 'Active', limit: 5 }).pathAndQuery).toBe('/v1/agents?status=Active&limit=5');
    const ask = toolHttpRequest(tool(ASK_TOOL), { question: 'Who owns agent 5?' });
    expect([ask.method, ask.pathAndQuery, new TextDecoder().decode(ask.body ?? new Uint8Array())]).toEqual(['POST', '/v1/ask', '{"question":"Who owns agent 5?"}']);
    for (const t of METER_MCP_TOOLS) expect(priceOf(parsePrices(meterPricesJson()), t.route.method, t.route.path), t.name).not.toBeNull();
  });
});

describe('the ask limit over MCP', () => {
  const call = (id: number, name: string, header?: string) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: { question: 'q?' }, ...(header === undefined ? {} : { _meta: { [MCP_PAYMENT_META_KEY]: decode(header) } }) },
  });

  const withPayment = (id: number, payment: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: ASK_TOOL, arguments: { question: 'q?' }, _meta: { [MCP_PAYMENT_META_KEY]: payment } } });

  it('names the buyer of a paid meter_ask call, and nobody for other calls or an unpaid one', () => {
    expect(mcpAsk(utf8(call(1, ASK_TOOL, tabHeader('7'))))).toEqual({ ok: true, buyer: 'tab:7' });
    expect(mcpAsk(utf8(call(1, ASK_TOOL, tabHeader(7, 'accepted'))))).toEqual({ ok: true, buyer: 'tab:7' });
    expect(mcpAsk(utf8(call(4, ASK_TOOL, exactHeader(WALLET))))).toMatchObject({ ok: true, buyer: expect.stringMatching(/^payer:/) });
    expect(mcpAsk(utf8(call(2, 'meter_agent', tabHeader('8'))))).toEqual({ ok: true, buyer: null });
    expect(mcpAsk(utf8(call(3, ASK_TOOL)))).toEqual({ ok: true, buyer: null });
    expect(mcpAsk(utf8(withPayment(3, null)))).toEqual({ ok: true, buyer: null });
    expect(mcpAsk(utf8({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))).toEqual({ ok: true, buyer: null });
  });

  it('fails closed on a body it cannot read as one call: not UTF-8 JSON, a batch, a payment that names nobody', () => {
    const payment = decode(tabHeader('7'));
    // One invalid byte in an unhashed _meta field: the SDK would decode it leniently and run the call.
    const bytes = utf8({ ...withPayment(1, payment), params: { ...withPayment(1, payment).params, _meta: { [MCP_PAYMENT_META_KEY]: payment, note: 'XX' } } });
    bytes[bytes.lastIndexOf(0x58)] = 0xff;
    expect(mcpAsk(bytes)).toMatchObject({ ok: false, code: -32700 });
    expect(mcpAsk(new TextEncoder().encode('not json'))).toMatchObject({ ok: false, code: -32700 });
    expect(mcpAsk(utf8([call(1, ASK_TOOL, tabHeader('7')), call(1, ASK_TOOL, tabHeader('8'))]))).toMatchObject({ ok: false, code: -32600 });
    // A payment sent as a JSON string or base64 (tab-gate refuses both unread), or a payload naming no tab.
    for (const p of [JSON.stringify(payment), tabHeader('7'), [payment], { x402Version: 2, payload: { lane: 0 } }]) {
      expect(mcpAsk(utf8(withPayment(1, p))), JSON.stringify(p)).toMatchObject({ ok: false, code: -32602 });
    }
  });

  it('counts only a paid result', () => {
    const paid = { jsonrpc: '2.0', id: 1, result: { content: [], _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: { success: true } } } };
    const refused = { jsonrpc: '2.0', id: 2, result: { content: [], isError: true } };
    expect([isPaidAnswer(utf8(paid)), isPaidAnswer(utf8(refused)), isPaidAnswer(new Uint8Array())]).toEqual([true, false, false]);
  });

  it("counts a paid result and the paid ask API's own refusal of an unsettled call, never a refusal by the payment pipeline", () => {
    const answer = (meta: unknown) => utf8({ jsonrpc: '2.0', id: 1, result: { content: [], isError: true, ...(meta === undefined ? {} : { _meta: meta }) } });
    const refusal = (status: number, error: string) => answer({ [CCD_TAB_META_KEY]: { status, refusal: { error, message: 'x' } } });
    expect(isCountedAnswer(answer({ [MCP_PAYMENT_RESPONSE_META_KEY]: { success: true }, [CCD_TAB_META_KEY]: { status: 422 } }))).toBe(true);
    // The model was asked (or its cached verdict used) and tab-gate settled nothing: counted.
    for (const [status, error] of [
      [422, 'unsupported_question'],
      [422, 'ask_refused'],
      [422, 'ask_unanswerable'],
      [503, 'llm_unavailable'],
      [404, 'not_found'],
      [503, 'data_unavailable'],
    ] as const) {
      expect(ASK_ANSWER_ERRORS.has(error)).toBe(true);
      expect(isCountedAnswer(refusal(status, error)), error).toBe(true);
    }
    // Refused before the paid API read the question, or a 402: a forged payment naming another buyer lands here.
    for (const [status, error] of [
      [402, 'exact_payment_refused'],
      [402, 'unsupported_question'],
      [400, 'invalid_arguments'],
      [400, 'malformed_payment'],
      [409, 'nonce_in_use'],
      [409, 'payment_in_flight'],
      [409, 'voucher_in_flight'],
      [403, 'key_not_bound'],
      [503, 'facilitator_unavailable'],
      [503, 'chain_unavailable'],
      [503, 'ask_unavailable'],
      [400, 'bad_request'],
    ] as const) {
      expect(isCountedAnswer(refusal(status, error)), `${status} ${error}`).toBe(false);
    }
    expect(isCountedAnswer(answer({ [CCD_TAB_META_KEY]: { status: 422 } }))).toBe(false);
    expect(isCountedAnswer(answer(undefined))).toBe(false);
    expect(isCountedAnswer(new Uint8Array())).toBe(false);
  });

  it('forwards /mcp to tab-gate and refuses a meter_ask over the per-tab limit before it, counting only paid answers', async () => {
    const BASE = 'https://meter.opentab.example';
    let paidAnswers = true;
    const seen: string[] = [];
    const app = createMeterPublic({
      card: meterCard({ publicBaseUrl: BASE, bureau: { index: 13064n, subindex: 0n } }),
      publicBaseUrl: BASE,
      log: silentLogger,
      askLimit: new BuyerRateLimit({ perMinute: 1, burst: 1, now: () => 0 }),
      gate: {
        url: 'http://gate.internal:8403',
        fetch: async (input, init) => {
          const req = new Request(input, init);
          seen.push(`${req.method} ${new URL(req.url).pathname}`);
          const body = (await req.json()) as { id: number };
          const result = paidAnswers ? { content: [], _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: { success: true } } } : { content: [], isError: true };
          return Response.json({ jsonrpc: '2.0', id: body.id, result });
        },
      },
    });
    const post = (body: unknown) => app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
    // A refused payment is not counted: the next call still passes.
    paidAnswers = false;
    expect((await post(call(1, ASK_TOOL, tabHeader('7')))).status).toBe(200);
    paidAnswers = true;
    expect((await post(call(2, ASK_TOOL, tabHeader('7')))).status).toBe(200);
    const limited = await post(call(3, ASK_TOOL, tabHeader('7')));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    // Another tab, and other tools, are not limited.
    expect((await post(call(4, ASK_TOOL, tabHeader('8')))).status).toBe(200);
    expect((await post(call(5, 'meter_agent', tabHeader('7')))).status).toBe(200);
    expect(seen).toEqual(['POST /mcp', 'POST /mcp', 'POST /mcp', 'POST /mcp']);
    // Tab 7 is spent: neither a string payment nor a batch gets a meter_ask past the edge.
    const payment = decode(tabHeader('7'));
    for (const body of [withPayment(6, JSON.stringify(payment)), [call(7, ASK_TOOL, tabHeader('8')), call(7, ASK_TOOL, tabHeader('7'))]]) {
      const refused = await post(body);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: expect.any(Number) } });
    }
    expect(seen).toHaveLength(4);
  });

  it("refuses a meter_ask over the per-payer limit when the paid API's refusals of an unsettled exact payment used it up", async () => {
    const BASE = 'https://meter.opentab.example';
    let answer: unknown = { content: [], isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 422, refusal: { error: 'unsupported_question', message: 'no supported query answers this' } } } };
    const seen: string[] = [];
    const app = createMeterPublic({
      card: meterCard({ publicBaseUrl: BASE, bureau: { index: 13064n, subindex: 0n } }),
      publicBaseUrl: BASE,
      log: silentLogger,
      askLimit: new BuyerRateLimit({ perMinute: 1, burst: 2, now: () => 0 }),
      gate: {
        url: 'http://gate.internal:8403',
        fetch: async (input, init) => {
          const req = new Request(input, init);
          seen.push(`${req.method} ${new URL(req.url).pathname}`);
          const body = (await req.json()) as { id: number };
          return Response.json({ jsonrpc: '2.0', id: body.id, result: answer });
        },
      },
    });
    const post = (body: unknown) => app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
    // A pipeline refusal (bad arguments) is not counted, however often it comes.
    answer = { content: [], isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 400, refusal: { error: 'invalid_arguments', message: 'x' } } } };
    for (let i = 0; i < 4; i++) expect((await post(call(i, ASK_TOOL, exactHeader(WALLET)))).status).toBe(200);
    answer = { content: [], isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 422, refusal: { error: 'unsupported_question', message: 'no supported query answers this' } } } };
    expect((await post(call(10, ASK_TOOL, exactHeader(WALLET)))).status).toBe(200);
    expect((await post(call(11, ASK_TOOL, exactHeader(WALLET)))).status).toBe(200);
    const limited = await post(call(12, ASK_TOOL, exactHeader(WALLET)));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    expect(seen).toHaveLength(6);
  });
});
