/**
 * The buyer's wire with MCP: a tool call routed to the seller's MCP connection (services.ts
 * `mcpRoutingFetch`), recorded with its request body (`recordingFetch`), becomes a receipt-log entry
 * the verify kit accepts offline (evidence.ts), counted as an MCP call. TEST ONLY keys; no network
 * beyond a stub, no chain.
 */
import {
  ed25519PublicKey,
  ed25519Sign,
  encodeReceiptV1,
  encodeVoucherV1,
  jcs,
  type ReceiptV1,
  requestHash,
  responseHash,
  sha256,
  testnetGenesis,
  toHex,
  utf8,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import { MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, type SellerTools, type ToolResult } from '@opentab/mcp';
import { verifyReceipts } from '@useopentab/cli';
import { describe, expect, it } from 'vitest';
import { BUREAU } from '../src/config.js';
import { mcpCallsOf, receiptLog, type WireRecord } from '../src/evidence.js';
import { toolReceiptProblem } from '../src/mcpBuyer.js';
import { mcpRoutingFetch, recordingFetch } from '../src/services.js';

const BUYER_SEED = sha256(utf8('TEST ONLY golden path wire buyer'));
const SELLER_SEED = sha256(utf8('TEST ONLY golden path wire seller'));
const buyerKey = ed25519PublicKey(BUYER_SEED);
const sellerKey = ed25519PublicKey(SELLER_SEED);
const genesis = testnetGenesis();
const ORIGIN = 'http://127.0.0.1:9';
const TAB = 31n;
const PRICE = 1_000n;
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64');

/** One voucher on lane 0 (seq 1) for `POST /mcp/tools/quote` with `args`, and the seller's paid tool result for it. */
function paidToolCall(args: Record<string, unknown>, text: string): { header: string; result: ToolResult } {
  const voucher: VoucherV1 = {
    genesis,
    bureau: BUREAU,
    tabId: TAB,
    lane: 0,
    seq: 1n,
    ackedCumulative: 0n,
    maxPrice: PRICE,
    requestHash: requestHash('POST', '/mcp/tools/quote', jcs(args)),
    prevReceiptHash: zeroHash(),
    issuedAt: 1_795_000_000_000n,
  };
  const vBytes = encodeVoucherV1(voucher);
  const receipt: ReceiptV1 = {
    genesis,
    bureau: BUREAU,
    tabId: TAB,
    lane: 0,
    seq: 1n,
    voucherHash: sha256(vBytes),
    responseHash: responseHash(text),
    charged: PRICE,
    chargedCumulative: PRICE,
    issuedAt: voucher.issuedAt + 1n,
  };
  const rBytes = encodeReceiptV1(receipt);
  const header = b64({ x402Version: 2, scheme: 'batch-settlement', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', payload: { tabId: TAB.toString(), lane: 0, voucher: toHex(vBytes), sig: toHex(ed25519Sign(vBytes, BUYER_SEED)) } });
  const result: ToolResult = {
    content: [{ type: 'text', text }],
    _meta: {
      [MCP_PAYMENT_RESPONSE_META_KEY]: {
        success: true,
        transaction: '',
        network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
        amount: '',
        extra: { commitmentId: toHex(sha256(vBytes)), charged: PRICE.toString(), receipt: toHex(rBytes), sig: toHex(ed25519Sign(rBytes, SELLER_SEED)) },
      },
      'ccd-tab/v1': { status: 200 },
    },
  };
  return { header, result };
}

describe('a tool call on the wire', () => {
  it('goes to the MCP connection as a tools/call, is recorded with its body, and makes a receipt-log entry the verify kit accepts', async () => {
    const args = { i: 'b-mcp-0' };
    const text = '{"quote":0,"served":1}';
    const { header, result } = paidToolCall(args, text);
    const calls: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> }[] = [];
    const seller: SellerTools = {
      listTools: async () => ({ tools: [] }),
      callTool: async (params) => {
        calls.push(params);
        return result;
      },
    };
    const http: string[] = [];
    const base: typeof fetch = async (input) => {
      http.push(new Request(input).url);
      return new Response('{}', { status: 200 });
    };
    const wire: WireRecord[] = [];
    const f = recordingFetch(wire, mcpRoutingFetch(new Map([[ORIGIN, seller]]), base));

    const res = await f(`${ORIGIN}/mcp/tools/quote`, { method: 'POST', headers: { 'PAYMENT-SIGNATURE': header, 'content-type': 'application/json' }, body: jcs(args) });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: 'quote', arguments: args });
    expect(calls[0]?._meta?.[MCP_PAYMENT_META_KEY]).toMatchObject({ payload: { tabId: TAB.toString(), lane: 0 } });
    // Everything else goes over HTTP, and an origin with no MCP connection is not routed at all.
    await f(`${ORIGIN}/tab/31/close`, { method: 'POST', body: '{}' });
    await f('http://127.0.0.1:10/mcp/tools/quote', { method: 'POST', body: '{}' });
    expect(http).toEqual([`${ORIGIN}/tab/31/close`, 'http://127.0.0.1:10/mcp/tools/quote']);

    expect(wire[0]).toMatchObject({ url: `${ORIGIN}/mcp/tools/quote`, method: 'POST', status: 200, paymentSignature: header });
    expect(wire[0]?.requestBody).toEqual(jcs(args));
    const log = receiptLog({ wire, genesis, bureau: BUREAU, tabId: TAB, buyerKey, sellerKey });
    expect(log.calls).toHaveLength(1);
    expect(log.calls[0]?.request).toEqual({ method: 'POST', pathAndQuery: '/mcp/tools/quote', bodyHex: toHex(jcs(args)) });
    expect(mcpCallsOf(log)).toBe(1);
    expect((await verifyReceipts(log, null, genesis)).ok).toBe(true);
    // Without the body the request hash cannot be recomputed: the kit fails the call.
    const bodiless = receiptLog({ wire: wire.map(({ requestBody: _drop, ...r }) => r), genesis, bureau: BUREAU, tabId: TAB, buyerKey, sellerKey });
    expect((await verifyReceipts(bodiless, null, genesis)).ok).toBe(false);
  });
});

