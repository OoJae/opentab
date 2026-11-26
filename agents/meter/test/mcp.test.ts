import { silentLogger } from '@opentab/agent-kit';
import { MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, parsePaidTools, toolHttpRequest } from '@opentab/mcp/wire';
import { checkMcpTools, parsePrices, priceOf, toolPrice } from '@opentab/tab-gate';
import { describe, expect, it } from 'vitest';
import { ASK_TOOL, BuyerRateLimit, createMeterPublic, mcpAskBuyers, METER_ENDPOINTS, METER_MCP_TOOLS, meterCard, meterMcpToolsJson, meterPricesJson, paidResultIds } from '../src/index.js';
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

  it('names the buyer of each paid meter_ask call, by request id', () => {
    expect([...mcpAskBuyers(utf8(call(1, ASK_TOOL, tabHeader('7'))))]).toEqual([[1, 'tab:7']]);
    expect(mcpAskBuyers(utf8([call(1, ASK_TOOL, tabHeader('7')), call(2, 'meter_agent', tabHeader('8')), call(3, ASK_TOOL)])).size).toBe(1);
    expect(mcpAskBuyers(utf8(call(4, ASK_TOOL, exactHeader(WALLET)))).get(4)).toMatch(/^payer:/);
    expect(mcpAskBuyers(new TextEncoder().encode('not json')).size).toBe(0);
  });

  it('finds the paid results of an answer', () => {
    const paid = { jsonrpc: '2.0', id: 1, result: { content: [], _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: { success: true } } } };
    const refused = { jsonrpc: '2.0', id: 2, result: { content: [], isError: true } };
    expect([...paidResultIds(utf8([paid, refused]))]).toEqual([1]);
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
  });
});
