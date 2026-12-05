/**
 * The buyer's side: a local MCP server (an MCP host runs it over stdio) that lists a seller's paid
 * tools and forwards each call, paid with the buyer's tab through @opentab/client.
 *
 * The payment is @opentab/client's, unchanged: {@link toolCallFetch} is the `fetch` the buyer client
 * is built with. A request to `<seller>/mcp/tools/<name>` becomes a `tools/call` on the seller's MCP
 * endpoint, its voucher moved from `PAYMENT-SIGNATURE` into `_meta["x402/payment"]`, and the tool
 * result comes back as the HTTP answer tab-gate would have sent (`answerFromToolResult`). So the
 * client's lanes, keyd's voucher rules, the receipt checks (the response hash over the content's
 * bytes, the tab's seller key), corrective resyncs and rewinds all apply as they do over HTTP. Every
 * other request (terms, handshake, `GET /tab/:id`, close) goes over HTTP as before.
 *
 * Each call is paid at its tool's listed price (`Tab.priced`), never above `maxPricePerCall`; a
 * seller that asks more for it (`402 max_price_too_low`) is paid its 402 price once, within that cap.
 * A priced tool reaches the host marked neither read-only nor idempotent ({@link withPaidHints}),
 * whatever the seller declares: every call of it spends from the tab.
 */
import type { Tab } from '@opentab/client';
import { McpError, type CallToolResult, CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import {
  answerFromToolResult,
  CCD_TAB_META_KEY,
  HEADERS,
  MCP_PAYMENT_META_KEY,
  paymentFromHeader,
  paymentRequiredOf,
  TOOL_REQUEST_PREFIX,
  toolArgumentsBody,
  toolRequestPath,
  type ToolResult,
} from './wire.js';

/** What the proxy needs of its connection to the seller (an MCP SDK `Client` fits). */
export interface SellerTools {
  listTools(params?: { cursor?: string }): Promise<{ tools: Tool[]; nextCursor?: string | undefined }>;
  callTool(params: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> }, resultSchema?: undefined, options?: { timeout?: number }): Promise<unknown>;
}

/** A tool call may take this long at the seller (Meter's `ask` makes a model call with one retry). */
export const TOOL_CALL_TIMEOUT_MS = 120_000;

/** A connection to the seller's MCP endpoint that can be closed (an MCP SDK `Client` fits). */
export interface SellerConnection extends SellerTools {
  close(): Promise<void>;
}

/**
 * The seller's MCP endpoint, connected on first use and again after a connect that failed, so the
 * proxy can start, attach its tabs and settle them while the endpoint does not answer: settling
 * needs the chain, keyd, the facilitator and the seller's HTTP tab endpoints, not MCP. A call made
 * while it cannot connect fails as that connect failed (a connection error, or the endpoint's
 * HTTP status), and the next call connects again.
 */
export class SellerLink implements SellerConnection {
  readonly #connect: () => Promise<SellerConnection>;
  #connection: Promise<SellerConnection> | null = null;
  /** Whether `#connection` has connected. */
  #ready = false;
  #closed = false;

  constructor(connect: () => Promise<SellerConnection>) {
    this.#connect = connect;
  }

  /** Connects now if not connected; throws what the connect threw. */
  async connect(): Promise<void> {
    await this.#get();
  }