describe("the runner's own check of a tool receipt", () => {
  const { result } = paidToolCall({ i: '1' }, '{"quote":7}');
  const check = { genesis, bureau: BUREAU, tabId: TAB, sellerKey, price: PRICE };

  it('passes a receipt of this tab, at the price, over the content, signed by the seller', () => {
    expect(toolReceiptProblem(result, check)).toBeNull();
  });

  it('names what is wrong otherwise', () => {
    expect(toolReceiptProblem({ ...result, isError: true }, check)).toBe('the tool call answered isError');
    expect(toolReceiptProblem({ content: result.content }, check)).toMatch(/^no receipt/);
    expect(toolReceiptProblem(result, { ...check, tabId: 32n })).toBe('the receipt names another network, bureau or tab');
    expect(toolReceiptProblem(result, { ...check, price: 2_000n })).toBe('the receipt charges 1000, not 2000');
    expect(toolReceiptProblem({ ...result, content: [{ type: 'text', text: '{"quote":8}' }] }, check)).toBe("the receipt's response_hash does not cover the content");
    expect(toolReceiptProblem(result, { ...check, sellerKey: buyerKey })).toBe("the receipt is not signed by the seller's key");
    const meta = result._meta?.[MCP_PAYMENT_RESPONSE_META_KEY] as { extra: Record<string, string> };
    const other = { ...result, _meta: { ...result._meta, [MCP_PAYMENT_RESPONSE_META_KEY]: { ...meta, extra: { ...meta.extra, commitmentId: toHex(zeroHash()) } } } };
    expect(toolReceiptProblem(other, check)).toBe("the receipt does not answer the answer's voucher");
  });
});
