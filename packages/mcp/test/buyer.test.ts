import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Tab } from '@opentab/client';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuyerProxy, listedPrice, type SellerConnection, SellerLink, type SellerTools, TAB_STATUS_TOOL, toolCallFetch, withPaidHints } from '../src/buyer.js';
import { listedTool } from '../src/server.js';
import { CCD_TAB_META_KEY, MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, type PaidTool, type ToolResult } from '../src/wire.js';

const ORIGIN = 'https://meter.example';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const RECEIPT = { commitmentId: 'ab'.repeat(32), charged: '5000', receipt: 'cd'.repeat(172), sig: 'ef'.repeat(64) };
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const tool = (name: string): PaidTool => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: { token: { type: 'string' } }, required: ['token'] },
  route: { method: 'GET', path: '/v1/agents/{token}' },
});
const AGENT = listedTool(tool('meter_agent'), 5_000n);
const ASK = listedTool(tool('meter_ask'), 3_000_000n);
const FREE: Tool = { name: 'free_echo', inputSchema: { type: 'object' } };
/** Meter's hints on its paid tools (agents/meter/src/mcp.ts): read-only and idempotent. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function paid(text: string): ToolResult {
  return {
    content: [{ type: 'text', text }],
    _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: { success: true, transaction: '', network: NETWORK, amount: '', extra: RECEIPT }, [CCD_TAB_META_KEY]: { status: 200 } },
  };
}

class FakeSeller implements SellerTools {
  readonly calls: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> }[] = [];
  answer: (name: string) => unknown = () => paid('{}');
  async listTools(): Promise<{ tools: Tool[] }> {
    return { tools: [AGENT, ASK, FREE] };
  }
  async callTool(params: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> }): Promise<unknown> {
    this.calls.push(params);
    const a = this.answer(params.name);
    if (a instanceof Error) throw a;
    return a;
  }
}

describe('toolCallFetch', () => {
  it('sends a tool URL to the seller as a tools/call with the voucher in _meta and returns tab-gate answer', async () => {
    const seller = new FakeSeller();
    seller.answer = () => paid('{"agent":5}');
    const base = async (): Promise<Response> => new Response('terms');
    const f = toolCallFetch(ORIGIN, seller, base);
    const payment = { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: '4', lane: 0, voucher: 'aa', sig: 'bb' } };
    const res = await f(`${ORIGIN}/mcp/tools/meter_agent`, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': b64(payment) }, body: '{"token":"5"}' });
    expect(seller.calls[0]).toEqual({ name: 'meter_agent', arguments: { token: '5' }, _meta: { [MCP_PAYMENT_META_KEY]: payment } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"agent":5}');
    expect(res.headers.get('PAYMENT-RESPONSE')).toBe(b64(RECEIPT));
    // Anything else (terms, handshake, tab status) goes over HTTP.
    expect(await (await f(`${ORIGIN}/.well-known/ccd-tab/terms`)).text()).toBe('terms');
    expect(seller.calls).toHaveLength(1);
  });

  it('answers a JSON-RPC error 400 and an HTTP status of the endpoint as that status; rethrows a lost connection', async () => {
    const seller = new FakeSeller();
    const f = toolCallFetch(ORIGIN, seller, fetch);
    const call = () => f(`${ORIGIN}/mcp/tools/x`, { method: 'POST', body: '{}' });
    seller.answer = () => new McpError(ErrorCode.InvalidParams, 'Tool x not found');
    expect(await (await call()).json()).toMatchObject({ error: 'mcp_error' });
    seller.answer = () => new StreamableHTTPError(429, 'Error POSTing to endpoint: {"error":"rate_limited"}');
    const limited = await call();
    expect([limited.status, ((await limited.json()) as { error: string }).error]).toEqual([429, 'rate_limited']);
    seller.answer = () => new TypeError('fetch failed');
    await expect(call()).rejects.toThrow(TypeError);
    expect((await f(`${ORIGIN}/mcp/tools/x`)).status).toBe(404);
  });

  it('rethrows a call that got no answer (timeout, closed connection): the seller may have served it', async () => {
    const seller = new FakeSeller();
    const f = toolCallFetch(ORIGIN, seller, fetch);
    const call = () => f(`${ORIGIN}/mcp/tools/x`, { method: 'POST', body: '{}' });
    for (const e of [new McpError(ErrorCode.RequestTimeout, 'Request timed out', { timeout: 120_000 }), new McpError(ErrorCode.ConnectionClosed, 'Connection closed')]) {
      seller.answer = () => e;
      await expect(call()).rejects.toBe(e);
    }
  });
});

/** A Tab stand-in: records the max price of each call and answers through `answer`. */
function fakeTab(answer: (maxPrice: bigint, body: string) => Response): { tab: Tab; prices: bigint[] } {
  const prices: bigint[] = [];
  const tab = {
    tabId: 4n,
    view: { status: 'Active' },
    priced: (maxPrice: bigint) => async (_url: string, init?: RequestInit) => {
      prices.push(maxPrice);
      return answer(maxPrice, String(init?.body === undefined ? '' : new TextDecoder().decode(init.body as Uint8Array)));
    },
    status: () => ({ tabId: 4n, limit: 20_000_000n, settledTotal: 0n, receiptedTotal: 5_000n, outstanding: 5_000n, calls: 1, lanes: [{ lane: 0, seq: 1n, cumulative: 5_000n, blocked: false }] }),
  } as unknown as Tab;
  return { tab, prices };
}

