/**
 * @opentab/onboard: wallet-first agent onboarding for OpenTab on Concordium testnet.
 *
 * - card.ts       A2A v1.0 Agent Card builder (JCS bytes, SHA-256, content-addressed URL)
 * - badge.ts      the Concordium badge block (local, from MCP, cross-checks)
 * - cis8004.ts    CIS-8004 register / setAgentURI parameters from codec primitives
 * - plan.ts       the persisted, secret-free onboarding plan
 * - onboarder.ts  the resumable state machine (register, setAgentWallet, session key, badge, role)
 * - adapters/     gRPC chain, hosted MCP, key-file signers, keyd keys, card store and fetch
 */
export * from './errors.js';
export { jcsBytes, sha256Hex } from './jcs.js';
export * from './badge.js';
export * from './card.js';
export * from './cis8004.js';
export * from './explorer.js';
export * from './ports.js';
export * from './plan.js';
export { McpBuilders } from './mcp.js';
export { type ExternalInput, Onboarder, type OnboarderDeps, planBadgedCard, planCardInput, type RunResult, type RunState } from './onboarder.js';
export * from './report.js';
export { CONSENT_PATH, type ConsentInput, consentUrl, DEFAULT_LINE_TERMS, type LineTermsProposal } from './consent.js';
export { energyWithMargin, type SubmitOptions, type SubmitResult, submitUpdate, unsignedPayload } from './tx.js';
export { GrpcOnboardChain, type GrpcOnboardChainOptions, type OnboardGrpc, outcomeOf } from './adapters/grpc.js';
export { HostedRegistryMcp } from './adapters/hosted.js';
export { KeyFileOwnerSigner, KeyFileWalletProver, v0TransactionHash } from './adapters/keyfile.js';
export { KeydSessionKeys } from './adapters/keyd.js';
export { DirCardStore, SafeCardFetcher } from './adapters/cards.js';
export { priceScheduleHash } from './prices.js';
