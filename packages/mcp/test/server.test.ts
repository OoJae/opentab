import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listedTool, type PaidToolCall, paidToolsHandler } from '../src/server.js';
import { CCD_TAB_META_KEY, MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, type PaidTool, paymentRequiredOf, type ToolResult } from '../src/wire.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const AGENT: PaidTool = {
  name: 'meter_agent',
  title: 'Agent',
  description: 'One agent.',
  inputSchema: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
  annotations: { readOnlyHint: true },
  route: { method: 'GET', path: '/v1/agents/{token}' },
};
const OFFER = [{ scheme: 'batch-settlement', network: NETWORK, asset: 'CCD', amount: '5000', payTo: 'x', maxTimeoutSeconds: 60, extra: {} }];
const RECEIPT = { commitmentId: 'ab'.repeat(32), charged: '5000', receipt: 'cd'.repeat(172), sig: 'ef'.repeat(64) };
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');

/** A pipeline that refuses unpaid calls with the 402 offer and receipts paid ones. */
let calls: PaidToolCall[];
async function serve(call: PaidToolCall): Promise<Response> {
  calls.push(call);
  if (call.payment === null) {
    return new Response('{"error":"payment_required"}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ x402Version: 2, error: 'payment_required', resource: { url: 'x' }, accepts: OFFER }) } });
  }
  return new Response(JSON.stringify({ path: call.upstream.pathAndQuery }), { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(RECEIPT) } });
}

const handler = paidToolsHandler({ name: 'meter', version: '1.0.0', tools: [AGENT], network: NETWORK, priceOf: () => 5000n, exactPriceMicroCcd: 25_000_000n, serve });
let client: Client;

beforeEach(async () => {
  calls = [];
  client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('https://meter.example/mcp'), { fetch: async (input, init) => handler(new Request(input, init)) }));
});

afterEach(async () => {
  await client.close();
});

describe('the seller MCP endpoint', () => {
  it('lists each tool free, with its price in the description and in _meta', async () => {
    const { tools } = await client.listTools();
    expect(tools).toEqual([listedTool(AGENT, 5000n, 25_000_000n)]);
    expect(tools[0]?.description).toContain('0.005 CCD a call on a ccd-tab/v1 tab, or 25 CCD as one x402 exact payment');
    expect(tools[0]?._meta?.[CCD_TAB_META_KEY]).toEqual({ asset: 'CCD', priceMicroCcd: '5000', exactPriceMicroCcd: '25000000' });
    expect(calls).toHaveLength(0);
  });

  it('answers an unpaid call with payment required, in structuredContent and content[0].text', async () => {
    const out = (await client.callTool({ name: 'meter_agent', arguments: { token: '5' } })) as ToolResult;
    expect(out.isError).toBe(true);
    expect(paymentRequiredOf(out)).toMatchObject({ x402Version: 2, error: 'payment_required', resource: { url: 'mcp://tool/meter_agent' }, accepts: OFFER });
    expect(JSON.parse((out.content[0] as { text: string }).text)).toEqual(out.structuredContent);
  });

  it('passes the payment in _meta["x402/payment"] to the pipeline and returns the receipt in the result _meta', async () => {
    const payment = { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: '4', lane: 0, voucher: 'aa', sig: 'bb' } };
    const out = (await client.callTool({ name: 'meter_agent', arguments: { token: '5' }, _meta: { [MCP_PAYMENT_META_KEY]: payment } })) as ToolResult;
    expect(calls[0]).toMatchObject({ payment, upstream: { method: 'GET', pathAndQuery: '/v1/agents/5', body: null }, arguments: { token: '5' } });
    expect(out.isError).toBeUndefined();
    expect(out.content).toEqual([{ type: 'text', text: '{"path":"/v1/agents/5"}' }]);
    expect(out._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toEqual({ success: true, transaction: '', network: NETWORK, amount: '', extra: RECEIPT });
  });

  it('refuses a payment that is not a PaymentPayload object without passing it on', async () => {
    const payment = { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: '4', lane: 0, voucher: 'aa', sig: 'bb' } };
    for (const sent of [JSON.stringify(payment), Buffer.from(JSON.stringify(payment)).toString('base64'), [payment], 7]) {
      calls = [];
      const out = (await client.callTool({ name: 'meter_agent', arguments: { token: '5' }, _meta: { [MCP_PAYMENT_META_KEY]: sent } })) as ToolResult;
      expect(out).toMatchObject({ isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 400, refusal: { error: 'malformed_payment' } } } });
      expect(paymentRequiredOf(out)).toMatchObject({ error: 'malformed_payment', accepts: OFFER });
      expect(out._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toBeUndefined();
      // The pipeline only read the offer, unpaid.
      expect(calls.map((c) => [c.payment, c.forOffer])).toEqual([[null, true]]);
    }
  });

  it('marks the unpaid run that reads a refusal offer, and no other', async () => {
    await client.callTool({ name: 'meter_agent', arguments: { token: '5' } });
    expect(calls.map((c) => c.forOffer)).toEqual([false]);
  });

  it('refuses a JSON-RPC batch before any message in it runs', async () => {
    const payment = { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: '4', lane: 0, voucher: 'aa', sig: 'bb' } };
    const msg = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'meter_agent', arguments: { token: '5' }, _meta: { [MCP_PAYMENT_META_KEY]: payment } } });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26' };
    const res = await handler(new Request('https://meter.example/mcp', { method: 'POST', headers, body: JSON.stringify([msg(1), msg(1)]) }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    expect(calls).toHaveLength(0);
    const one = await handler(new Request('https://meter.example/mcp', { method: 'POST', headers, body: JSON.stringify(msg(2)) }));
    expect(one.status).toBe(200);
    expect(calls).toHaveLength(1);
    const big = await handler(new Request('https://meter.example/mcp', { method: 'POST', headers, body: ' '.repeat(65 * 1024) }));
    expect(big.status).toBe(413);
    expect((await handler(new Request('https://meter.example/mcp', { method: 'POST', headers, body: '{' }))).status).toBe(400);
  });

  it('refuses invalid arguments before the pipeline sees the call', async () => {
    const out = (await client.callTool({ name: 'meter_agent', arguments: { token: '5', extra: 'x' } })) as ToolResult;
    expect(out).toMatchObject({ isError: true, _meta: { [CCD_TAB_META_KEY]: { status: 400, refusal: { error: 'invalid_arguments' } } } });
    expect(calls).toHaveLength(0);
  });

  it('answers an unknown tool with a JSON-RPC error', async () => {
    await expect(client.callTool({ name: 'nope', arguments: {} })).rejects.toThrow(/nope not found/);
  });

  it('is stateless: GET and DELETE answer 405', async () => {
    expect((await handler(new Request('https://meter.example/mcp'))).status).toBe(405);
    expect((await handler(new Request('https://meter.example/mcp', { method: 'DELETE' }))).status).toBe(405);
  });
});