let host: Client | null = null;
afterEach(async () => {
  await host?.close();
  host = null;
});

async function connect(opts: Parameters<typeof createBuyerProxy>[0]): Promise<Client> {
  const proxy = createBuyerProxy(opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await proxy.connect(a);
  host = new Client({ name: 'host', version: '0' });
  await host.connect(b);
  return host;
}

const receiptHeaders = { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64(RECEIPT) };

describe('the buyer proxy', () => {
  it('lists the seller tools and its own free status tool', async () => {
    const seller = new FakeSeller();
    const c = await connect({ origin: ORIGIN, seller, tab: async () => fakeTab(() => new Response()).tab, maxPricePerCall: 3_000_000n });
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual(['meter_agent', 'meter_ask', 'free_echo', TAB_STATUS_TOOL]);
    expect(listedPrice(AGENT)).toBe(5_000n);
    expect(listedPrice(FREE)).toBeNull();
  });

  it('pays each call at its listed price, with the arguments as the bound JCS body', async () => {
    const { tab, prices } = fakeTab((_p, body) => new Response(`{"echo":${body}}`, { status: 200, headers: receiptHeaders }));
    const c = await connect({ origin: ORIGIN, seller: new FakeSeller(), tab: async () => tab, maxPricePerCall: 3_000_000n });
    const out = (await c.callTool({ name: 'meter_agent', arguments: { token: '5' } })) as ToolResult;
    expect(out.isError).toBeUndefined();
    expect(out.content).toEqual([{ type: 'text', text: '{"echo":{"token":"5"}}' }]);
    expect(out._meta?.[CCD_TAB_META_KEY]).toEqual({ tabId: '4', status: 200, chargedMicroCcd: '5000' });
    await c.callTool({ name: 'meter_ask', arguments: { token: '5' } });
    expect(prices).toEqual([5_000n, 3_000_000n]);
  });

  it('pays nothing for a tool over its maximum price and forwards free tools unpaid', async () => {
    const seller = new FakeSeller();
    seller.answer = () => ({ content: [{ type: 'text', text: 'free' }] });
    const { tab, prices } = fakeTab(() => new Response());
    const c = await connect({ origin: ORIGIN, seller, tab: async () => tab, maxPricePerCall: 1_000_000n });
    const over = (await c.callTool({ name: 'meter_ask', arguments: { token: '5' } })) as ToolResult;
    expect(over.isError).toBe(true);
    expect((over.content[0] as { text: string }).text).toContain('over_max_price');
    expect(((await c.callTool({ name: 'free_echo', arguments: {} })) as ToolResult).content).toEqual([{ type: 'text', text: 'free' }]);
    expect(prices).toEqual([]);
  });

  it('pays the 402 price once when the seller asks more than it listed, within the cap', async () => {
    const asked = b64({ x402Version: 2, error: 'max_price_too_low', resource: { url: 'x' }, accepts: [{ scheme: 'batch-settlement', amount: '7000' }] });
    const { tab, prices } = fakeTab((p) =>
      p < 7_000n
        ? new Response('{"error":"max_price_too_low"}', { status: 402, headers: { 'PAYMENT-REQUIRED': asked } })
        : new Response('{}', { status: 200, headers: receiptHeaders }),
    );
    const c = await connect({ origin: ORIGIN, seller: new FakeSeller(), tab: async () => tab, maxPricePerCall: 10_000n });
    expect(((await c.callTool({ name: 'meter_agent', arguments: { token: '5' } })) as ToolResult).isError).toBeUndefined();
    expect(prices).toEqual([5_000n, 7_000n]);
  });

  it('reports a refusal as an error saying nothing was charged', async () => {
    const { tab } = fakeTab(() => new Response('{"error":"past_due","message":"settle cycle 2"}', { status: 403 }));
    const c = await connect({ origin: ORIGIN, seller: new FakeSeller(), tab: async () => tab, maxPricePerCall: 3_000_000n });
    const out = (await c.callTool({ name: 'meter_agent', arguments: { token: '5' } })) as ToolResult;
    expect(out.isError).toBe(true);
    expect(JSON.parse((out.content[0] as { text: string }).text)).toEqual({ paid: false, status: 403, refusal: { error: 'past_due', message: 'settle cycle 2' } });
  });

  it('answers no_tab when it holds no tab and may not open one, and shows the tab in its status tool', async () => {
    let held: Tab | null = null;
    const { tab } = fakeTab(() => new Response('{}', { status: 200, headers: receiptHeaders }));
    const c = await connect({
      origin: ORIGIN,
      seller: new FakeSeller(),
      tab: async () => {
        if (held === null) throw new Error('no tab with https://meter.example');
        return held;
      },
      heldTab: () => held,
      maxPricePerCall: 3_000_000n,
    });
    expect(JSON.parse(((await c.callTool({ name: TAB_STATUS_TOOL, arguments: {} })) as ToolResult & { content: { text: string }[] }).content[0]?.text ?? '')).toMatchObject({ tab: null });
    expect(((await c.callTool({ name: 'meter_agent', arguments: { token: '5' } })) as ToolResult).isError).toBe(true);
    held = tab;
    const status = JSON.parse(((await c.callTool({ name: TAB_STATUS_TOOL, arguments: {} })) as ToolResult & { content: { text: string }[] }).content[0]?.text ?? '');
    expect(status).toMatchObject({ tabId: '4', state: 'Active', receiptedTotal: '5000', outstanding: '5000', lanes: [{ lane: 0, seq: '1' }] });
  });
});

describe("a listing while the seller's MCP endpoint is down (OPS-24)", () => {
  const down: SellerTools = {
    listTools: async () => {
      throw new TypeError('fetch failed');
    },
    callTool: async () => ({ content: [] }),
  };

  it('answers with its own tool alone and reports the failure when the runner can tell the host to list again', async () => {
    const failures: unknown[] = [];
    const c = await connect({ origin: ORIGIN, seller: down, tab: async () => fakeTab(() => new Response()).tab, maxPricePerCall: 3_000_000n, onListFailed: (e) => void failures.push(e) });
    expect(c.getServerCapabilities()?.tools).toEqual({ listChanged: true });
    expect((await c.listTools()).tools.map((t) => t.name)).toEqual([TAB_STATUS_TOOL]);
    expect(failures).toHaveLength(1);
  });

  it('fails the listing as the seller did otherwise, and declares no list changes', async () => {
    const c = await connect({ origin: ORIGIN, seller: down, tab: async () => fakeTab(() => new Response()).tab, maxPricePerCall: 3_000_000n });
    expect(c.getServerCapabilities()?.tools).toEqual({ listChanged: false });
    await expect(c.listTools()).rejects.toThrow();
  });
});

describe('paid tools as the host sees them (SEC-14)', () => {
  it('marks every priced tool neither read-only nor idempotent, keeps the seller hints otherwise, and lists a free tool as it is', async () => {
    const seller = new FakeSeller();
    const lookup = listedTool({ ...tool('meter_agent'), annotations: READ_ONLY }, 5_000n);
    const freeReadOnly: Tool = { ...FREE, annotations: { readOnlyHint: true, idempotentHint: true } };
    seller.listTools = async () => ({ tools: [lookup, ASK, freeReadOnly] });
    const c = await connect({ origin: ORIGIN, seller, tab: async () => fakeTab(() => new Response()).tab, maxPricePerCall: 3_000_000n });
    const { tools } = await c.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('meter_agent')?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(byName.get('meter_ask')?.annotations).toEqual({ readOnlyHint: false, idempotentHint: false });
    expect(byName.get('free_echo')?.annotations).toEqual({ readOnlyHint: true, idempotentHint: true });
    // The seller's own listing is not changed in place.
    expect(lookup.annotations).toEqual(READ_ONLY);
    expect(withPaidHints(freeReadOnly)).toBe(freeReadOnly);
  });
});

describe('SellerLink', () => {
  it('connects on first use, again after a connect that failed, and closes the connection', async () => {
    const seller = new FakeSeller();
    let closed = 0;
    const connection: SellerConnection = { listTools: () => seller.listTools(), callTool: (p) => seller.callTool(p), close: async () => void closed++ };
    const attempts: string[] = [];
    let up = false;
    const link = new SellerLink(async () => {
      attempts.push(up ? 'up' : 'down');
      if (!up) throw new TypeError('fetch failed');
      return connection;
    });
    await expect(link.connect()).rejects.toThrow('fetch failed');
    await expect(link.listTools()).rejects.toThrow('fetch failed');
    up = true;
    expect((await link.listTools()).tools.map((t) => t.name)).toEqual(['meter_agent', 'meter_ask', 'free_echo']);
    await link.callTool({ name: 'free_echo', arguments: {} });
    await link.connect();
    expect(attempts).toEqual(['down', 'down', 'up']);
    expect(seller.calls.map((c) => c.name)).toEqual(['free_echo']);
    await link.close();
    expect(closed).toBe(1);
    await expect(link.listTools()).rejects.toThrow(/closed/);
  });

  it('closes without waiting for a connect still under way, and closes that connection once it connects', async () => {
    let connected!: (c: SellerConnection) => void;
    let closed = 0;
    const link = new SellerLink(() => new Promise<SellerConnection>((resolve) => (connected = resolve)));
    const pending = link.connect();
    await link.close();
    expect(closed).toBe(0);
    connected({ listTools: async () => ({ tools: [] }), callTool: async () => ({}), close: async () => void closed++ });
    await pending;
    await new Promise((r) => setTimeout(r, 0));
    expect(closed).toBe(1);
  });
});

describe('the status tool with more than one held tab', () => {
  it('names the other tabs this proxy holds, with what is outstanding on each', async () => {
    const { tab } = fakeTab(() => new Response());
    const other = { tabId: 9n, view: { status: 'Defaulted' }, status: () => ({ outstanding: 7_000n }) } as unknown as Tab;
    const c = await connect({ origin: ORIGIN, seller: new FakeSeller(), tab: async () => tab, heldTab: () => tab, heldTabs: () => [tab, other], maxPricePerCall: 3_000_000n });
    const status = JSON.parse(((await c.callTool({ name: TAB_STATUS_TOOL, arguments: {} })) as ToolResult & { content: { text: string }[] }).content[0]?.text ?? '');
    expect(status).toMatchObject({ tabId: '4', otherTabs: [{ tabId: '9', state: 'Defaulted', outstanding: '7000' }] });
  });
});
