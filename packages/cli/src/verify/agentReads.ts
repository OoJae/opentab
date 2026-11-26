/**
 * The registry reads of `verify agents` over the node's gRPC client: the genesis, CIS-8004 `agentOf`
 * and CIS-8 `ownerOfKey` (the card signer's binding) through @opentab/registry's RegistryReader
 * (hand-serialized parameters, strict parsers). Both registries' module refs are checked against the
 * pinned ones once per command, before the first read, and the agents' reads share that one check. Each read is retried like every other
 * read of the verify kit ({@link verifyRead}). live.ts imports this module only for `verify agents`.
 */
import { BlockHash } from '@concordium/web-sdk';
import { type ExternalKeyId, toHex } from '@opentab/codec';
import {
  type AgentView,
  externalKeyId,
  fromCis8Registration,
  type ReadRetryOptions,
  type RegistryGrpcClient,
  RegistryReader,
  type SignerRegistration,
} from '@opentab/registry';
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
    await this.#modules();
    return this.#read(`CIS-8004.agentOf ${tokenId}`, () => this.#reader.agentOf(tokenId));
  }

  async ownerOfKey(key: ExternalKeyId): Promise<SignerRegistration | null> {
    await this.#modules();
    const id = externalKeyId(key.namespace, key.keyType, key.publicKey);
    return fromCis8Registration(await this.#read(`CIS-8.ownerOfKey ${toHex(key.publicKey).slice(0, 8)}…`, () => this.#reader.ownerOfKey(id)));
  }

  #modules(): Promise<unknown> {
    this.#modulesChecked ??= this.#read('registry module refs', () => this.#reader.assertModules());
    return this.#modulesChecked;
  }
}
