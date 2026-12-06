/**
 * The per-buyer `ask` limit (`askLimit.ts`) for calls that come over MCP. An HTTP `ask` names its
 * buyer in `PAYMENT-SIGNATURE`; an MCP `meter_ask` names it in the JSON-RPC body
 * (`params._meta["x402/payment"]`), which the edge reads here before forwarding `POST /mcp`.
 *
 * The edge must see the call tab-gate runs, so it fails closed: it forwards a body only when it
 * reads it as exactly one JSON-RPC message (strict UTF-8 then `JSON.parse`, which reads valid UTF-8
 * as the SDK's lenient decoder does), and refuses with 400:
 *
 * - a body that is not UTF-8 JSON (the SDK would replace an invalid byte and still run the call);
 * - a batch (tab-gate refuses them too: one POST, one call, one buyer);
 * - a `meter_ask` whose payment names no buyer the edge can read (a string, an array, a payload
 *   `payerOf` does not parse). tab-gate pays only a PaymentPayload object
 *   (`@opentab/mcp/wire` `toolPaymentOf`), and sends it on as the very `PAYMENT-SIGNATURE` the edge
 *   reads here, so a payment either names its buyer to the edge or is never paid.
 *
 * What is counted differs from HTTP in one way: tab-gate's MCP answer keeps the paid API's
 * model-call mark inside, so the edge counts by what the answer shows ({@link isCountedAnswer}):
 *
 * - every **paid** `meter_ask` answer (a result carrying `x402/payment-response`), cached answers
 *   included: a voucher's answer is receipted whatever its status;
 * - every answer that is the paid ask API's own refusal after it read the question (an
 *   {@link ASK_ANSWER_ERRORS} code in `_meta["ccd-tab/v1"].refusal`, status not 402). tab-gate
 *   does not settle an exact payment for such an answer and frees its nonce, so the same signed
 *   payment can be sent again; counting it keeps each payer at the ask limit, as over HTTP. Only
 *   a payment tab-gate verified reaches the paid API.
 *
 * A refusal by the payment pipeline itself (a 402, a forged or malformed payment, bad arguments, a
 * nonce or payment in flight, the facilitator down) is never counted, so a payment naming another
 * buyer never uses up that buyer's budget.
 */
import { CCD_TAB_META_KEY, MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, paymentHeaderOf, toolPaymentOf } from '@opentab/mcp/wire';
import { payerOf } from './askLimit.js';
import { ASK_TOOL } from './mcp.js';

/** What the edge does with one `POST /mcp` body. */
export type McpAsk =
  /** Forward it; `buyer` is the buyer of a paid `meter_ask` call (checked first, counted when paid), else null. */
  | { readonly ok: true; readonly buyer: string | null }
  /** Refuse it with 400 and this JSON-RPC error, without forwarding. */
  | { readonly ok: false; readonly code: number; readonly message: string };

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

function json(bytes: Uint8Array): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(STRICT_UTF8.decode(bytes)) as unknown };
  } catch {
    return { ok: false };
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads one `POST /mcp` body for the ask limit. */
export function mcpAsk(body: Uint8Array): McpAsk {
  const parsed = json(body);
  if (!parsed.ok) return { ok: false, code: -32700, message: 'Parse error: the body is not UTF-8 JSON' };
  const msg = parsed.value;
  if (Array.isArray(msg)) return { ok: false, code: -32600, message: 'Invalid Request: batches are not accepted; POST one JSON-RPC message per request' };
  // Anything else that is not a tools/call of meter_ask is tab-gate's to answer (or refuse).
  if (!isObject(msg) || msg['method'] !== 'tools/call') return { ok: true, buyer: null };
  const params = msg['params'];
  if (!isObject(params) || params['name'] !== ASK_TOOL) return { ok: true, buyer: null };
  const meta = params['_meta'];
  const payment = toolPaymentOf(isObject(meta) ? meta[MCP_PAYMENT_META_KEY] : undefined);
  if (payment.kind === 'none') return { ok: true, buyer: null };
  // The header tab-gate's pipeline reads for this payment, byte for byte.
  const buyer = payment.kind === 'payload' ? payerOf(paymentHeaderOf(payment.payload) ?? undefined) : null;
  if (buyer === null) return { ok: false, code: -32602, message: `Invalid params: ${ASK_TOOL}'s _meta["x402/payment"] names no tab or payer; send an x402 PaymentPayload object` };
  return { ok: true, buyer };
}

/**
 * Error codes of Meter's paid ask API once it has read the question (`ask/ask.ts`, and the query's
 * `not_found` and `data_unavailable`): the model was asked, or its cached verdict was used. The
 * payment pipeline in front of it answers none of them.
 */
export const ASK_ANSWER_ERRORS: ReadonlySet<string> = new Set(['ask_refused', 'ask_unanswerable', 'unsupported_question', 'llm_unavailable', 'not_found', 'data_unavailable']);

function resultMeta(body: Uint8Array): Record<string, unknown> | null {
  const parsed = json(body);
  if (!parsed.ok) return null;
  const result = isObject(parsed.value) ? parsed.value['result'] : undefined;
  const meta = isObject(result) ? result['_meta'] : undefined;
  return isObject(meta) ? meta : null;
}

/**
 * Whether tab-gate's answer is a paid tool result (it carries `x402/payment-response`). The buyer
 * named in the body is unverified until tab-gate has paid the call.
 */
export function isPaidAnswer(body: Uint8Array): boolean {
  const meta = resultMeta(body);
  return meta !== null && meta[MCP_PAYMENT_RESPONSE_META_KEY] !== undefined;
}

/**
 * Whether a forwarded `meter_ask` answer counts against its buyer's ask limit: a paid answer, or
 * the paid ask API's own refusal after it read the question ({@link ASK_ANSWER_ERRORS}, status not
 * 402), which tab-gate passes on unsettled for an exact payment. Anything else (a pipeline
 * refusal, the empty 202 of a notification) must not use up the named buyer's budget.
 */
export function isCountedAnswer(body: Uint8Array): boolean {
  const meta = resultMeta(body);
  if (meta === null) return false;
  if (meta[MCP_PAYMENT_RESPONSE_META_KEY] !== undefined) return true;
  const tab = meta[CCD_TAB_META_KEY];
  if (!isObject(tab) || typeof tab['status'] !== 'number' || tab['status'] === 402) return false;
  const refusal = tab['refusal'];
  return isObject(refusal) && typeof refusal['error'] === 'string' && ASK_ANSWER_ERRORS.has(refusal['error']);
}
