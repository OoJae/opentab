/**
 * @opentab/drp: DRP-1 complaint packs for a competent Authority when skipping a tab looks like
 * malpractice across accounts. Built only from public chain data, salted leaf by leaf with a keyed
 * hash, committed to one Merkle root, anchored with RegisterData (`"OTDRP1" ‖ root`), and delivered
 * only to the claimant seller.
 *
 * - case.ts      the claimant's case (zod) and its normalization
 * - build.ts     the pack builder over the {@link DrpChain} port
 * - merkle.ts    keyed leaves and the root; verify.ts recomputes them
 * - legal.ts     the legal-basis checklist
 * - request.ts   DrpRequestV1: the claimant's signed, single-use request
 * - nonces.ts    the durable (SQLite) single-use nonce store a server uses
 * - handler.ts   the claimant-only HTTP route (WHATWG fetch handler)
 * - claimant.ts  the claimant seller's request to that route, signed through keyd, and its checks
 * - anchor.ts    the RegisterData payload and the {@link AnchorSigner} port
 * - adapters/    web-sdk 12 gRPC chain reads and the RegisterData sender
 */
export * from './constants.js';
export * from './errors.js';
export { CaseSchema, type DrpCase, hash32Hex, type NormalizedCase, parseCase, u64String } from './case.js';
export * from './pack.js';
export { assertPackKey, commitBody, leafHash, merkleRoot, type PackField, packFields } from './merkle.js';
export { type ChecklistInput, legalChecklist, readyForAuthority } from './legal.js';
export { type BuildOptions, buildPack, type BuiltPack, standingKeyText } from './build.js';
export { parsePack, type VerifyOptions, type VerifyResult, verifyPack } from './verify.js';
export { anchorPack, anchorPayload, withAnchor } from './anchor.js';
export type * from './ports.js';
export {
  type AuthorizeInput,
  authorizeDrpRequest,
  decodeDrpRequestV1,
  DRP_AUTH_HEADER,
  DRP_NONCE_LENGTH,
  DRP_REQUEST_MAX_SKEW_MS,
  DRP_REQUEST_SIZE,
  DRP_REQUEST_TAG,
  type DrpRequestV1,
  encodeDrpAuthHeader,
  encodeDrpRequestV1,
  MemoryNonceStore,
  nonceExpiry,
  type NonceStore,
  parseDrpAuthHeader,
} from './request.js';
export { SqliteNonceStore, type SqliteNonceStoreOptions } from './nonces.js';
export { createDrpHandler, type DrpHandlerOptions, type DrpPackResponse } from './handler.js';
export { type ClaimantPack, DrpClaimantError, type DrpClaimantSigner, requestDrpPack, type RequestDrpPackOptions } from './claimant.js';
export { type DrpLogger, type DrpLogLevel, jsonLogger, silentDrpLogger } from './log.js';
export { type DrpGrpcClient, GrpcDrpChain, type GrpcDrpChainOptions } from './adapters/grpc.js';
export { type AnchorAccountSigner, type AnchorGrpcClient, GrpcAnchorSigner, type GrpcAnchorSignerOptions } from './adapters/anchor.js';
export { type CliDeps, runCli } from './cli.js';
