/**
 * The browser-safe part of @opentab/erc8004-export (no viem, no Node built-ins, no gRPC client): the
 * constants, the ABI codec, the JSON-RPC reads, consent, links, standing, the feedback file and the
 * event collection over ports. The verify kit (`opentab verify erc8004`) uses only this entry.
 */
export * from './abi.js';
export * from './ccd.js';
export * from './collect.js';
export * from './consent.js';
export * from './constants.js';
export * from './feedback.js';
export * from './jcs.js';
export * from './links.js';
export * from './registration.js';
export * from './rpc.js';
export * from './standing.js';
