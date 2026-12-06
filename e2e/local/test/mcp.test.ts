/**
 * The local loop over MCP (spec §4.1), with no network beyond 127.0.0.1: an MCP host calls a paid
 * tool through the buyer's local proxy (@opentab/mcp), which opens a tab on the first call (the
 * seller's offer from the tool's unpaid answer, the handshake, one sponsored openTab through the
 * facilitator), pays every call with a voucher signed through keyd's socket in
 * `_meta["x402/payment"]`, and gets each receipt in `_meta["x402/payment-response"]` from tab-gate's
 * MCP endpoint over real HTTP. Then it settles the finished cycle with one sponsored settleTab.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { caip2FromGenesis, decodeReceiptV1, ed25519Verify, fromHex, responseHash, toHex } from '@opentab/codec';
import { CCD_TAB_META_KEY, createBuyerProxy, MemoryTabRecords, type PaidTool, TabKeeper, toolCallFetch, type ToolResult } from '@opentab/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUREAU, CCD, GENESIS, type Loop, PRICE, startLoop } from '../src/loop.js';

const QUOTE: PaidTool = {
  name: 'quote',
  title: 'Quote',
  description: 'A quote for i.',
  inputSchema: { type: 'object', properties: { i: { type: 'string' } }, required: ['i'] },
  route: { method: 'GET', path: '/v1/quote', query: ['i'] },
};
const CYCLE_MS = 600_000n;
const CALLS = 24;

let loop: Loop;
let seller: Client;
let host: Client;
let keeper: TabKeeper;
const records = new MemoryTabRecords();
/** Every paid tool result the host got. */
const results: ToolResult[] = [];

beforeAll(async () => {
  loop = await startLoop({ mcpTools: [QUOTE] });
  seller = new Client({ name: 'opentab-mcp', version: '0' });
  await seller.connect(new StreamableHTTPClientTransport(new URL(`${loop.gate1Url}/mcp`)));
  // Captures what the seller's MCP endpoint answered, before the proxy turns it into the host's result.
  const capturing = {
    listTools: (p?: { cursor?: string }) => seller.listTools(p),
    callTool: async (...args: Parameters<Client['callTool']>) => {
      const out = (await seller.callTool(...args)) as ToolResult;
      if (out._meta?.['x402/payment-response'] !== undefined) results.push(out);
      return out;
    },
  };
  const client = loop.newClient('a', toolCallFetch(loop.gate1Url, capturing, fetch));
  keeper = new TabKeeper({
    origin: loop.gate1Url,
    buyerToken: loop.buyerA.token,
    lineId: loop.lineA,
    client,
    seller: capturing,
    network: caip2FromGenesis(GENESIS),
    bureau: BUREAU,
    records,
    open: { limit: 50n * CCD, cycleMs: CYCLE_MS, maxLanes: 4 },
    maxPricePerCall: PRICE,
  });
  const proxy = createBuyerProxy({ origin: loop.gate1Url, seller: capturing, tab: (tool, a) => keeper.ensure(tool, a), heldTab: () => keeper.held(), maxPricePerCall: PRICE });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await proxy.connect(a);
  host = new Client({ name: 'host', version: '0' });
  await host.connect(b);
}, 60_000);

afterAll(async () => {
  await host?.close();
  await seller?.close();
  await loop?.close();
});

const quote = async (i: number) => (await host.callTool({ name: 'quote', arguments: { i: String(i) } })) as ToolResult & { content: { text: string }[] };