  #get(): Promise<SellerConnection> {
    if (this.#closed) return Promise.reject(new Error("the seller's MCP connection is closed"));
    if (this.#connection === null) {
      this.#ready = false;
      this.#connection = this.#connect().then(
        (c) => {
          this.#ready = true;
          return c;
        },
        (e: unknown) => {
          this.#connection = null;
          throw e;
        },
      );
    }
    return this.#connection;
  }

  async listTools(params?: { cursor?: string }): Promise<{ tools: Tool[]; nextCursor?: string | undefined }> {
    return (await this.#get()).listTools(params);
  }

  async callTool(params: { name: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> }, resultSchema?: undefined, options?: { timeout?: number }): Promise<unknown> {
    return (await this.#get()).callTool(params, resultSchema, options);
  }

  /** Closes the connection; one still connecting is closed once it connects, without waiting for it. */
  async close(): Promise<void> {
    this.#closed = true;
    const connection = this.#connection;
    this.#connection = null;
    if (connection === null) return;
    const closing = connection
      .then(
        (c) => c.close(),
        () => undefined,
      )
      .catch(() => undefined);
    if (this.#ready) await closing;
  }
}

/**
 * The SDK's own errors for a request that got no answer. A seller could send these codes in a
 * JSON-RPC error too (tab-gate does not); then the resend gets the same error and the lane waits for
 * a resync, which recovers it.
 */
const NO_ANSWER_CODES: ReadonlySet<number> = new Set([ErrorCode.RequestTimeout, ErrorCode.ConnectionClosed]);

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * A fetch that sends `<origin>/mcp/tools/<name>` requests to the seller's MCP endpoint as tool
 * calls and everything else to `base`. Its answers are tab-gate's HTTP answers to the same call:
 *
 * - a JSON-RPC error of the seller (an unknown tool) is `400 mcp_error`, and an HTTP error status of
 *   the endpoint (a `429` before the payment was looked at) is that status: no receipt, so the
 *   client rewinds the lane;
 * - a connection failure is thrown, as fetch throws it: the client sends the same voucher once
 *   more, and the seller answers a voucher it already holds idempotently. So is a call with no
 *   answer: the SDK's request timeout and closed connection (`RequestTimeout`, `ConnectionClosed`)
 *   say nothing of whether the seller served and receipted it, and a rewind would leave the buyer
 *   paying for an answer it never gets, where a resend gets the stored answer back.
 */
export function toolCallFetch(origin: string, seller: SellerTools, base: typeof fetch): typeof fetch {
  const own = new URL(origin).origin;
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== own || !url.pathname.startsWith(TOOL_REQUEST_PREFIX)) return base(req);
    if (req.method !== 'POST' || url.search !== '') return json(404, { error: 'not_found', message: 'tool calls are POST /mcp/tools/<name>' });
    const name = url.pathname.slice(TOOL_REQUEST_PREFIX.length);
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(await req.text()) as Record<string, unknown>;
    } catch {
      return json(400, { error: 'invalid_arguments', message: 'the arguments are not JSON' });
    }
    const header = req.headers.get(HEADERS.PAYMENT_SIGNATURE_HEADER);
    const payment = header === null ? null : paymentFromHeader(header);
    let result: unknown;
    try {
      result = await seller.callTool(
        { name, arguments: args, ...(payment === null ? {} : { _meta: { [MCP_PAYMENT_META_KEY]: payment } }) },
        undefined,
        { timeout: TOOL_CALL_TIMEOUT_MS },
      );
    } catch (e) {
      if (e instanceof McpError && !NO_ANSWER_CODES.has(e.code)) return json(400, { error: 'mcp_error', code: e.code, message: e.message });
      if (e instanceof StreamableHTTPError && typeof e.code === 'number' && e.code >= 400 && e.code <= 599) {
        return json(e.code, { error: e.code === 429 ? 'rate_limited' : 'http_error', message: e.message });
      }
      throw e;
    }
    return answerFromToolResult(result as ToolResult);
  };
}

const priceMetaSchema = z.object({ priceMicroCcd: z.string().regex(/^(0|[1-9][0-9]{0,19})$/) }).loose();

/** The price a seller lists for a tool (`_meta["ccd-tab/v1"].priceMicroCcd`), or null for a free tool. */
export function listedPrice(tool: Pick<Tool, '_meta'>): bigint | null {
  const parsed = priceMetaSchema.safeParse(tool._meta?.[CCD_TAB_META_KEY]);
  return parsed.success ? BigInt(parsed.data.priceMicroCcd) : null;
}

/**
 * A tool as the proxy lists it to the host. A priced tool is marked `readOnlyHint: false` and
 * `idempotentHint: false` whatever the seller declares: each call spends from the tab (a retry is
 * a new voucher), so a host must not skip its approval as read-only or retry it as idempotent. The
 * seller's other hints stay. A free tool is listed as the seller lists it.
 */
export function withPaidHints(tool: Tool): Tool {
  if (listedPrice(tool) === null) return tool;
  return { ...tool, annotations: { ...tool.annotations, readOnlyHint: false, idempotentHint: false } };
}

