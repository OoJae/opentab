/**
 * The MCP endpoint (`POST /mcp`): priced routes as tools, each call paid through the gate's own tab
 * and exact middlewares, its receipt in `_meta["x402/payment-response"]` (spec §4.1).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { decodeReceiptV1, ed25519PublicKey, ed25519Verify, encodeVoucherV1, fromHex, jcs, requestHash, responseHash, sha256, toHex, VoucherV1Codec, type VoucherV1, zeroHash } from '@opentab/codec';
import { CCD_TAB_META_KEY, MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, type PaidTool, paymentRequiredOf, type ToolResult } from '@opentab/mcp/wire';
import { afterEach, describe, expect, it } from 'vitest';
import { ExactPaymentLog, parsePrices } from '../src/index.js';
import { IdempotentFacilitator } from './exactFacilitator.js';
import { BUREAU, BUYER_SEED, EXACT_PRICE, exactHeader, type Fixture, fixture, GENESIS, NETWORK, PUBLIC, SELLER_SEED, TAB_ID, T0 } from './helpers.js';

const QUOTE: PaidTool = {
  name: 'quote',
  description: 'A quote.',
  inputSchema: { type: 'object', properties: { i: { type: 'string' } }, required: ['i'] },
  route: { method: 'GET', path: '/v1/quote', query: ['i'] },
};
const ECHO: PaidTool = {
  name: 'echo',
  description: 'Echoes.',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  route: { method: 'POST', path: '/v1/echo', body: ['text'] },
};

/** A buyer's voucher for a tool call, as the x402 payment of its `_meta`. */
function toolVoucher(name: string, args: Record<string, unknown>, opts: { lane?: number; maxPrice?: bigint; pathAndQuery?: string } = {}) {
  const voucher: VoucherV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: TAB_ID,
    lane: opts.lane ?? 0,
    seq: 1n,
    ackedCumulative: 0n,
    maxPrice: opts.maxPrice ?? 1_000n,
    requestHash: requestHash('POST', opts.pathAndQuery ?? `/mcp/tools/${name}`, jcs(args)),
    prevReceiptHash: zeroHash(),
    issuedAt: BigInt(T0),
  };
  const sig = VoucherV1Codec.sign(voucher, BUYER_SEED);
  const payment = { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: TAB_ID.toString(), lane: voucher.lane, voucher: toHex(encodeVoucherV1(voucher)), sig: toHex(sig) } };
  return { voucher, payment };
}

let f: Fixture;
let client: Client;

async function start(extra: Parameters<typeof fixture>[1] = {}): Promise<void> {
  f = await fixture({ mcp: { tools: [QUOTE, ECHO] } }, extra);
  client = new Client({ name: 'buyer', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), { fetch: async (input, init) => f.gate.app.fetch(new Request(input, init)) }));
  started = { client, f };
}

let started: { client: Client; f: Fixture } | null = null;

afterEach(async () => {
  await started?.client.close();
  await started?.f.close();
  started = null;
});

const call = async (name: string, args: Record<string, unknown>, payment?: unknown): Promise<ToolResult> =>
  (await client.callTool({ name, arguments: args, ...(payment === undefined ? {} : { _meta: { [MCP_PAYMENT_META_KEY]: payment } }) })) as ToolResult;

