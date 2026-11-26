/**
 * The per-buyer `ask` limit (`askLimit.ts`) for calls that come over MCP. An HTTP `ask` names its
 * buyer in `PAYMENT-SIGNATURE`; an MCP `meter_ask` names it in the JSON-RPC body
 * (`params._meta["x402/payment"]`), which the edge reads here before forwarding `POST /mcp`.
 *
 * What is counted differs in one way: tab-gate's MCP answer keeps the paid API's model-call mark
 * inside, so the edge counts every **paid** `meter_ask` answer (a result carrying
 * `x402/payment-response`), cached answers included. A refused payment (a forged one included) is
 * never paid, so it never uses up another buyer's budget, as over HTTP.
 */
import { MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY } from '@opentab/mcp/wire';
import { payerOf } from './askLimit.js';
import { ASK_TOOL } from './mcp.js';

type JsonRpcId = string | number;

function messages(bytes: Uint8Array): unknown[] {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return [];
  }
  return Array.isArray(json) ? json : [json];
}

function idOf(m: Record<string, unknown>): JsonRpcId | null {
  const id = m['id'];
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/**
 * The buyer of each paid `meter_ask` call in a JSON-RPC request body, by request id. A call with no
 * readable payment names no buyer: tab-gate answers it with the 402 offer.
 */
export function mcpAskBuyers(body: Uint8Array): Map<JsonRpcId, string> {
  const out = new Map<JsonRpcId, string>();
  for (const m of messages(body)) {
    if (typeof m !== 'object' || m === null) continue;
    const msg = m as Record<string, unknown>;
    const params = msg['params'] as { name?: unknown; _meta?: Record<string, unknown> } | undefined;
    const id = idOf(msg);
    if (msg['method'] !== 'tools/call' || params?.name !== ASK_TOOL || id === null) continue;
    const payment = params._meta?.[MCP_PAYMENT_META_KEY];
    if (typeof payment !== 'object' || payment === null) continue;
    const buyer = payerOf(Buffer.from(JSON.stringify(payment), 'utf8').toString('base64'));
    if (buyer !== null) out.set(id, buyer);
  }
  return out;
}

/** The ids of JSON-RPC answers that are paid tool results (they carry `x402/payment-response`). */
export function paidResultIds(body: Uint8Array): Set<JsonRpcId> {
  const out = new Set<JsonRpcId>();
  for (const m of messages(body)) {
    if (typeof m !== 'object' || m === null) continue;
    const msg = m as Record<string, unknown>;
    const id = idOf(msg);
    const meta = (msg['result'] as { _meta?: Record<string, unknown> } | undefined)?._meta;
    if (id !== null && meta?.[MCP_PAYMENT_RESPONSE_META_KEY] !== undefined) out.add(id);
  }
  return out;
}
