/**
 * @opentab/handshake: the ccd-agent-auth/v1-lite mutual handshake of ccd-tab/v1 (spec §5).
 *
 * - initiator.ts  the buyer: preflight against the chain, signed hello, verified accept, signed agreement
 * - responder.ts  the seller: hello verification, chain checks, signed accept with a TabAgreementV1
 * - http.ts       framework-agnostic HTTP handling; hono.ts the Hono route factory
 * - a2a.ts        the A2A JSON-RPC binding: the buyer's transport, the seller's extension handler
 * - checks.ts     the contract-mirroring checks both sides share
 * - ownerBudget.ts  the responder's new tabs per line owner per UTC day (local policy)
 * - ports.ts      chain, card, badge, credential, transport and replay ports;
 *                 adapters/registry.ts implements them over gRPC and @opentab/registry
 */
export * from './a2a.js';
export * from './adapters/registry.js';
export * from './card.js';
export * from './checks.js';
export * from './errors.js';
export * from './hono.js';
export * from './http.js';
export * from './initiator.js';
export * from './ownerBudget.js';
export type * from './ports.js';
export * from './rateLimit.js';
export * from './replay.js';
export * from './responder.js';
export type * from './signer.js';
export * from './transport.js';
export * from './wire.js';
