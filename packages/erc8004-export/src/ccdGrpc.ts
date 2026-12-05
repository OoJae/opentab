/**
 * {@link CcdReads} over a web-sdk 12 gRPC client. Read-only: consensus status, blocks, block item
 * status and contract view invocations. The registry reads go through @opentab/registry's
 * `RegistryReader`, which also checks both registries' module refs against the pinned ones; every
 * read is retried on transient node errors (HTTP 429, deadlines) with registry's `retryRead`.
 */
import {
  BlockHash,
  type ConcordiumGRPCClient,
  ContractAddress as SdkContractAddress,
  ContractEvent,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  ReturnValue,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import {
  type AgentView,
  BUREAU_CONTRACT_NAME,
  type BureauEvent,
  type ContractAddress,
  contractAddressEqual,
  decodeAgentOfResult,
  decodeBureauEvent,
  decodeLineOfResult,
  decodeOwnerOfKeyResult,
  decodeStandingOfResult,
  decodeTabOfResult,
  encodeAgentOfParams,
  encodeExternalKeyId,
  encodeLineOfParams,
  encodeStandingOfParams,
  encodeTabOfParams,
  type ExternalKeyId,
  type LineView,
  type Registration,
  type Standing,
  type StandingKey,
  type TabView,
} from '@opentab/codec';
import { type ReadRetryOptions, RegistryReader, retryRead, withCallSignal } from '@opentab/registry';
import { type BlockRef, type BureauTx, type CcdReads, decodeGetMetadataResult, encodeGetMetadataParams } from './ccd.js';
import { BUREAU } from './constants.js';

export type CcdGrpc = Pick<
  ConcordiumGRPCClient,
  'getConsensusStatus' | 'getBlockInfo' | 'getBlocksAtHeight' | 'getBlockItemStatus' | 'invokeContract' | 'getInstanceInfo' | 'getAccountInfo'
>;

export const CCD_READ_RETRY = { attempts: 8, baseDelayMs: 500, maxDelayMs: 8_000, budgetMs: 60_000 } as const satisfies ReadRetryOptions;

const buffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
};

export class GrpcCcdReads implements CcdReads {
  readonly #client: CcdGrpc;
  readonly #registry: RegistryReader;
  readonly #bureau: ContractAddress;
  readonly #retry: Omit<ReadRetryOptions, 'label'>;

  constructor(client: CcdGrpc, opts: { bureau?: ContractAddress; retry?: Omit<ReadRetryOptions, 'label'> } = {}) {
    this.#client = client;
    this.#registry = new RegistryReader(client);
    this.#bureau = opts.bureau ?? BUREAU;
    this.#retry = { ...CCD_READ_RETRY, ...opts.retry };
  }