describe('tab-gate MCP endpoint', () => {
  it('lists the priced routes as tools at their prices', async () => {
    await start();
    const { tools } = await client.listTools();
    expect(tools.map((t) => [t.name, t._meta?.[CCD_TAB_META_KEY]])).toEqual([
      ['quote', { asset: 'CCD', priceMicroCcd: '1000' }],
      ['echo', { asset: 'CCD', priceMicroCcd: '5000' }],
    ]);
  });

  it('answers an unpaid call with the 402 offer of its route, before the upstream', async () => {
    await start();
    const out = await call('quote', { i: '3' });
    expect(out.isError).toBe(true);
    const required = paymentRequiredOf(out);
    expect(required).toMatchObject({ error: 'payment_required', resource: { url: 'mcp://tool/quote' } });
    expect(required?.accepts).toEqual([
      expect.objectContaining({ scheme: 'batch-settlement', network: NETWORK, amount: '1000', extra: expect.objectContaining({ binding: 'ccd-tab/v1', termsUrl: `${PUBLIC}/.well-known/ccd-tab/terms`, maxPricePerCall: '1000' }) }),
    ]);
    expect(f.upstream.calls).toHaveLength(0);
  });

  it('serves a voucher-paid call and returns the receipt, which binds the voucher and the content bytes', async () => {
    await start();
    const { voucher, payment } = toolVoucher('quote', { i: '3' });
    const out = await call('quote', { i: '3' }, payment);
    expect(out.isError).toBeUndefined();
    expect(f.upstream.calls.map((c) => [c.method, c.url, c.headers.has('payment-signature')])).toEqual([['GET', 'https://upstream.internal/base/v1/quote?i=3', false]]);
    const settled = out._meta?.[MCP_PAYMENT_RESPONSE_META_KEY] as { success: boolean; network: string; extra: { commitmentId: string; charged: string; receipt: string; sig: string } };
    expect(settled).toMatchObject({ success: true, transaction: '', network: NETWORK, amount: '' });
    expect(settled.extra.charged).toBe('1000');
    const receiptBytes = fromHex(settled.extra.receipt);
    const receipt = decodeReceiptV1(receiptBytes);
    expect(receipt).toMatchObject({ tabId: TAB_ID, lane: 0, seq: 1n, charged: 1000n, chargedCumulative: 1000n });
    expect(toHex(receipt.voucherHash)).toBe(toHex(sha256(encodeVoucherV1(voucher))));
    expect(settled.extra.commitmentId).toBe(toHex(receipt.voucherHash));
    const text = (out.content[0] as { text: string }).text;
    expect(toHex(receipt.responseHash)).toBe(toHex(responseHash(text)));
    expect(ed25519Verify(fromHex(settled.extra.sig), receiptBytes, ed25519PublicKey(SELLER_SEED))).toBe(true);
    expect(f.gate.metrics.render()).toContain('tabgate_mcp_calls_total{outcome="paid"} 1');
    // Counted with the gate's other charged calls, as an MCP one.
    expect(f.gate.metrics.get('tabgate_paid_calls_total', { payment: 'tab', via: 'mcp' })).toBe(1n);
    expect(f.gate.metrics.get('tabgate_paid_calls_total', { payment: 'tab', via: 'http' })).toBe(0n);
  });

  it('answers the same voucher again with the same receipt and content, charging once', async () => {
    await start();
    const { payment } = toolVoucher('echo', { text: 'hello' }, { maxPrice: 5_000n });
    const first = await call('echo', { text: 'hello' }, payment);
    const again = await call('echo', { text: 'hello' }, payment);
    expect(again.content).toEqual(first.content);
    expect(again._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toEqual(first._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]);
    expect(f.upstream.calls.map((c) => [c.method, c.url, c.body])).toEqual([['POST', 'https://upstream.internal/base/v1/echo', '{"text":"hello"}']]);
    expect((await f.gate.engine.tabStatus(TAB_ID))?.receiptedTotal).toBe(5_000n);
  });

  it('refuses a voucher bound to another request or arguments, with nothing charged', async () => {
    await start();
    const http = toolVoucher('quote', { i: '3' }, { pathAndQuery: '/v1/quote?i=3' });
    const other = toolVoucher('quote', { i: '4' });
    for (const p of [http.payment, other.payment]) {
      const out = await call('quote', { i: '3' }, p);
      expect(paymentRequiredOf(out)?.error).toBe('request_hash_mismatch');
      expect(out._meta?.[CCD_TAB_META_KEY]).toMatchObject({ status: 402, refusal: { error: 'request_hash_mismatch' } });
    }
    const low = toolVoucher('echo', { text: 'x' }, { maxPrice: 1_000n });
    expect(paymentRequiredOf(await call('echo', { text: 'x' }, low.payment))?.error).toBe('max_price_too_low');
    expect(f.upstream.calls).toHaveLength(0);
  });

  it('does not serve the bound path over HTTP: a tool voucher pays only the tool call', async () => {
    await start();
    const { payment } = toolVoucher('quote', { i: '3' });
    const res = await f.gate.app.request('/mcp/tools/quote', {
      method: 'POST',
      headers: { 'PAYMENT-SIGNATURE': Buffer.from(JSON.stringify(payment)).toString('base64') },
      body: jcs({ i: '3' }),
    });
    expect(res.status).toBe(404);
    expect(f.upstream.calls).toHaveLength(0);
  });

  it("counts a refused paid tool call in the client's refusal bucket, though the MCP answer is a 200", async () => {
    f = await fixture({ mcp: { tools: [QUOTE, ECHO] }, paidRefusalLimit: { capacity: 1, refillPerSecond: 0.001 } });
    client = new Client({ name: 'buyer', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), { fetch: async (input, init) => f.gate.app.fetch(new Request(input, init)) }));
    started = { client, f };
    // Served and unpaid calls never count.
    expect((await call('quote', { i: '1' }, toolVoucher('quote', { i: '1' }).payment)).isError).toBeUndefined();
    expect((await call('quote', { i: '2' })).isError).toBe(true);
    expect(paymentRequiredOf(await call('quote', { i: '3' }, toolVoucher('quote', { i: '3' }, { lane: 1, maxPrice: 999n }).payment))?.error).toBe('max_price_too_low');
    const limited = await f.gate.app.request(`${PUBLIC}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    expect(limited.status).toBe(429);
    expect(f.gate.metrics.get('tabgate_rate_limited_total', { route: 'mcp' })).toBe(1n);
  });

  it('refuses a refusal of standing with its own status, offer included, counted once', async () => {
    await start();
    f.bureau.decision = { go: false, code: 4, reason: 'OwnerDefaulted' };
    const out = await call('quote', { i: '3' }, toolVoucher('quote', { i: '3' }).payment);
    expect(paymentRequiredOf(out)).toMatchObject({ error: 'owner_defaulted', accepts: [expect.objectContaining({ scheme: 'batch-settlement' })] });
    expect(out._meta?.[CCD_TAB_META_KEY]).toMatchObject({ status: 403 });
    // The unpaid run that read the offer is not a second call.
    expect(f.gate.metrics.render()).toContain('tabgate_mcp_calls_total{outcome="refused"} 1');
  });

  it('serves no payment sent in another form than a PaymentPayload object (a JSON string, base64)', async () => {
    await start();
    const { payment } = toolVoucher('quote', { i: '3' });
    for (const sent of [JSON.stringify(payment), Buffer.from(JSON.stringify(payment)).toString('base64')]) {
      const out = await call('quote', { i: '3' }, sent);
      expect(out._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toBeUndefined();
      expect(paymentRequiredOf(out)?.error).toBe('malformed_payment');
      expect(out._meta?.[CCD_TAB_META_KEY]).toMatchObject({ status: 400 });
    }
    expect(f.upstream.calls).toHaveLength(0);
    expect((await f.gate.engine.tabStatus(TAB_ID))?.receiptedTotal ?? 0n).toBe(0n);
    // The same voucher as an object is still good: the refusals claimed nothing.
    expect((await call('quote', { i: '3' }, payment))._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toMatchObject({ success: true });
  });

  it('refuses a JSON-RPC batch: one call per POST', async () => {
    await start();
    const msg = (id: number, lane: number) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'quote', arguments: { i: '3' }, _meta: { [MCP_PAYMENT_META_KEY]: toolVoucher('quote', { i: '3' }, { lane }).payment } },
    });
    const res = await f.gate.app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26' },
      body: JSON.stringify([msg(1, 0), msg(1, 1)]),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: -32600 } });
    expect(f.upstream.calls).toHaveLength(0);
  });

  it('takes an exact payment in _meta, settled once for HTTP and MCP together', async () => {
    const fac = new IdempotentFacilitator();
    await start({ exact: fac.offer, exactPayments: new ExactPaymentLog() });
    const unpaid = paymentRequiredOf(await call('quote', { i: '3' }));
    expect(unpaid?.accepts.map((a) => [a['scheme'], a['amount']])).toEqual([
      ['exact', EXACT_PRICE],
      ['batch-settlement', '1000'],
    ]);
    const header = exactHeader({ marker: 'mcp' });
    const payment = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as Record<string, unknown>;
    const out = await call('quote', { i: '3' }, payment);
    expect(out.isError).toBeUndefined();
    expect(out._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toMatchObject({ success: true, network: NETWORK });
    expect(fac.transfers).toBe(1);
    // The same payment over HTTP is used up.
    const replay = await f.gate.app.request('/v1/quote?i=3', { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ message: 'payment_already_used' });
    expect(f.upstream.calls).toHaveLength(1);
  });

  it('refuses tools over routes it does not price, and MCP in passthrough mode', async () => {
    await expect(fixture({ mcp: { tools: [{ ...QUOTE, route: { method: 'GET', path: '/v2/quote', query: ['i'] } }] } })).rejects.toThrow(/not in PRICES/);
    await expect(fixture({ mode: 'passthrough', passthroughSecret: 'x'.repeat(40), mcp: { tools: [QUOTE] } })).rejects.toThrow(/full mode/);
    await expect(fixture({ prices: parsePrices('{"GET /v1/quote": "1000", "POST /*": "5000"}'), mcp: { tools: [QUOTE] } })).rejects.toThrow(/must not price \/mcp\/tools/);
  });
});
