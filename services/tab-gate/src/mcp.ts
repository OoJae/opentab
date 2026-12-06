/**
 * tab-gate's MCP endpoint (`POST /mcp`, spec §4.1): the seller's paid routes as MCP tools, paid by
 * a voucher (or an exact payment) in `_meta["x402/payment"]` and receipted in
 * `_meta["x402/payment-response"]`.
 *
 * Why here and not in front of an MCP server: the payment travels inside the JSON-RPC body, not in
 * a header a proxy could read, and the voucher must be checked against this gate's own receipt
 * store, which one process serves (lanes and limits are shared by a tab's HTTP and MCP calls). So
 * each tool call runs through the same middlewares as an HTTP call, in an internal pipeline:
 *
 * 1. `@opentab/mcp`'s handler maps the arguments onto the tool's route and builds the request the
 *    voucher binds, `POST /mcp/tools/<name>` with the JCS form of the arguments, the payment as its
 *    `PAYMENT-SIGNATURE`;
 * 2. the exact middleware (an exact payment) or the tab middleware (a voucher, or none: the 402)
 *    checks and claims it at the route's price, exactly as for HTTP;
 * 3. the tool's route is forwarded to the upstream (the paid API), and its answer is receipted
 *    (`ccd-tab-charge` included) and translated back into the tool result.
 *
 * No route of the public app reaches the pipeline: it is called only from the handler.
 */
import { paidToolsHandler, type PaidToolCall } from '@opentab/mcp/server';
import { type PaidTool, paymentHeaderOf, TOOL_REQUEST_PREFIX, toolArgumentsBody, toolRequestPath, toolResourceUrl } from '@opentab/mcp/wire';
import { CHARGE_HEADER, DEFAULT_MAX_RESPONSE_BYTES, PAYMENT_SIGNATURE_HEADER, type SellerEngine, tabPayment, type TabPaymentEnv } from '@opentab/seller';
import type { PaymentRequirements } from '@x402/core/types';
import { type Context, Hono } from 'hono';
import { DEFAULT_EXACT_MAX_RESPONSE_BYTES, type ExactOffer, exactPayload, exactPayment, type ExactPaymentLog } from './exact.js';
import type { Metrics } from './metrics.js';
import { type PriceRule, priceOf } from './prices.js';
import { forwardRequest, type ProxyOptions } from './proxy.js';
import { REFUSED_STATUSES } from './refusals.js';

/** The MCP endpoint's tools (`MCP_TOOLS`). */
export interface McpConfig {
  readonly tools: readonly PaidTool[];
}

/** One tool call inside the pipeline: the call and its route's price. */
type ToolEnv = TabPaymentEnv & { Bindings: { readonly call: PaidToolCall; readonly price: bigint } };

export interface McpDeps {
  readonly config: McpConfig;
  readonly prices: readonly PriceRule[];
  /** The gate's public origin. */
  readonly publicUrl: string;
  readonly network: string;
  readonly engine: SellerEngine;
  readonly payTo: string;
  readonly termsUrl: string;
  readonly exact?: ExactOffer;
  readonly exactAccept: () => PaymentRequirements | undefined;
  /** The exact payments' log the HTTP routes use too: one payment pays one call, whichever way it came. */
  readonly exactLog: ExactPaymentLog;
  readonly proxy: ProxyOptions;
  readonly metrics: Metrics;
  readonly maxRequestBytes?: number;
  /** Removes a header from the pipeline's answer (`app.ts`). */
  readonly dropHeader: (c: Context, name: string) => void;
  /** A tool call was charged: a receipt with `charged > 0`, or an exact payment delivered. */
  readonly onPaid?: (payment: 'tab' | 'exact') => void;
  /** A tool call was admitted (its voucher or payment checked out) and goes to the upstream. */
  readonly onAdmitted?: () => void;
  /** A tool call that carried a payment was refused (the per-client refusal bucket, `refusals.ts`). */
  readonly onRefused?: () => void;
  /** The headers AAuth sets on a tool call paid on tab `tabId` (null: an exact payment); `aauth.ts`. */
  readonly upstreamHeaders?: (tabId: bigint | null) => Promise<Record<string, string>>;
}

/** The route price of a tool as listed: its route path read as the price table reads paths. */
export function toolPrice(prices: readonly PriceRule[], tool: PaidTool): bigint | null {
  return priceOf(prices, tool.route.method, tool.route.path);
}

/**
 * Throws unless every tool's route is priced (a tool over a free or unknown route would never be
 * paid), and unless no HTTP route is priced under `/mcp/tools/`: that is the request a tool voucher
 * binds, so serving it over HTTP would let one voucher pay either way.
 */
export function checkMcpTools(tools: readonly PaidTool[], prices: readonly PriceRule[]): void {
  for (const t of tools) {
    if (priceOf(prices, 'POST', toolRequestPath(t.name)) !== null) throw new Error(`PRICES must not price ${TOOL_REQUEST_PREFIX}*: MCP tool vouchers bind that path`);
    if (toolPrice(prices, t) === null) throw new Error(`MCP tool ${t.name}: ${t.route.method} ${t.route.path} is not in PRICES`);
  }
}

