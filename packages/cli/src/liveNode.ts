/**
 * What a command needs to read the chain in the live environment: the testnet node's gRPC client
 * and the verify kit's reader over it. live.ts imports this module on first use. It names the one
 * registry export it needs, so the published bundle (whose build treats the registry's sources as
 * free of side effects, build/build.ts) leaves the rest of the registry out of the verify path,
 * the hosted-registry MCP client among it.
 */
export { closeGrpcClient, createTestnetGrpcClient } from '@opentab/registry';
export { GrpcBureauDryRunner } from './verify/dryRun.js';
export { GrpcVerifyChain } from './verify/grpc.js';
