/**
 * The registry reads of `verify agents` over the node's gRPC client: the genesis, and CIS-8004
 * `agentOf` through @opentab/registry's RegistryReader (hand-serialized parameters, strict parsers).
 * Both registries' module refs are checked against the pinned ones once per command, before the
 * first `agentOf`, and the agents' reads share that one check. Each read is retried like every other
 * read of the verify kit ({@link verifyRead}). live.ts imports this module only for `verify agents`.
 */
import { BlockHash } from '@concordium/web-sdk';
import { type AgentView, type ReadRetryOptions, type RegistryGrpcClient, RegistryReader } from '@opentab/registry';
import type { AgentRegistryReader } from './agents.js';
import { VERIFY_READ_RETRY, verifyRead } from './grpc.js';

export class NodeAgentRegistry implements AgentRegistryReader {
  readonly #client: Pick<RegistryGrpcClient, 'getConsensusStatus'>;
  readonly #reader: RegistryReader;
  readonly #retry: Omit<ReadRetryOptions, 'label'>;
  #retries = 0;
  #modulesChecked: Promise<unknown> | undefined;

  constructor(client: RegistryGrpcClient, opts: { readonly retry?: Omit<ReadRetryOptions, 'label'> } = {}) {
    this.#client = client;
    // The module check runs once, below, instead of inside each read.
    this.#reader = new RegistryReader(client, { moduleCheck: 'off' });
    this.#retry = { ...VERIFY_READ_RETRY, ...opts.retry };
  }

  /** Node reads asked again so far. */
  retries(): number {
    return this.#retries;
  }

  #read<T>(label: string, read: () => Promise<T>): Promise<T> {
    const onRetry = this.#retry.onRetry;
    return verifyRead(label, read, {
      ...this.#retry,
      onRetry: (info) => {
        this.#retries++;
        onRetry?.(info);
      },
    });
  }

  async genesis(): Promise<string> {
    return BlockHash.toHexString((await this.#read('getConsensusStatus', () => this.#client.getConsensusStatus())).genesisBlock);
  }

  async agentOf(tokenId: bigint): Promise<AgentView | null> {
    this.#modulesChecked ??= this.#read('registry module refs', () => this.#reader.assertModules());
    await this.#modulesChecked;
    return this.#read(`CIS-8004.agentOf ${tokenId}`, () => this.#reader.agentOf(tokenId));
  }
}