  #read<T>(label: string, read: () => Promise<T>): Promise<T> {
    return retryRead((signal) => withCallSignal(signal, read), { ...this.#retry, label });
  }

  async genesis(): Promise<string> {
    return BlockHash.toHexString((await this.#read('getConsensusStatus', () => this.#client.getConsensusStatus())).genesisBlock);
  }

  async #block(hash: BlockHash.Type): Promise<BlockRef> {
    const info = await this.#read(`getBlockInfo ${BlockHash.toHexString(hash).slice(0, 12)}…`, () => this.#client.getBlockInfo(hash));
    if (!info.finalized) throw new Error(`block ${BlockHash.toHexString(hash)} is not finalized`);
    return { hash: BlockHash.toHexString(hash), height: info.blockHeight, timeMs: BigInt(info.blockSlotTime.getTime()) };
  }

  async finalizedBlock(): Promise<BlockRef> {
    const status = await this.#read('getConsensusStatus', () => this.#client.getConsensusStatus());
    return this.#block(status.lastFinalizedBlock);
  }

  async blockAtHeight(height: bigint): Promise<BlockRef> {
    const hashes = await this.#read(`getBlocksAtHeight ${height}`, () => this.#client.getBlocksAtHeight(height));
    if (hashes.length !== 1) throw new Error(`no single finalized block at height ${height}`);
    return this.#block(hashes[0]!);
  }

  async #registryRaw(which: 'cis8004' | 'cis8', entrypoint: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array> {
    const contract = which === 'cis8004' ? this.#registry.cis8004 : this.#registry.cis8;
    return this.#read(`${contract.contractName}.${entrypoint}`, () => this.#registry.invokeRaw(contract, entrypoint, parameter, { blockHash }));
  }

  async agentOf(tokenId: bigint, blockHash: string): Promise<AgentView | null> {
    return decodeAgentOfResult(await this.#registryRaw('cis8004', 'agentOf', encodeAgentOfParams(tokenId), blockHash), tokenId);
  }

  async getMetadata(tokenId: bigint, key: string, blockHash: string): Promise<Uint8Array | null> {
    return decodeGetMetadataResult(await this.#registryRaw('cis8004', 'getMetadata', encodeGetMetadataParams(tokenId, key), blockHash));
  }

  async ownerOfKey(key: ExternalKeyId, blockHash: string): Promise<Registration | null> {
    return decodeOwnerOfKeyResult(await this.#registryRaw('cis8', 'ownerOfKey', encodeExternalKeyId(key), blockHash));
  }

  async #bureauView(entrypoint: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array> {
    const res = await this.#read(`${BUREAU_CONTRACT_NAME}.${entrypoint}`, () =>
      this.#client.invokeContract(
        {
          contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
          method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${entrypoint}`),
          parameter: Parameter.fromBuffer(buffer(parameter)),
          energy: Energy.create(500_000n),
        },
        BlockHash.fromHexString(blockHash),
      ),
    );
    if (res.tag === 'failure' || res.returnValue === undefined) throw new Error(`${BUREAU_CONTRACT_NAME}.${entrypoint} view failed`);
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }

  async lineOf(lineId: bigint, blockHash: string): Promise<LineView | null> {
    return decodeLineOfResult(await this.#bureauView('lineOf', encodeLineOfParams(lineId), blockHash));
  }

  async tabOf(tabId: bigint, blockHash: string): Promise<TabView | null> {
    return decodeTabOfResult(await this.#bureauView('tabOf', encodeTabOfParams(tabId), blockHash));
  }

  async standingOf(key: StandingKey, blockHash: string): Promise<Standing> {
    return decodeStandingOfResult(await this.#bureauView('standingOf', encodeStandingOfParams(key), blockHash));
  }

  async bureauTx(hash: string): Promise<BureauTx | null> {
    let status;
    try {
      status = await this.#read(`getBlockItemStatus ${hash.slice(0, 12)}…`, () => this.#client.getBlockItemStatus(TransactionHash.fromHexString(hash)));
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'NOT_FOUND') return null;
      throw err;
    }
    if (status.status !== TransactionStatusEnum.Finalized) return null;
    const { summary, blockHash } = status.outcome;
    if (!isKnown(summary)) throw new Error(`transaction ${hash}: unknown summary type`);
    const block = await this.#block(blockHash);
    const events: BureauEvent[] = [];
    const entrypoints: string[] = [];
    let ok = true;
    if (summary.type === TransactionSummaryType.AccountTransaction) {
      if (summary.transactionType === TransactionKindString.Failed) ok = false;
      if (summary.transactionType === TransactionKindString.Update) {
        for (const ev of summary.events) {
          if (!isKnown(ev)) continue;
          if (ev.tag !== TransactionEventTag.Updated && ev.tag !== TransactionEventTag.Interrupted) continue;
          if (!contractAddressEqual({ index: ev.address.index, subindex: ev.address.subindex }, this.#bureau)) continue;
          if (ev.tag === TransactionEventTag.Updated) entrypoints.push(ReceiveName.toString(ev.receiveName));
          for (const e of ev.events) events.push(decodeBureauEvent(Uint8Array.from(ContractEvent.toBuffer(e))));
        }
      }
    }
    return { hash, blockHash: block.hash, blockHeight: block.height, blockTime: block.timeMs, ok, entrypoints, events };
  }
}
