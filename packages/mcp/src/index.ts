/**
 * @opentab/mcp: MCP tools on ccd-tab/v1 tabs (spec §4.1). The seller's side serves paid tools over
 * Streamable HTTP and runs every call through its own payment pipeline (`server.ts`, used by
 * tab-gate); the buyer's side is a local stdio proxy that pays each call from the buyer's tab
 * through @opentab/client, its voucher in `_meta["x402/payment"]` (`buyer.ts`, `tabs.ts`, `live.ts`,
 * `bin.ts`).
 */
export * from './wire.js';
export * from './server.js';
export * from './buyer.js';
export * from './tabs.js';
