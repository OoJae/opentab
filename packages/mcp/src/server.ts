/**
 * The seller's MCP endpoint: Streamable HTTP, stateless, JSON answers (no SSE). `tools/list` is free
 * and names each tool's price; `tools/call` runs the call through the seller's own payment pipeline
 * and translates its HTTP answer (spec §4) into the tool result (`wire.ts`). This module holds no
 * payment logic: the pipeline (tab-gate's voucher and exact middlewares, its receipt store and
 * check_spend cache) decides, charges and receipts every call, as it does for HTTP.
 *
 * Stateless: each POST gets a fresh server and transport, so nothing about a client is kept between
 * requests and any replica could answer (tab-gate runs one, since its receipt store is single-process).
 *
 * One JSON-RPC message per POST: a batch is refused (MCP dropped batching in 2025-06-18). A paid
 * call then costs one request, and a seller's edge that reads the body (Meter's per-buyer ask limit)
 * sees exactly the one call the endpoint runs.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, type CallToolResult, ErrorCode, ListToolsRequestSchema, McpError, type Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  type AnswerContext,
  CCD_TAB_META_KEY,
  MCP_PAYMENT_META_KEY,
  type PaidTool,
  ToolArgumentError,
  toolHttpRequest,
  type ToolHttpRequest,
  toolPaymentOf,
  type ToolResult,
  toolResultFromAnswer,
} from './wire.js';

/** One tool call for the seller's payment pipeline. */
export interface PaidToolCall {
  readonly tool: PaidTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The upstream request the tool maps to (`toolHttpRequest`). */
  readonly upstream: ToolHttpRequest;
  /** `_meta["x402/payment"]`, a PaymentPayload object; null for an unpaid call. */
  readonly payment: Readonly<Record<string, unknown>> | null;
  /**
   * True for the unpaid run that only reads the tool's offer, for a refusal that carried none (it
   * answers the 402 before any upstream work): not a call of its own, so not counted as one.
   */
  readonly forOffer: boolean;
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
  /** The largest body `serve` answers with, bytes (the pipeline's response bound). Default 8 MiB. */
  readonly maxAnswerBytes?: number;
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

/**
 * Handles one tools/call: map the arguments, read the payment, run the pipeline, translate its
 * answer. `payment` is `_meta["x402/payment"]` as the client sent it.
 */
export async function callPaidTool(opts: PaidToolsOptions, tool: PaidTool, args: Readonly<Record<string, unknown>>, payment: unknown): Promise<ToolResult> {
  let upstream: ToolHttpRequest;
  try {
    upstream = toolHttpRequest(tool, args);
  } catch (e) {
    if (e instanceof ToolArgumentError) return argumentError(e);
    throw e;
  }
  const ctx: AnswerContext = {
    tool,
    network: opts.network,
    ...(opts.maxAnswerBytes === undefined ? {} : { maxAnswerBytes: opts.maxAnswerBytes }),
    offer: async () => {
      // An unpaid run of the same call answers the 402 with this tool's offer.
      const unpaid = await opts.serve({ tool, arguments: args, upstream, payment: null, forOffer: true });
      await unpaid.body?.cancel().catch(() => undefined);
      const header = unpaid.headers.get('PAYMENT-REQUIRED');
      const pr = header === null ? null : (JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts?: unknown });
      return Array.isArray(pr?.accepts) ? (pr.accepts as Record<string, unknown>[]) : [];
    },
  };
  const paid = toolPaymentOf(payment);
  if (paid.kind === 'malformed') {
    // Refused as the pipeline refuses a malformed PAYMENT-SIGNATURE, without decoding it.
    const refusal = { error: 'malformed_payment', message: '_meta["x402/payment"] must be an x402 PaymentPayload object' };
    return toolResultFromAnswer(new Response(JSON.stringify(refusal), { status: 400, headers: { 'content-type': 'application/json' } }), ctx);
  }
  const res = await opts.serve({ tool, arguments: args, upstream, payment: paid.kind === 'none' ? null : paid.payload, forOffer: false });
  return toolResultFromAnswer(res, ctx);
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
    return (await callPaidTool(opts, tool, request.params.arguments ?? {}, request.params._meta?.[MCP_PAYMENT_META_KEY])) as CallToolResult;
  });
  return server;
}

function jsonRpcError(status: number, code: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/**
 * The body as text, read as the SDK's transport reads it (a declared or actual size over `maxBytes`
 * is too large; UTF-8 decoded with replacement), or null when it is too large.
 */
async function bodyText(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get('content-length')) > maxBytes) return null;
  if (req.body === null) return '';
  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * The endpoint's handler (`POST /mcp`): a fresh stateless server and transport per request. GET (a
 * standalone SSE stream) and DELETE (a session end) answer 405, since nothing is kept between
 * requests; a JSON-RPC batch answers 400.
 */
export function paidToolsHandler(opts: PaidToolsOptions): (req: Request) => Promise<Response> {
  const maxBodyBytes = opts.maxBodyBytes ?? 64 * 1024;
  return async (req) => {
    if (req.method !== 'POST') return jsonRpcError(405, -32000, 'Method not allowed: this endpoint is stateless; POST JSON-RPC requests.', { allow: 'POST' });
    // Read here, not by the transport, to refuse a batch before any message in it runs.
    const text = await bodyText(req, maxBodyBytes);
    if (text === null) return jsonRpcError(413, -32000, `Payload Too Large: Request body must not exceed ${maxBodyBytes} bytes`);
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(text) as unknown;
    } catch {
      return jsonRpcError(400, -32700, 'Parse error: Invalid JSON');
    }
    if (Array.isArray(parsedBody)) return jsonRpcError(400, -32600, 'Invalid Request: batches are not accepted; POST one JSON-RPC message per request');
    const server = requestServer(opts);
    // No sessionIdGenerator: stateless mode.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: maxBodyBytes });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req, { parsedBody });
    } finally {
      // The JSON answer is complete once handleRequest returns; nothing stays open.
      await server.close().catch(() => undefined);
    }
  };
}
