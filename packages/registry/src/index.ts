/**
 * @opentab/registry: read-only access to the Concordium Agent Registry (CIS-8004) and External Key
 * Registry (CIS-8) on testnet, for OpenTab.
 *
 * - chain.ts       direct gRPC reads with strict parsers (the source of truth for decisions)
 * - moduleRefs.ts  pinned module-ref checks for both registries
 * - accountEvidence.ts  credential evidence from getAccountInfo
 * - hosted.ts      the hosted MCP and REST check-badge (CI and async cross-checks only)
 * - badge.ts       local badge recomputation over an SSRF-safe card fetch
 * - cardSignature.ts  agent card signatures (JWS) verified through CIS-8
 * - safeFetch.ts   the SSRF-safe fetch itself
 * - retry.ts       backoff and retry for node reads that fail in transit (429, deadlines)
 * - readGate.ts    concurrency, rate and shared 429 pause for background reads (badge checks)
 *
 * `@opentab/registry/browser` (browser.ts) is the part a browser can run: card signatures,
 * addresses and constants, without the fetch, the gRPC client or the MCP SDK.
 */
export * from './constants.js';
export * from './errors.js';
export { toHex, fromHex, bytesEqual, toU64 } from './bytes.js';
export * from './base58.js';
export * from './address.js';
export * from './cis8.js';
export * from './cis8004.js';
export * from './grpc.js';
export * from './moduleRefs.js';
export * from './accountEvidence.js';
export * from './chain.js';
export * from './lru.js';
export * from './retryAfter.js';
export * from './retry.js';
export * from './readGate.js';
export * from './hosted.js';
export * from './ip.js';
export * from './safeFetch.js';
export * from './badge.js';
export * from './cardSignature.js';
