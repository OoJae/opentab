/**
 * ccd-tab/v1 over MCP (spec §4.1): how a paid tool call carries its voucher and its receipt, as the
 * x402 MCP transport puts them (`specs/transports-v2/mcp.md` upstream), and how a tool maps onto the
 * seller's paid HTTP route. No MCP SDK here: the seller's edge and gateway import this module alone.
 *
 * - The payment rides in the request's `_meta["x402/payment"]`: an x402 v2 PaymentPayload as a JSON
 *   object, either form tab-gate accepts in `PAYMENT-SIGNATURE` (the payload of a tab call is
 *   `{ tabId, lane, voucher, sig }`). Any other value (a string, an array) is refused unread.
 * - The voucher binds the tool call as the request `POST /mcp/tools/<name>` whose body is the RFC 8785
 *   (JCS) form of its arguments: `request_hash = H("POST /mcp/tools/" ‖ name ‖ "\n" ‖ JCS(arguments))`.
 *   No HTTP route of a seller serves that path, so a voucher for a tool call cannot pay an HTTP
 *   request, and the reverse.
 * - A paid answer is one content item holding the seller's response body (text when it is UTF-8,
 *   else an embedded blob), whose bytes the receipt's `response_hash` covers, and the receipt in
 *   `_meta["x402/payment-response"]` as an x402 SettleResponse (`extra` = the receipt object).
 * - A refused or unpaid call is `isError` with an x402 PaymentRequired in `structuredContent` and
 *   `content[0].text` (`error` = the refusal code, `accepts` = the tool's offer).
 * - Every answer of a paid tool carries `_meta["ccd-tab/v1"].status`, the status tab-gate's HTTP
 *   route gives the same answer; a refusal adds `refusal`, tab-gate's JSON refusal body (its message
 *   and details, such as the corrective lanes).
 */
import { jcs, requestHash } from '@opentab/codec';
import { z } from 'zod';

/** `_meta` key of the payment a tool call carries (x402 MCP transport). */
export const MCP_PAYMENT_META_KEY = 'x402/payment';
/** `_meta` key of the settlement a tool result carries (x402 MCP transport). */
export const MCP_PAYMENT_RESPONSE_META_KEY = 'x402/payment-response';
/** `_meta` key of ccd-tab/v1's own fields: the answer's HTTP status and a refusal's body. */
export const CCD_TAB_META_KEY = 'ccd-tab/v1';
/** Where a seller serves its MCP endpoint (Streamable HTTP), on its public origin. */
export const MCP_PATH = '/mcp';
/** The path a tool call's voucher binds: `POST /mcp/tools/<name>`. */
export const TOOL_REQUEST_PREFIX = '/mcp/tools/';
/** MCP tool names (SEP-986): 1 to 128 of `A-Z a-z 0-9 _ - .`, so the bound path needs no escaping. */
export const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,128}$/;

const PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
const PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';
const PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
/**
 * Largest answer body translated by default, in bytes: @opentab/seller's default response bound
 * (`DEFAULT_MAX_RESPONSE_BYTES`). A seller whose pipeline lets larger answers through passes its own
 * bound ({@link AnswerContext.maxAnswerBytes}), or a receipted answer would fail to translate.
 */
export const DEFAULT_MAX_ANSWER_BYTES = 8 << 20;
/** HTTP statuses whose response has no body (fetch refuses one). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

export type ToolArguments = Readonly<Record<string, unknown>>;

/** The path a tool call's voucher binds. */
export function toolRequestPath(name: string): string {
  if (!TOOL_NAME_RE.test(name)) throw new ToolArgumentError(`"${name}" is not a tool name`);
  return `${TOOL_REQUEST_PREFIX}${name}`;
}

/** The body a tool call's voucher binds: JCS of its arguments (`{}` when it has none). */
export function toolArgumentsBody(args: ToolArguments | undefined): Uint8Array {
  try {
    return jcs(args ?? {});
  } catch (e) {
    throw new ToolArgumentError(`the arguments are not JSON: ${(e as Error).message}`);
  }
}

/** `request_hash` of a tool call. */
export function toolRequestHash(name: string, args: ToolArguments | undefined): Uint8Array {
  return requestHash('POST', toolRequestPath(name), toolArgumentsBody(args));
}

/** The x402 resource of a tool (`resource.url` of its PaymentRequired). */
export function toolResourceUrl(name: string): string {
  return `mcp://tool/${name}`;
}

