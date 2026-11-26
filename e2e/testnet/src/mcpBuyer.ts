/**
 * Tab B's MCP calls, made as an MCP host makes them, in process (spec §4.1):
 *
 * - the host is an MCP SDK client, connected over an in-memory transport to @opentab/mcp's buyer
 *   proxy (`createBuyerProxy`), the same proxy `opentab mcp` runs over stdio;
 * - the proxy lists the seller's tools, and pays each paid call from tab B with `Tab.priced` at the
 *   tool's listed price, never above the tab's `maxPricePerCall`;
 * - the buyer client's fetch sends the call to seller 1's MCP endpoint, through its agent's edge, as
 *   a `tools/call` over Streamable HTTP with the voucher in `_meta["x402/payment"]` (`routeMcp`,
 *   @opentab/mcp's `toolCallFetch`), and the wire records it as `POST /mcp/tools/<name>` with the
 *   JCS of its arguments, the request the voucher binds.
 *
 * Every receipt is verified three times: by the Tab before the host sees the answer (seller key,
 * voucher, the content's bytes), by the runner from the seller's own answer
 * ({@link toolReceiptProblem}), and by `verify demo` from the receipt log, whose `request_hash`
 * check shows each MCP call was one.
 *
 * A call keyd refuses `unavailable` (it signed nothing) is made again, as the runner's HTTP calls
 * are (`againWhileKeydUnavailable`).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tab } from '@opentab/client';
import { bytesEqual, type ContractAddress, contractAddressEqual, decodeReceiptV1, ed25519Verify, fromHex, responseHash, toHex } from '@opentab/codec';
import { contentBytes, createBuyerProxy, listedPrice, MCP_PATH, MCP_PAYMENT_RESPONSE_META_KEY, type SellerTools, type ToolResult } from '@opentab/mcp';
import { againWhileKeydUnavailable } from './keyd.js';

export interface McpBuyer {
  /** The tools the host lists through the proxy, each with its listed price (null: free). */
  listTools(): Promise<{ readonly name: string; readonly priceMicroCcd: bigint | null }[]>;
  /** One tool call from the host, as the host gets its result. Calls are made one at a time. */
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** The seller's paid answers as the proxy received them (before it made the host's result of each). */
  readonly paid: readonly ToolResult[];
  close(): Promise<void>;
}

/**
 * Connects to the MCP endpoint at `<origin>/mcp`, routes the buyer's tool calls there (`route`),
 * and starts the proxy paying from `tab`, with an MCP host in front of it.
 */
