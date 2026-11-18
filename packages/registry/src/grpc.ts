/**
 * gRPC client factory for the Concordium testnet node API (TLS), plus the narrow client interface
 * the readers in this package use, so tests can substitute recorded responses.
 */
import { BlockHash, type ConcordiumGRPCClient } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { TESTNET_GENESIS, TESTNET_GRPC_HOST, TESTNET_GRPC_PORT } from './constants.js';
import { WrongNetworkError } from './errors.js';

/** The subset of the web-sdk gRPC client used by this package. */
export type RegistryGrpcClient = Pick<
  ConcordiumGRPCClient,
  'invokeContract' | 'getInstanceInfo' | 'getAccountInfo' | 'getConsensusStatus'
>;

export interface TestnetClientOptions {
  /** Default `grpc.testnet.concordium.com`. */
  readonly host?: string;
  /** Default 20000. */
  readonly port?: number;
  /** Per-call deadline in milliseconds. Default 15 s. */
  readonly timeoutMs?: number;
}

/** A TLS gRPC client for the public testnet node. It never sends transactions on its own. */
export function createTestnetGrpcClient(opts: TestnetClientOptions = {}): ConcordiumGRPCNodeClient {
  return new ConcordiumGRPCNodeClient(
    opts.host ?? TESTNET_GRPC_HOST,
    opts.port ?? TESTNET_GRPC_PORT,
    credentials.createSsl(),
    { timeout: opts.timeoutMs ?? 15_000 },
  );
}

/** Fail unless the node's genesis block is the testnet genesis (spec §1.1). */
export async function assertTestnet(client: Pick<RegistryGrpcClient, 'getConsensusStatus'>): Promise<void> {
  const status = await client.getConsensusStatus();
  const genesis = BlockHash.toHexString(status.genesisBlock);
  if (genesis !== TESTNET_GENESIS) throw new WrongNetworkError(TESTNET_GENESIS, genesis);
}
