/**
 * The reads of `verify erc8004` in the live environment: a Base Sepolia JSON-RPC, the testnet node
 * (the CIS-8004, CIS-8 and tab_bureau views and transactions), and the indexer as a locator.
 * live.ts imports this module on first use, so the other commands never load it.
 */
import { GrpcCcdReads } from '@opentab/erc8004-export/ccd-grpc';
import { EvmReader, httpEvmRpc, indexerLocator } from '@opentab/erc8004-export/core';
import { IndexerClient } from '@opentab/indexer-client';
import type { createTestnetGrpcClient } from '@opentab/registry';
import type { Erc8004VerifyDeps } from './verify/erc8004.js';

export function liveErc8004(node: ReturnType<typeof createTestnetGrpcClient>, rpcUrl: string, indexerUrl: string, fetchImpl: typeof fetch): Erc8004VerifyDeps {
  return {
    evm: new EvmReader(httpEvmRpc(rpcUrl, { fetch: (input, init) => fetchImpl(input, init) })),
    ccd: new GrpcCcdReads(node),
    locator: indexerLocator(new IndexerClient({ baseUrl: indexerUrl, fetch: (input, init) => fetchImpl(input, { ...init, redirect: 'error' }), timeoutMs: 20_000 })),
    locatorName: indexerUrl,
  };
}