export async function startMcpBuyer(o: {
  /** The seller's public origin: tab B's origin (the agent front). */
  readonly origin: string;
  readonly tab: Tab;
  readonly maxPricePerCall: bigint;
  readonly route: (origin: string, seller: SellerTools) => void;
  /** The wait before a call keyd refused is made again (tests pass a short one). */
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<McpBuyer> {
  const seller = new Client({ name: 'opentab-ci-golden-path', version: '0.0.0' });
  await seller.connect(new StreamableHTTPClientTransport(new URL(`${o.origin}${MCP_PATH}`)));
  const paid: ToolResult[] = [];
  // Keeps the seller's paid answers, for the runner's own receipt checks.
  const capturing: SellerTools = {
    listTools: (p) => seller.listTools(p),
    callTool: async (params, schema, options) => {
      const out = (await seller.callTool(params, schema, options)) as ToolResult;
      if (out._meta?.[MCP_PAYMENT_RESPONSE_META_KEY] !== undefined) paid.push(out);
      return out;
    },
  };
  o.route(o.origin, capturing);
  // What the proxy's payment threw on the call in progress: keyd's refusal reaches the host only as
  // the proxy's JSON-RPC InternalError, which no longer says it was keyd's or `unavailable`.
  let thrown: unknown = null;
  const paying = throwsTo(o.tab, (e) => {
    thrown = e;
  });
  const proxy = createBuyerProxy({ origin: o.origin, seller: capturing, tab: async () => paying, heldTab: () => o.tab, maxPricePerCall: o.maxPricePerCall });
  const [hostSide, proxySide] = InMemoryTransport.createLinkedPair();
  await proxy.connect(proxySide);
  const host = new Client({ name: 'opentab-ci-host', version: '0.0.0' });
  await host.connect(hostSide);
  let closed: Promise<void> | null = null;
  return {
    paid,
    async listTools() {
      const { tools } = await host.listTools();
      return tools.map((t) => ({ name: t.name, priceMicroCcd: listedPrice(t) }));
    },
    call(name, args) {
      return againWhileKeydUnavailable(
        async () => {
          thrown = null;
          return (await host.callTool({ name, arguments: args })) as ToolResult;
        },
        { refusalOf: () => thrown, ...(o.sleep === undefined ? {} : { sleep: o.sleep }) },
      );
    },
    // Once: the run closes it after tab B's calls, and again on its way out if it stopped before.
    close() {
      closed ??= (async () => {
        await host.close();
        await proxy.close();
        await seller.close();
      })();
      return closed;
    },
  };
}

/**
 * `tab`, reporting to `onThrow` what each of its priced fetches throws (and still throwing it). The
 * proxy pays only through `priced`; every other member is the tab's own, bound to it, since the
 * Tab's private state is reachable only through the tab itself.
 */
export function throwsTo(tab: Tab, onThrow: (e: unknown) => void): Tab {
  return new Proxy(tab, {
    get(target, prop) {
      if (prop === 'priced') {
        return (maxPrice: bigint) => {
          const send = target.priced(maxPrice);
          return async (input: string | URL | Request, init?: RequestInit) => {
            try {
              return await send(input, init);
            } catch (e) {
              onThrow(e);
              throw e;
            }
          };
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const receiptExtraOf = (result: ToolResult): { commitmentId?: unknown; charged?: unknown; receipt?: unknown; sig?: unknown } | null => {
  const settlement = result._meta?.[MCP_PAYMENT_RESPONSE_META_KEY];
  if (typeof settlement !== 'object' || settlement === null) return null;
  const extra = (settlement as { extra?: unknown }).extra;
  return typeof extra === 'object' && extra !== null ? (extra as Record<string, unknown>) : null;
};

const HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * Why the seller's paid answer to one tool call does not carry a valid receipt for it, or null: the
 * receipt names this network, bureau and tab, charges `price`, answers the voucher whose commitment
 * id the answer states, covers the bytes of the answer's content, and is signed by the seller's key.
 */
export function toolReceiptProblem(
  result: ToolResult,
  o: { readonly genesis: Uint8Array; readonly bureau: ContractAddress; readonly tabId: bigint; readonly sellerKey: Uint8Array; readonly price: bigint },
): string | null {
  if (result.isError === true) return 'the tool call answered isError';
  const extra = receiptExtraOf(result);
  if (extra === null) return `no receipt in _meta["${MCP_PAYMENT_RESPONSE_META_KEY}"]`;
  const { commitmentId, receipt: receiptHex, sig } = extra;
  if (typeof commitmentId !== 'string' || typeof receiptHex !== 'string' || typeof sig !== 'string' || ![commitmentId, receiptHex, sig].every((h) => HEX.test(h))) {
    return 'the receipt object is not hex commitmentId, receipt and sig';
  }
  let receipt: ReturnType<typeof decodeReceiptV1>;
  try {
    receipt = decodeReceiptV1(fromHex(receiptHex));
  } catch (e) {
    return `the receipt does not decode (${e instanceof Error ? e.message : String(e)})`;
  }
  if (!bytesEqual(receipt.genesis, o.genesis) || !contractAddressEqual(receipt.bureau, o.bureau) || receipt.tabId !== o.tabId) return 'the receipt names another network, bureau or tab';
  if (receipt.charged !== o.price) return `the receipt charges ${receipt.charged}, not ${o.price}`;
  if (toHex(receipt.voucherHash) !== commitmentId) return "the receipt does not answer the answer's voucher";
  const body = contentBytes(result.content);
  if (body === null || !bytesEqual(receipt.responseHash, responseHash(body))) return "the receipt's response_hash does not cover the content";
  if (!ed25519Verify(fromHex(sig, 64), fromHex(receiptHex), o.sellerKey, { strict: true })) return "the receipt is not signed by the seller's key";
  return null;
}