export type ProxyLog = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

export interface BuyerProxyOptions {
  /** The seller's public origin. */
  readonly origin: string;
  readonly seller: SellerTools;
  /** The tab that pays this seller, opened or attached on first use (`tool` is the call that needs it). */
  readonly tab: (tool: string, args: Record<string, unknown>) => Promise<Tab>;
  /** The tab already held, if any, without opening one (for the status tool). */
  readonly heldTab?: () => Tab | null;
  /** Every tab held (the one paying first), for the status tool's `otherTabs`. */
  readonly heldTabs?: () => readonly Tab[];
  /** The most one call may cost, microCCD: each voucher's `max_price` is at most this. */
  readonly maxPricePerCall: bigint;
  readonly name?: string;
  readonly version?: string;
  readonly log?: ProxyLog;
  /** How long the seller's tool list is reused. Default 60 s. */
  readonly listTtlMs?: number;
  readonly now?: () => number;
  /**
   * Called when the seller's tools cannot be listed (its MCP endpoint does not answer). With it, the
   * server declares `tools.listChanged`, answers the host's listing with its own tool alone, and the
   * caller tells the host to list again (`server.sendToolListChanged()`) once the seller lists its
   * tools. Without it, the host's listing fails as the seller's did.
   */
  readonly onListFailed?: (error: unknown) => void;
}

/** The proxy's own free tool: the tab's amounts, read locally. */
export const TAB_STATUS_TOOL = 'opentab_tab_status';

function text(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) };
}

const U64 = /^(0|[1-9][0-9]{0,19})$/;

/** The batch-settlement amount a refusal's 402 asks, or null. */
function askedPrice(required: ReturnType<typeof paymentRequiredOf>): bigint | null {
  const batch = required?.accepts.find((a) => a['scheme'] === 'batch-settlement');
  const amount = batch?.['amount'];
  return typeof amount === 'string' && U64.test(amount) ? BigInt(amount) : null;
}

/** An HTTP answer the tab returned as the result the host sees. */
async function resultOf(res: Response, tabId: bigint): Promise<CallToolResult> {
  const bytes = new Uint8Array(await res.arrayBuffer());
  const paid = res.headers.get(HEADERS.PAYMENT_RESPONSE_HEADER);
  let charged: string | null = null;
  if (paid !== null) {
    try {
      charged = (JSON.parse(Buffer.from(paid, 'base64').toString('utf8')) as { charged?: string }).charged ?? null;
    } catch {
      charged = null;
    }
  }
  const body = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  const meta = { [CCD_TAB_META_KEY]: { tabId: tabId.toString(), status: res.status, ...(charged === null ? {} : { chargedMicroCcd: charged }) } };
  if (paid !== null) return { content: [{ type: 'text', text: body }], ...(res.status >= 400 ? { isError: true } : {}), _meta: meta };
  // A refusal: nothing was charged. Say so, with the seller's reason.
  return { content: [{ type: 'text', text: JSON.stringify({ paid: false, status: res.status, refusal: safeJson(body) }) }], isError: true, _meta: meta };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return s;
  }
}