/** Arguments that cannot be mapped onto the tool's route; nothing is paid or forwarded. */
export class ToolArgumentError extends Error {
  override readonly name = 'ToolArgumentError';
}

// ---------------------------------------------------------------------------------------------
// Tool definitions: an MCP tool over one paid HTTP route of the seller.
// ---------------------------------------------------------------------------------------------

const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PATH_TEMPLATE_RE = /^\/(?:[A-Za-z0-9._~!$&'()*+,;=:@%-]|\{[A-Za-z_][A-Za-z0-9_]{0,63}\}|\/)*$/;

const jsonSchemaObject = z
  .object({
    type: z.literal('object'),
    properties: z.record(z.string().max(64), z.record(z.string(), z.unknown())).optional(),
    required: z.array(z.string().max(64)).max(64).optional(),
  })
  .loose();

/** A tool definition as `MCP_TOOLS` configures it (JSON). */
export const PaidToolSchema = z
  .object({
    name: z.string().regex(TOOL_NAME_RE),
    title: z.string().min(1).max(128).optional(),
    description: z.string().min(1).max(4096),
    inputSchema: jsonSchemaObject,
    annotations: z.record(z.string().max(64), z.unknown()).optional(),
    /** The seller's paid route this tool calls. */
    route: z
      .object({
        method: z.enum(['GET', 'POST']),
        /** The path, with `{name}` for an argument placed in the path (percent-encoded). */
        path: z.string().max(512).regex(PATH_TEMPLATE_RE),
        /** Arguments sent in the query string, in this order, when present. */
        query: z.array(z.string().regex(PARAM_NAME_RE)).max(32).optional(),
        /** Arguments sent as the JSON object body (POST only). */
        body: z.array(z.string().regex(PARAM_NAME_RE)).max(32).optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((t, ctx) => {
    const inPath = pathParams(t.route.path);
    const placed = [...inPath, ...(t.route.query ?? []), ...(t.route.body ?? [])];
    if (new Set(placed).size !== placed.length) ctx.addIssue({ code: 'custom', message: `${t.name}: an argument is placed twice` });
    if (t.route.method === 'GET' && (t.route.body ?? []).length > 0) ctx.addIssue({ code: 'custom', message: `${t.name}: a GET route has no body` });
    const props = Object.keys(t.inputSchema.properties ?? {});
    for (const p of placed) if (!props.includes(p)) ctx.addIssue({ code: 'custom', message: `${t.name}: "${p}" is not in inputSchema.properties` });
    for (const p of props) if (!placed.includes(p)) ctx.addIssue({ code: 'custom', message: `${t.name}: inputSchema property "${p}" is not placed in the route` });
    for (const p of inPath) if (!(t.inputSchema.required ?? []).includes(p)) ctx.addIssue({ code: 'custom', message: `${t.name}: path argument "${p}" must be required` });
  });
export type PaidTool = z.infer<typeof PaidToolSchema>;

/** Parses a tool list (the `MCP_TOOLS` JSON). Throws on a malformed list or a duplicate name. */
export function parsePaidTools(json: string): PaidTool[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('MCP_TOOLS is not JSON');
  }
  const parsed = z.array(PaidToolSchema).min(1).max(64).safeParse(raw);
  if (!parsed.success) throw new Error(`MCP_TOOLS: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const names = parsed.data.map((t) => t.name);
  if (new Set(names).size !== names.length) throw new Error('MCP_TOOLS: tool names must be unique');
  return parsed.data;
}

function pathParams(path: string): string[] {
  return [...path.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((m) => m[1] as string);
}

/** The upstream request of a tool call. */
export interface ToolHttpRequest {
  readonly method: 'GET' | 'POST';
  /** Path and query, as the seller's price table and routes see it. */
  readonly pathAndQuery: string;
  /** The JSON body of a POST; null for a GET. */
  readonly body: Uint8Array | null;
}

function scalar(name: string, value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  throw new ToolArgumentError(`"${name}" must be a string, a number or a boolean`);
}

/**
 * Maps a tool call onto its route. Throws {@link ToolArgumentError} for an argument the tool does
 * not declare, a missing required one, or a non-scalar value in the path or query. Types are the
 * route's to check: the seller refuses what it cannot parse (an answer of 400 or more costs nothing).
 */
export function toolHttpRequest(tool: PaidTool, args: ToolArguments | undefined): ToolHttpRequest {
  const given = args ?? {};
  const declared = Object.keys(tool.inputSchema.properties ?? {});
  for (const k of Object.keys(given)) if (!declared.includes(k)) throw new ToolArgumentError(`unknown argument "${k}"`);
  for (const k of tool.inputSchema.required ?? []) {
    if (given[k] === undefined || given[k] === null) throw new ToolArgumentError(`missing argument "${k}"`);
  }
  const path = tool.route.path.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const v = scalar(name, given[name]);
    if (v.length === 0) throw new ToolArgumentError(`"${name}" must not be empty`);
    // A dot segment would move the URL to another route once it is normalized (another price, or none).
    if (v === '.' || v === '..') throw new ToolArgumentError(`"${name}" must not be a dot segment`);
    return encodeURIComponent(v);
  });
  const query = new URLSearchParams();
  for (const name of tool.route.query ?? []) {
    const v = given[name];
    if (v !== undefined && v !== null) query.append(name, scalar(name, v));
  }
  const search = query.toString();
  const pathAndQuery = search.length === 0 ? path : `${path}?${search}`;
  if (tool.route.method === 'GET') return { method: 'GET', pathAndQuery, body: null };
  const body: Record<string, unknown> = {};
  for (const name of tool.route.body ?? []) if (given[name] !== undefined) body[name] = given[name];
  return { method: 'POST', pathAndQuery, body: toolArgumentsBody(body) };
}

// ---------------------------------------------------------------------------------------------
// Tool results.
// ---------------------------------------------------------------------------------------------

/** The subset of an MCP `CallToolResult` this binding reads and writes. */
export interface ToolResult {
  [key: string]: unknown;
  content: ToolContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'resource'; resource: { uri: string; mimeType?: string; blob: string } }
  | { [key: string]: unknown; type: string };

/** An x402 v2 PaymentRequired as this binding sends it. */
export interface ToolPaymentRequired {
  [key: string]: unknown;
  x402Version: 2;
  error: string;
  resource: { url: string; description?: string; mimeType?: string };
  accepts: Record<string, unknown>[];
  extensions?: Record<string, unknown>;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A response body as tool content: text when it is UTF-8 (decoded keeping a byte-order mark, so
 * encoding the text gives the receipted bytes back), otherwise an embedded base64 blob.
 */
export function bodyContent(bytes: Uint8Array, name: string, mimeType: string | null): ToolContent {
  try {
    return { type: 'text', text: UTF8.decode(bytes) };
  } catch {
    return { type: 'resource', resource: { uri: `${toolResourceUrl(name)}/response`, ...(mimeType === null ? {} : { mimeType }), blob: Buffer.from(bytes).toString('base64') } };
  }
}

/** The response bytes a paid result's one content item holds, or null when it holds none. */
export function contentBytes(content: readonly unknown[]): Uint8Array | null {
  if (content.length !== 1) return null;
  const item = content[0] as Record<string, unknown>;
  if (item['type'] === 'text' && typeof item['text'] === 'string') return new TextEncoder().encode(item['text']);
  const resource = item['resource'] as Record<string, unknown> | undefined;
  if (item['type'] === 'resource' && typeof resource?.['blob'] === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(resource['blob'])) {
    return new Uint8Array(Buffer.from(resource['blob'], 'base64'));
  }
  return null;
}

function base64Json(value: string): unknown {
  try {
    return JSON.parse(Buffer.from(value.trim(), 'base64').toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function jsonOf(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(UTF8.decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

async function readAll(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('the answer is too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** The receipt object of tab-gate's `PAYMENT-RESPONSE` (spec §4). */
const ReceiptObjectSchema = z
  .object({
    commitmentId: z.string().regex(/^[0-9a-f]{64}$/),
    charged: z.string().regex(U64_RE),
    receipt: z.string().regex(/^(?:[0-9a-f]{2}){1,1024}$/),
    sig: z.string().regex(/^[0-9a-f]{128}$/),
  })
  .strict();
export type ReceiptObject = z.infer<typeof ReceiptObjectSchema>;

export interface AnswerContext {
  readonly tool: Pick<PaidTool, 'name' | 'description'>;
  /** CAIP-2 network of the seller's offers (the SettleResponse's `network`). */
  readonly network: string;
  /** The tool's offer, for a refusal whose answer carries no PAYMENT-REQUIRED (an unpaid call's 402). */
  readonly offer: () => Promise<readonly Record<string, unknown>[]>;
  /** The largest body the pipeline answers with, bytes. Default {@link DEFAULT_MAX_ANSWER_BYTES}. */
  readonly maxAnswerBytes?: number;
}

/**
 * The seller's side: one HTTP answer of its payment pipeline (tab-gate's conventions, spec §4) as
 * the MCP tool result of the same call.
 */
export async function toolResultFromAnswer(res: Response, ctx: AnswerContext): Promise<ToolResult> {
  const bytes = await readAll(res, ctx.maxAnswerBytes ?? DEFAULT_MAX_ANSWER_BYTES);
  const paid = res.headers.get(PAYMENT_RESPONSE_HEADER);
  if (paid !== null) {
    const decoded = base64Json(paid);
    const receipt = ReceiptObjectSchema.safeParse(decoded);
    let settlement: Record<string, unknown>;
    if (receipt.success) {
      // A replay whose response was not kept: the receipt binds the original body, not this notice.
      const notRetained = res.status === 409 && (jsonOf(bytes) as { error?: unknown } | null)?.error === 'response_not_retained';
      settlement = { success: true, transaction: '', network: ctx.network, amount: '', extra: { ...receipt.data, ...(notRetained ? { retained: false } : {}) } };
    } else if (decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded)) {
      // An exact payment: the facilitator's SettleResponse, as the seller passed it on.
      settlement = decoded as Record<string, unknown>;
    } else {
      throw new Error('the payment pipeline answered an unreadable PAYMENT-RESPONSE');
    }
    return {
      content: [bodyContent(bytes, ctx.tool.name, res.headers.get('content-type'))],
      ...(res.status >= 400 ? { isError: true } : {}),
      _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: settlement, [CCD_TAB_META_KEY]: { status: res.status } },
    };
  }
  if (res.status < 400) throw new Error(`the payment pipeline answered ${res.status} without a payment`);
  const refusal = jsonOf(bytes);
  const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
  const offered = header === null ? null : (base64Json(header) as Partial<ToolPaymentRequired> | null);
  const code = typeof offered?.error === 'string' ? offered.error : typeof (refusal as { error?: unknown } | null)?.error === 'string' ? (refusal as { error: string }).error : `http_${res.status}`;
  const accepts = Array.isArray(offered?.accepts) ? offered.accepts : [...(await ctx.offer())];
  const required: ToolPaymentRequired = {
    x402Version: 2,
    error: code,
    resource: { url: toolResourceUrl(ctx.tool.name), description: ctx.tool.description, mimeType: 'application/json' },
    accepts,
    ...(offered?.extensions !== undefined && typeof offered.extensions === 'object' ? { extensions: offered.extensions } : {}),
  };
  return {
    isError: true,
    structuredContent: required,
    content: [{ type: 'text', text: JSON.stringify(required) }],
    _meta: { [CCD_TAB_META_KEY]: { status: res.status, ...(refusal === null ? {} : { refusal }) } },
  };
}

/** The PaymentRequired of a tool result (`structuredContent`, else `content[0].text`), or null. */
export function paymentRequiredOf(result: Pick<ToolResult, 'structuredContent' | 'content'>): ToolPaymentRequired | null {
  const isRequired = (v: unknown): v is ToolPaymentRequired =>
    typeof v === 'object' && v !== null && (v as { x402Version?: unknown }).x402Version === 2 && Array.isArray((v as { accepts?: unknown }).accepts);
  if (isRequired(result.structuredContent)) return result.structuredContent;
  const first = result.content[0] as { type?: unknown; text?: unknown } | undefined;
  if (first?.type !== 'text' || typeof first.text !== 'string') return null;
  try {
    const parsed = JSON.parse(first.text) as unknown;
    return isRequired(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A response with `body`, or none for a status that has no body (204, 205, 304). */
function httpAnswer(status: number, body: string | Uint8Array, headers: Record<string, string>): Response {
  return new Response(NULL_BODY_STATUSES.has(status) ? null : body, { status, headers });
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return httpAnswer(status, JSON.stringify(body), { 'content-type': 'application/json', ...headers });
}

// 200..599: the statuses a fetch Response can carry (a 1xx is never a final answer).
const ccdTabMetaSchema = z.object({ status: z.number().int().min(200).max(599), refusal: z.unknown().optional() }).loose();

/**
 * The buyer's side: an MCP tool result as the HTTP answer @opentab/client's `Tab` reads (the same
 * status, body and payment headers tab-gate would have sent), so its lane, receipt and refusal rules
 * apply unchanged. A result without ccd-tab/v1 fields (another server's tool) is a 200 or, with
 * `isError`, a 400 carrying its text.
 */
export function answerFromToolResult(result: ToolResult): Response {
  const meta = result._meta ?? {};
  const tabMeta = ccdTabMetaSchema.safeParse(meta[CCD_TAB_META_KEY]);
  const settlement = meta[MCP_PAYMENT_RESPONSE_META_KEY] as Record<string, unknown> | undefined;
  if (settlement !== undefined && typeof settlement === 'object' && settlement !== null) {
    const bytes = contentBytes(result.content) ?? new Uint8Array();
    const receipt = ReceiptObjectSchema.safeParse(pick(settlement['extra'], ['commitmentId', 'charged', 'receipt', 'sig']));
    const header = receipt.success ? receipt.data : settlement;
    const notRetained = (settlement['extra'] as { retained?: unknown } | undefined)?.retained === false;
    const status = notRetained ? 409 : tabMeta.success ? tabMeta.data.status : result.isError === true ? 500 : 200;
    const item = result.content[0] as { resource?: { mimeType?: unknown } } | undefined;
    const contentType = typeof item?.resource?.mimeType === 'string' ? item.resource.mimeType : 'application/json';
    return httpAnswer(status, bytes, { 'content-type': contentType, [PAYMENT_RESPONSE_HEADER]: Buffer.from(JSON.stringify(header), 'utf8').toString('base64') });
  }
  const required = paymentRequiredOf(result);
  if (required !== null) {
    const status = tabMeta.success ? tabMeta.data.status : 402;
    const refusal = tabMeta.success && tabMeta.data.refusal !== undefined ? tabMeta.data.refusal : { error: required.error };
    return json(status, refusal, { [PAYMENT_REQUIRED_HEADER]: Buffer.from(JSON.stringify(required), 'utf8').toString('base64') });
  }
  const text = result.content.map((c) => (c.type === 'text' && typeof c['text'] === 'string' ? c['text'] : '')).join('');
  if (tabMeta.success) return httpAnswer(tabMeta.data.status, text, { 'content-type': 'application/json' });
  return httpAnswer(result.isError === true ? 400 : 200, text, { 'content-type': 'text/plain; charset=utf-8' });
}

function pick(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  return Object.fromEntries(keys.filter((k) => k in v).map((k) => [k, v[k]]));
}

/** A tool call's `_meta["x402/payment"]` as read. */
export type ToolPayment =
  /** Absent or null: an unpaid call (answered with the offer). */
  | { readonly kind: 'none' }
  | { readonly kind: 'payload'; readonly payload: Readonly<Record<string, unknown>> }
  /** Not a JSON object: no PaymentPayload form. */
  | { readonly kind: 'malformed' };

/**
 * Reads `_meta["x402/payment"]`. Only a JSON object is a payment: the x402 MCP transport carries the
 * PaymentPayload as one, and a seller's edge names the buyer from that object alone (Meter's ask
 * limit). A string or any other value is refused, never decoded, so no payment can be paid in a
 * form the edge does not read.
 */
export function toolPaymentOf(value: unknown): ToolPayment {
  if (value === undefined || value === null) return { kind: 'none' };
  if (typeof value === 'object' && !Array.isArray(value)) return { kind: 'payload', payload: value as Record<string, unknown> };
  return { kind: 'malformed' };
}

/** The `PAYMENT-SIGNATURE` header a tool call's payment travels in through the seller's pipeline. */
export function paymentHeaderOf(payment: Readonly<Record<string, unknown>> | null): string | null {
  return payment === null ? null : Buffer.from(JSON.stringify(payment), 'utf8').toString('base64');
}

/** The `_meta["x402/payment"]` of a buyer's `PAYMENT-SIGNATURE` header, or null when it is not base64 JSON. */
export function paymentFromHeader(header: string): Record<string, unknown> | null {
  const decoded = base64Json(header);
  return typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded) ? (decoded as Record<string, unknown>) : null;
}

export const HEADERS = { PAYMENT_SIGNATURE_HEADER, PAYMENT_RESPONSE_HEADER, PAYMENT_REQUIRED_HEADER } as const;
