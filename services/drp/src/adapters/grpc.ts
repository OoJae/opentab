/**
 * {@link DrpChain} and {@link AnchorReader} over a web-sdk 12 gRPC client, read-only:
 * `tab_bureau` views through `invokeContract` (encoded and decoded by the codec), CIS-8004
 * `agentOf` and `getAccountInfo` evidence through @opentab/registry's `RegistryReader`, and
 * transactions through `getBlockItemStatus` (finalized only) and `getBlockInfo`.
 */
import {
  BlockHash,
  ContractAddress as SdkContractAddress,
  type ConcordiumGRPCClient,
  type ContractTraceEvent,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  type Upward,
} from '@concordium/web-sdk';
import {
  BUREAU_CONTRACT_NAME,
  type BureauEvent,
  type ContractAddress,
  decodeBureauEvent,
  decodeLineOfResult,
  decodeSellerOfResult,
  decodeTabOfResult,
  encodeLineOfParams,
  encodeSellerOfParams,
  encodeTabOfParams,
  type LineView,
  type SellerView,
  type TabView,
  toHex,
} from '@opentab/codec';
import { type AccountEvidence, RegistryReader, type RegistryGrpcClient } from '@opentab/registry';
import type { AnchorReader, BureauTx, DrpChain, RegisteredData } from '../ports.js';

/** The part of the web-sdk gRPC client this adapter uses. */
export type DrpGrpcClient = RegistryGrpcClient & Pick<ConcordiumGRPCClient, 'getBlockItemStatus' | 'getBlockInfo'>;

export interface GrpcDrpChainOptions {
  readonly bureau: ContractAddress;
  /** Energy ceiling of each view. Default 500 000 NRG. */
  readonly energy?: bigint;
}

function isNotFound(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 'NOT_FOUND' || code === 5 || (e instanceof Error && /not ?found/i.test(e.message));
}

export class GrpcDrpChain implements DrpChain, AnchorReader {
  readonly #client: DrpGrpcClient;
  readonly #bureau: ContractAddress;
  readonly #energy: bigint;
  readonly #registry: RegistryReader;

  constructor(client: DrpGrpcClient, opts: GrpcDrpChainOptions) {
    this.#client = client;
    this.#bureau = opts.bureau;
    this.#energy = opts.energy ?? 500_000n;
    this.#registry = new RegistryReader(client);
  }

  async #view<T>(entrypoint: string, parameter: Uint8Array, decode: (b: Uint8Array) => T): Promise<T> {
    const method = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    const res = await this.#client.invokeContract({
      contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
      method: ReceiveName.fromString(method),
      parameter: Parameter.fromHexString(toHex(parameter)),
      energy: Energy.create(this.#energy),
    });
    if (res.tag === 'failure') {
      const reason = res.reason;
      const detail = isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? `rejected with code ${reason.rejectReason}` : 'failed';
      throw new Error(`${method} ${detail}`);
    }
    if (res.returnValue === undefined) throw new Error(`${method} returned no value`);
    return decode(Uint8Array.from(ReturnValue.toBuffer(res.returnValue)));
  }

  tabOf(tabId: bigint): Promise<TabView | null> {
    return this.#view('tabOf', encodeTabOfParams(tabId), decodeTabOfResult);
  }

  lineOf(lineId: bigint): Promise<LineView | null> {
    return this.#view('lineOf', encodeLineOfParams(lineId), decodeLineOfResult);
  }

  sellerOf(tokenId: bigint): Promise<SellerView | null> {
    return this.#view('sellerOf', encodeSellerOfParams(tokenId), decodeSellerOfResult);
  }

  async agentOf(tokenId: bigint): Promise<{ readonly owner: string; readonly status: 'Active' | 'Revoked' } | null> {
    const agent = await this.#registry.agentOf(tokenId);
    return agent === null ? null : { owner: agent.ownerAccount, status: agent.status };
  }

  accountEvidence(address: string): Promise<AccountEvidence> {
    return this.#registry.accountEvidence(address);
  }

  async #finalized(txHash: string) {
    try {
      const status = await this.#client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
      return status.status === TransactionStatusEnum.Finalized ? status.outcome : null;
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  }

  #bureauEvents(trace: Upward<ContractTraceEvent>): BureauEvent[] {
    if (!isKnown(trace)) throw new Error('a contract trace element of an unknown kind');
    if (trace.tag !== TransactionEventTag.Updated && trace.tag !== TransactionEventTag.Interrupted) return [];
    if (trace.address.index !== this.#bureau.index || trace.address.subindex !== this.#bureau.subindex) return [];
    return trace.events.map((e) => decodeBureauEvent(Uint8Array.from(e.buffer)));
  }

  async bureauTx(txHash: string): Promise<BureauTx | null> {
    const outcome = await this.#finalized(txHash);
    if (outcome === null) return null;
    const summary = outcome.summary;
    if (!isKnown(summary)) throw new Error('a block item of an unknown kind');
    if (summary.type !== TransactionSummaryType.AccountTransaction || summary.transactionType !== TransactionKindString.Update) return null;
    const blockHash = BlockHash.toHexString(outcome.blockHash);
    const info = await this.#client.getBlockInfo(outcome.blockHash);
    return {
      txHash,
      blockHash,
      blockHeight: info.blockHeight,
      at: info.blockSlotTime.getTime(),
      events: summary.events.flatMap((t) => this.#bureauEvents(t)),
    };
  }

  async registeredData(txHash: string): Promise<RegisteredData | null> {
    const outcome = await this.#finalized(txHash);
    if (outcome === null) return null;
    const summary = outcome.summary;
    if (!isKnown(summary)) throw new Error('a block item of an unknown kind');
    if (summary.type !== TransactionSummaryType.AccountTransaction || summary.transactionType !== TransactionKindString.RegisterData) return null;
    return { txHash, sender: summary.sender.address, data: summary.dataRegistered.data.toLowerCase() };
  }
}