/** The local MCP server. Connect it to a transport (stdio for a host). */
export function createBuyerProxy(opts: BuyerProxyOptions): Server {
  const log: ProxyLog = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now;
  const ttl = opts.listTtlMs ?? 60_000;
  let listed: { readonly at: number; readonly tools: Tool[] } | null = null;

  async function tools(fresh = false): Promise<Tool[]> {
    if (!fresh && listed !== null && now() - listed.at < ttl) return listed.tools;
    const all: Tool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 16; page++) {
      const res = await opts.seller.listTools(cursor === undefined ? undefined : { cursor });
      all.push(...res.tools);
      cursor = res.nextCursor;
      if (cursor === undefined) break;
    }
    listed = { at: now(), tools: all.filter((t) => t.name !== TAB_STATUS_TOOL).map(withPaidHints) };
    return listed.tools;
  }

  const statusTool: Tool = {
    name: TAB_STATUS_TOOL,
    title: 'OpenTab: tab status',
    description: `The buyer's tab with ${new URL(opts.origin).origin}: receipted, settled and outstanding amounts in microCCD, and its lanes; any other tab this proxy holds there, with its outstanding amount. Free and local: it sends nothing.`,
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  };

  const onListFailed = opts.onListFailed;
  const server = new Server({ name: opts.name ?? 'opentab-mcp', version: opts.version ?? '0.0.0' }, { capabilities: { tools: { listChanged: onListFailed !== undefined } } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return { tools: [...(await tools()), statusTool] };
    } catch (e) {
      if (onListFailed === undefined) throw e;
      log('warn', "the seller's tools could not be listed; the host is told to list them again once the seller answers", { error: e instanceof Error ? e.message : String(e) });
      onListFailed(e);
      return { tools: [statusTool] };
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name } = request.params;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    if (name === TAB_STATUS_TOOL) {
      const tab = opts.heldTab?.() ?? null;
      if (tab === null) return text({ tab: null, message: 'no tab is open with this seller yet; the first paid call opens or attaches it' });
      const s = tab.status();
      const others = (opts.heldTabs?.() ?? []).filter((t) => t !== tab);
      return text({
        tabId: s.tabId.toString(),
        // Active, or (a tab still being settled, which pays no calls) Defaulted.
        state: tab.view.status,
        limit: s.limit.toString(),
        settledTotal: s.settledTotal.toString(),
        receiptedTotal: s.receiptedTotal.toString(),
        outstanding: s.outstanding.toString(),
        calls: s.calls,
        lanes: s.lanes.map((l) => ({ lane: l.lane, seq: l.seq.toString(), cumulative: l.cumulative.toString(), blocked: l.blocked })),
        ...(others.length === 0 ? {} : { otherTabs: others.map((t) => ({ tabId: t.tabId.toString(), state: t.view.status, outstanding: t.status().outstanding.toString() })) }),
      });
    }
    let tool = (await tools()).find((t) => t.name === name);
    tool ??= (await tools(true)).find((t) => t.name === name);
    if (tool === undefined) return text({ error: 'unknown_tool', message: `the seller lists no tool ${name}` }, true);
    const price = listedPrice(tool);
    if (price === null) {
      // A free tool: forwarded as it is.
      return (await opts.seller.callTool({ name, arguments: args }, undefined, { timeout: TOOL_CALL_TIMEOUT_MS })) as CallToolResult;
    }
    if (price > opts.maxPricePerCall) {
      return text({ error: 'over_max_price', message: `${name} costs ${price} microCCD a call, over this proxy's maximum of ${opts.maxPricePerCall}; nothing was paid` }, true);
    }
    let tab: Tab;
    try {
      tab = await opts.tab(name, args);
    } catch (e) {
      log('warn', 'no tab to pay with', { tool: name, error: e instanceof Error ? e.message : String(e) });
      return text({ error: 'no_tab', message: e instanceof Error ? e.message : String(e) }, true);
    }
    const url = `${new URL(opts.origin).origin}${toolRequestPath(name)}`;
    const send = (maxPrice: bigint) =>
      tab.priced(maxPrice)(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: toolArgumentsBody(args) });
    let res = await send(price);
    if (res.status === 402) {
      // The seller asks more than it listed: pay its 402 price once, within the cap.
      const copy = res.clone();
      const body = safeJson(await copy.text()) as { error?: unknown } | null;
      const header = res.headers.get(HEADERS.PAYMENT_REQUIRED_HEADER);
      const asked = header === null ? null : askedPrice(paymentRequiredOf({ content: [{ type: 'text', text: Buffer.from(header, 'base64').toString('utf8') }] }));
      if (body?.error === 'max_price_too_low' && asked !== null && asked > price && asked <= opts.maxPricePerCall) {
        log('info', 'tool price above its listing; paying the asked price', { tool: name, listed: price.toString(), asked: asked.toString() });
        await res.body?.cancel().catch(() => undefined);
        res = await send(asked);
      }
    }
    const out = await resultOf(res, tab.tabId);
    log('info', 'tool call', { tool: name, status: res.status, tabId: tab.tabId.toString(), charged: (out._meta?.[CCD_TAB_META_KEY] as { chargedMicroCcd?: string } | undefined)?.chargedMicroCcd ?? null });
    return out;
  });
  return server;
}
