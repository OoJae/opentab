/**
 * `@opentab/registry/browser`: the part of this package a browser can run. It imports
 * @opentab/codec and @noble/hashes only: no Node built-in, no undici (the SSRF-safe fetch), no gRPC
 * client and no MCP SDK, so the web app's pages check a card the way the CLI and the services do,
 * with the same code (test/browser.test.ts walks its imports).
 *
 * - cardSignature.ts  agent card signatures (JWS over the A2A payload), their CIS-8 binding check
 *                     and the reads a verdict needs, through an `ownerOfKey` port the caller gives;
 * - address.ts        account addresses (aliases included), contract addresses and agent badges;
 * - constants.ts      the testnet registries and the hosted Agent Registry's URLs;
 * - cis8004.ts        the AgentView type `agentOf` answers (types only).
 *
 * The badge recomputation (badge.ts) is not here: it fetches the card itself, with safeFetch.
 */
export * from './address.js';
export * from './cardSignature.js';
export * from './constants.js';
export type { AgentMetadataEntry, AgentStatus, AgentView, ExternalReference } from './cis8004.js';