describe('MCP host → buyer proxy → tab-gate MCP over HTTP, on a tab opened by the proxy', () => {
  it('lists the gate tools at their prices', async () => {
    const { tools } = await host.listTools();
    expect(tools.find((t) => t.name === 'quote')?._meta?.[CCD_TAB_META_KEY]).toMatchObject({ priceMicroCcd: PRICE.toString() });
  });

  it('opens a tab on the first paid call with one sponsored openTab, and pays the call with a voucher', async () => {
    const { node, bureau, buyerA, seller1, sponsor, upstream } = loop;
    const sentBefore = node.sent.length;
    const out = await quote(3);
    expect(out.isError).toBeUndefined();
    expect(JSON.parse(out.content[0]?.text ?? '')).toMatchObject({ quote: 21 });
    const tab = keeper.held();
    expect(tab).not.toBeNull();
    // The record is keyed by the origin, the buyer agent and the line, and names this proxy as its holder (a lease it renews).
    expect(records.list({ origin: loop.gate1Url, buyerToken: loop.buyerA.token, lineId: loop.lineA })).toEqual([
      { tabId: tab?.tabId, sellerToken: seller1.token, holder: process.pid, heartbeat: expect.any(Number) },
    ]);
    // Exactly one transaction: openTab, sent by the buyer wallet and co-signed by the sponsor.
    expect(node.sent.length).toBe(sentBefore + 1);
    expect(node.sent.at(-1)).toMatchObject({ receiveName: 'tab_bureau.openTab', sender: buyerA.wallet.address, sponsor: sponsor.address, ok: true });
    expect(bureau.tabOf(tab!.tabId)).toMatchObject({ lineId: loop.lineA, sellerToken: seller1.token, cycleMs: CYCLE_MS, maxLanes: 4 });
    expect(upstream.served()).toBe(1);
  });

  it('pays many calls on the lanes with zero chain transactions; every receipt binds the voucher and the content bytes', async () => {
    const { node, buyerA, seller1 } = loop;
    const sentBefore = node.sent.length;
    const nonceBefore = node.nonceOf(buyerA.wallet.address);
    loop.clock.advance(1_000);
    const outs = await Promise.all(Array.from({ length: CALLS }, (_, i) => quote(10 + i)));
    expect(outs.every((o) => o.isError === undefined && (o._meta?.[CCD_TAB_META_KEY] as { chargedMicroCcd?: string }).chargedMicroCcd === PRICE.toString())).toBe(true);
    expect(node.sent.length).toBe(sentBefore);
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonceBefore);
    // Checked here independently of the client's own verification.
    expect(results).toHaveLength(CALLS + 1);
    for (const r of results) {
      const extra = (r._meta?.['x402/payment-response'] as { extra: { receipt: string; sig: string; commitmentId: string } }).extra;
      const receipt = decodeReceiptV1(fromHex(extra.receipt));
      expect(toHex(receipt.voucherHash)).toBe(extra.commitmentId);
      expect(toHex(receipt.responseHash)).toBe(toHex(responseHash((r.content[0] as { text: string }).text)));
      expect(ed25519Verify(fromHex(extra.sig), fromHex(extra.receipt), seller1.publicKey, { strict: true })).toBe(true);
    }
    const tab = keeper.held()!;
    expect(tab.status()).toMatchObject({ receiptedTotal: BigInt(CALLS + 1) * PRICE, calls: CALLS + 1 });
    expect((await loop.gate1.engine.tabStatus(tab.tabId))?.receiptedTotal).toBe(BigInt(CALLS + 1) * PRICE);
    expect(loop.gate1.metrics.render()).toContain(`tabgate_mcp_calls_total{outcome="paid"} ${CALLS + 1}`);
  }, 60_000);

  it('settles the finished cycle once inside the grace period: the seller wallet receives exactly the amount due', async () => {
    const { node, bureau, seller1 } = loop;
    const tab = keeper.held()!;
    const view = bureau.tabOf(tab.tabId)!;
    const due = BigInt(CALLS + 1) * PRICE;
    const sellerBefore = node.balanceOf(seller1.wallet.address);
    loop.clock.ms = Number(view.openedAt + view.cycleMs + 5_000n);
    const s = await keeper.settle();
    expect(s).toMatchObject({ cycle: 0, total: due, amount: due, acked: true });
    expect(node.sent.at(-1)).toMatchObject({ receiveName: 'tab_bureau.settleTab', amount: due, ok: true });
    expect(node.balanceOf(seller1.wallet.address) - sellerBefore).toBe(due);
    expect(bureau.state.balance).toBe(0n);
    expect(bureau.tabOf(tab.tabId)).toMatchObject({ settledTotal: due, lastSettledCycle: 0, lastAcked: true });
    // Calls go on in cycle 1 on the same tab, and nothing more is due for cycle 0.
    expect((await quote(99)).isError).toBeUndefined();
    expect(await keeper.settle()).toBeNull();
  }, 60_000);
});
