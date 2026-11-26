/**
 * The seller's MCP endpoint: Streamable HTTP, stateless, JSON answers (no SSE). `tools/list` is free
 * and names each tool's price; `tools/call` runs the call through the seller's own payment pipeline
 * and translates its HTTP answer (spec §4) into the tool result (`wire.ts`). This module holds no
 * payment logic: the pipeline (tab-gate's voucher and exact middlewares, its receipt store and
 * check_spend cache) decides, charges and receipts every call, as it does for HTTP.
 *
 * Stateless: each POST gets a fresh server and transport, so nothing about a client is kept between
 * requests and any replica could answer (tab-gate runs one, since its receipt store is single-process).
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, type CallToolResult, ErrorCode, ListToolsRequestSchema, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { CCD_TAB_META_KEY, MCP_PAYMENT_META_KEY, type PaidTool, ToolArgumentError, toolHttpRequest, type ToolHttpRequest, type ToolResult, toolResultFromAnswer } from './wire.js';

/** One tool call for the seller's payment pipeline. */
export interface PaidToolCall {
  readonly tool: PaidTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The upstream request the tool maps to (`toolHttpRequest`). */
  readonly upstream: ToolHttpRequest;
  /** `_meta["x402/payment"]` as the client sent it; null for an unpaid call. */
  readonly payment: unknown;
}

export interface PaidToolsOptions {
  /** Server name and version in `initialize`. */
  readonly name: string;
  readonly version: string;
  readonly instructions?: string;
  readonly tools: readonly PaidTool[];
  /** CAIP-2 network of the seller's offers. */
  readonly network: string;
  /** The most one call to a tool costs on a tab, in microCCD (its route's price), for `tools/list`. */
  readonly priceOf: (tool: PaidTool) => bigint;
  /** The exact price of one call without a tab, when the seller offers exact. */
  readonly exactPriceMicroCcd?: bigint;
  /**
   * Runs one call through the seller's payment pipeline and returns its HTTP answer, with
   * `PAYMENT-RESPONSE` on a paid answer and `PAYMENT-REQUIRED` on a 402 (tab-gate's conventions).
   */
  readonly serve: (call: PaidToolCall) => Promise<Response>;
  /** Largest JSON-RPC body read, bytes. Default 64 KiB. */
  readonly maxBodyBytes?: number;
}

/** microCCD as CCD for a description, e.g. `0.005`. */
export function ccdText(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac.length === 0 ? whole.toString() : `${whole}.${frac}`;
}

/** A tool as `tools/list` lists it: its price in the description and in `_meta["ccd-tab/v1"]`. */
export function listedTool(tool: PaidTool, price: bigint, exact?: bigint): Tool {
  const exactText = exact === undefined ? '' : `, or ${ccdText(exact)} CCD as one x402 exact payment`;
  return {
    name: tool.name,
    ...(tool.title === undefined ? {} : { title: tool.title }),
    description: `${tool.description} Paid: ${ccdText(price)} CCD a call on a ccd-tab/v1 tab${exactText}; answers of 400 or more cost nothing.`,
    inputSchema: tool.inputSchema as Tool['inputSchema'],
    ...(tool.annotations === undefined ? {} : { annotations: tool.annotations as Tool['annotations'] }),
    _meta: {
      [CCD_TAB_META_KEY]: {
        asset: 'CCD',
        priceMicroCcd: price.toString(),
        ...(exact === undefined ? {} : { exactPriceMicroCcd: exact.toString() }),
      },
    },
  };
}

function argumentError(e: ToolArgumentError): ToolResult {
  const refusal = { error: 'invalid_arguments', message: e.message };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(refusal) }], _meta: { [CCD_TAB_META_KEY]: { status: 400, refusal } } };
}

/** Handles one tools/call: map the arguments, run the pipeline, translate its answer. */
export async function callPaidTool(opts: PaidToolsOptions, tool: PaidTool, args: Readonly<Record<string, unknown>>, payment: unknown): Promise<ToolResult> {
  let upstream: ToolHttpRequest;
  try {
    upstream = toolHttpRequest(tool, args);
  } catch (e) {
    if (e instanceof ToolArgumentError) return argumentError(e);
    throw e;
  }
  const res = await opts.serve({ tool, arguments: args, upstream, payment });
  return toolResultFromAnswer(res, {
    tool,
    network: opts.network,
    offer: async () => {
      // An unpaid run of the same call answers the 402 with this tool's offer.
      const unpaid = await opts.serve({ tool, arguments: args, upstream, payment: null });
      await unpaid.body?.cancel().catch(() => undefined);
      const header = unpaid.headers.get('PAYMENT-REQUIRED');
      const pr = header === null ? null : (JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts?: unknown });
      return Array.isArray(pr?.accepts) ? (pr.accepts as Record<string, unknown>[]) : [];
    },
  });
}

/** The MCP server of one request. */
function requestServer(opts: PaidToolsOptions): Server {
  const byName = new Map(opts.tools.map((t) => [t.name, t]));
  const server = new Server(
    { name: opts.name, version: opts.version },
    { capabilities: { tools: { listChanged: false } }, ...(opts.instructions === undefined ? {} : { instructions: opts.instructions }) },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: opts.tools.map((t) => listedTool(t, opts.priceOf(t), opts.exactPriceMicroCcd)),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (tool === undefined) throw new McpError(ErrorCode.InvalidParams, `Tool ${request.params.name} not found`);
    const payment = request.params._meta?.[MCP_PAYMENT_META_KEY] ?? null;
    return (await callPaidTool(opts, tool, request.params.arguments ?? {}, payment)) as CallToolResult;
  });
  return server;
}

/**
 * The endpoint's handler (`POST /mcp`): a fresh stateless server and transport per request. GET (a
 * standalone SSE stream) and DELETE (a session end) answer 405, since nothing is kept between requests.
 */
export function paidToolsHandler(opts: PaidToolsOptions): (req: Request) => Promise<Response> {
  return async (req) => {
    if (req.method !== 'POST') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this endpoint is stateless; POST JSON-RPC requests.' }, id: null }), {
        status: 405,
        headers: { 'content-type': 'application/json', allow: 'POST' },
      });
    }
    const server = requestServer(opts);
    // No sessionIdGenerator: stateless mode.
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: opts.maxBodyBytes ?? 64 * 1024,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      // The JSON answer is complete once handleRequest returns; nothing stays open.
      await server.close().catch(() => undefined);
    }
  };
}
