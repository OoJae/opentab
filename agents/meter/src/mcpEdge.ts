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
 * What is counted differs in one way: tab-gate's MCP answer keeps the paid API's model-call mark
 * inside, so the edge counts every **paid** `meter_ask` answer (a result carrying
 * `x402/payment-response`), cached answers included. A refused payment (a forged one included) is
 * never paid, so it never uses up another buyer's budget, as over HTTP.
 */
import { MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY, paymentHeaderOf, toolPaymentOf } from '@opentab/mcp/wire';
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
 * Whether tab-gate's answer is a paid tool result (it carries `x402/payment-response`). Only a paid
 * answer is counted: the buyer named in the body is unverified until tab-gate has paid the call, so
 * anything else (a refusal, the empty 202 of a notification) must not use up that buyer's budget.
 */
export function isPaidAnswer(body: Uint8Array): boolean {
  const parsed = json(body);
  if (!parsed.ok) return false;
  const result = isObject(parsed.value) ? parsed.value['result'] : undefined;
  const meta = isObject(result) ? result['_meta'] : undefined;
  return isObject(meta) && meta[MCP_PAYMENT_RESPONSE_META_KEY] !== undefined;
}