function pathOnly(pathAndQuery: string): string {
  const q = pathAndQuery.indexOf('?');
  return q < 0 ? pathAndQuery : pathAndQuery.slice(0, q);
}

/** The handler of `POST /mcp`. */
export function mcpHandler(deps: McpDeps): (req: Request) => Promise<Response> {
  checkMcpTools(deps.config.tools, deps.prices);
  // The largest answer either middleware lets through: the translation must never refuse a body
  // the pipeline has already receipted or settled.
  const maxAnswerBytes = Math.max(DEFAULT_MAX_RESPONSE_BYTES, deps.exact?.maxResponseBytes ?? DEFAULT_EXACT_MAX_RESPONSE_BYTES);
  const pipeline = new Hono<ToolEnv>();
  /** Tool calls whose answer came from the upstream: an upstream's 4xx is not the gate refusing. */
  const forwarded = new WeakSet<Request>();
  pipeline.use('*', async (c, next) => {
    await next();
    deps.dropHeader(c, CHARGE_HEADER);
    // The unpaid run that only reads a refusal's offer is part of that refusal, already counted.
    if ((c.env as ToolEnv['Bindings']).call.forOffer) return;
    const paid = c.res.headers.has('PAYMENT-RESPONSE');
    deps.metrics.inc('tabgate_mcp_calls_total', { outcome: paid ? 'paid' : 'refused' });
    const carriedPayment = c.req.header(PAYMENT_SIGNATURE_HEADER) !== undefined;
    if (!paid && carriedPayment && REFUSED_STATUSES.has(c.res.status) && !forwarded.has(c.req.raw)) deps.onRefused?.();
  });
  const tab = tabPayment({
    engine: deps.engine,
    price: (c) => (c.env as ToolEnv['Bindings']).price,
    offer: {
      payTo: deps.payTo,
      termsUrl: deps.termsUrl,
      resourceUrl: (c) => toolResourceUrl((c.env as ToolEnv['Bindings']).call.tool.name),
      ...(deps.exact === undefined ? {} : { exact: () => deps.exactAccept() }),
    },
    unpaid: 'reject',
    maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    ...(deps.maxRequestBytes === undefined ? {} : { maxRequestBytes: deps.maxRequestBytes }),
    onReceipt: (receipt) => {
      if (receipt.charged > 0n) deps.onPaid?.('tab');
    },
  });
  const exactMw =
    deps.exact === undefined ? undefined : exactPayment(deps.exact, () => deps.exactAccept() ?? null, deps.exactLog, { onDelivered: () => deps.onPaid?.('exact') });
  pipeline.use('*', (c, next) =>
    exactMw !== undefined && exactPayload(c.req.header(PAYMENT_SIGNATURE_HEADER)) !== null ? exactMw(c, next) : tab(c as unknown as Context<TabPaymentEnv>, next),
  );
  pipeline.post(`${TOOL_REQUEST_PREFIX}:name`, async (c) => {
    forwarded.add(c.req.raw);
    deps.onAdmitted?.();
    const { upstream } = c.env.call;
    const headers = new Headers({ accept: 'application/json' });
    if (upstream.body !== null) headers.set('content-type', 'application/json');
    const paid = c.get('opentab');
    const extra = deps.upstreamHeaders === undefined ? {} : await deps.upstreamHeaders(paid?.tabId ?? null);
    return forwardRequest(
      { method: upstream.method, pathAndQuery: upstream.pathAndQuery, headers, ...(upstream.body === null ? {} : { body: upstream.body }) },
      deps.proxy,
      paid !== undefined,
      extra,
    );
  });

  return paidToolsHandler({
    name: 'tab-gate',
    version: '1.0.0',
    instructions: 'Paid tools on ccd-tab/v1 tabs (Concordium testnet). Pay each call with a voucher in _meta["x402/payment"]; an unpaid call answers the x402 PaymentRequired.',
    tools: deps.config.tools,
    network: deps.network,
    priceOf: (t) => toolPrice(deps.prices, t) ?? 0n,
    ...(deps.exact === undefined ? {} : { exactPriceMicroCcd: deps.exact.priceMicroCcd }),
    maxAnswerBytes,
    serve: async (call) => {
      const price = priceOf(deps.prices, call.upstream.method, pathOnly(call.upstream.pathAndQuery));
      if (price === null) {
        return new Response(JSON.stringify({ error: 'no_such_route', message: 'this tool call maps to a route that is not served' }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      const header = paymentHeaderOf(call.payment);
      const req = new Request(`${deps.publicUrl}${toolRequestPath(call.tool.name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(header === null ? {} : { [PAYMENT_SIGNATURE_HEADER]: header }) },
        body: toolArgumentsBody(call.arguments),
      });
      return pipeline.fetch(req, { call, price });
    },
  });
}
