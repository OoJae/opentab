/**
 * {@link ChainPort} over a web-sdk 12 gRPC client (read-only), plus {@link normalizeSummary}, which
 * reduces a block item summary to a {@link RawTx}. Unknown summaries and unknown trace elements throw
 * {@link ChainCompatError}: an SDK that cannot read a block must not let the indexer skip it.
 */
import {
  BlockHash,
  ContractAddress,
  Energy,
  isKnown,
  ModuleReference,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  type BlockItemSummary,
  type ConcordiumGRPCClient,
  type ContractTraceEvent,
  type Upward,
} from '@concordium/web-sdk';
import { toHex } from '@opentab/codec';
import {
  type BlockInfo,
  ChainCompatError,
  type ChainPort,
  type ChainRates,
  type ContractRef,
  InvokeRejectedError,
  type RawTx,
  type Trace,
} from './types.js';

/** The subset of the web-sdk client this adapter uses. */
export type IndexerGrpcClient = Pick<
  ConcordiumGRPCClient,
  | 'getConsensusStatus'
  | 'getBlocksAtHeight'
  | 'getAncestors'
  | 'getBlockInfo'
  | 'getBlockTransactionEvents'
  | 'getBlockChainParameters'
  | 'invokeContract'
  | 'getBlockItemStatus'
  | 'getInstanceInfo'
>;

export interface GrpcChainOptions {
  /** Energy ceiling for view calls. Default 3 000 000 NRG (CIS-8 `view` returns every registration). */
  readonly viewEnergy?: bigint;
  /** Cancels block streams in progress (shutdown). */
  readonly signal?: AbortSignal;
}

export class GrpcChain implements ChainPort {
  readonly #client: IndexerGrpcClient;
  readonly #viewEnergy: bigint;
  readonly #signal: AbortSignal | undefined;

  constructor(client: IndexerGrpcClient, opts: GrpcChainOptions = {}) {
    this.#client = client;
    this.#viewEnergy = opts.viewEnergy ?? 3_000_000n;
    this.#signal = opts.signal;
  }

  async lastFinalizedHeight(): Promise<bigint> {
    return (await this.#client.getConsensusStatus()).lastFinalizedBlockHeight;
  }

  async blockAt(height: bigint): Promise<string> {
    const blocks = await this.#client.getBlocksAtHeight(height);
    if (blocks.length !== 1 || blocks[0] === undefined) {
      throw new Error(`expected one finalized block at height ${height}, got ${blocks.length}`);
    }
    return BlockHash.toHexString(blocks[0]);
  }

  async blockHashes(from: bigint, to: bigint): Promise<string[]> {
    if (to < from) return [];
    // The top block by height, then it and its ancestors in one stream: a block's ancestors are its
    // parent chain, so below a finalized block they are the finalized blocks at each lower height.
    const top = await this.blockAt(to);
    const n = to - from + 1n;
    // Caught up, a window is often one block: its hash is all there is to read.
    if (n === 1n) return [top];
    const out = await this.#stream((signal) => this.#client.getAncestors(n, BlockHash.fromHexString(top), signal), (h) => BlockHash.toHexString(h));
    if (BigInt(out.length) !== n || out[0] !== top) throw new Error(`expected ${n} ancestors from block ${top} at height ${to}, got ${out.length}`);
    return out.reverse();
  }

  /**
   * Collects a server stream. Each stream gets a signal of its own, linked to the stop signal only
   * while it runs: the SDK's transport (@protobuf-ts/grpc-transport 2.11) adds an 'abort' listener
   * that cancels the call to the signal it is given and never removes it, so on the process-long
   * stop signal every finished call stayed reachable, one per block read (README, "Memory while
   * catching up").
   */
  async #stream<I, O>(open: (signal: AbortSignal) => AsyncIterable<I>, map: (item: I) => O | null): Promise<O[]> {
    const call = new AbortController();
    const stop = this.#signal;
    const onStop = (): void => call.abort(stop?.reason);
    if (stop?.aborted === true) call.abort(stop.reason);
    else stop?.addEventListener('abort', onStop, { once: true });
    try {
      const out: O[] = [];
      for await (const item of open(call.signal)) {
        const v = map(item);
        if (v !== null) out.push(v);
      }
      return out;
    } finally {
      stop?.removeEventListener('abort', onStop);
    }
  }

  async blockInfo(hash: string): Promise<BlockInfo> {
    const info = await this.#client.getBlockInfo(BlockHash.fromHexString(hash));
    if (!info.finalized) throw new Error(`block ${hash} is not finalized`);
    return { hash, height: info.blockHeight, at: info.blockSlotTime.getTime() };
  }

  async blockItems(hash: string): Promise<RawTx[]> {
    return this.#stream((signal) => this.#client.getBlockTransactionEvents(BlockHash.fromHexString(hash), signal), normalizeSummary);
  }

  async rates(blockHash: string): Promise<ChainRates> {
    const params = await this.#client.getBlockChainParameters(BlockHash.fromHexString(blockHash));
    return { microCcdPerEuro: { numerator: params.microGTUPerEuro.numerator, denominator: params.microGTUPerEuro.denominator } };
  }

  async invoke(contract: ContractRef, method: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array> {
    const res = await this.#client.invokeContract(
      {
        contract: ContractAddress.create(contract.index, contract.subindex),
        method: ReceiveName.fromString(method),
        parameter: Parameter.fromHexString(toHex(parameter)),
        energy: Energy.create(this.#viewEnergy),
      },
      BlockHash.fromHexString(blockHash),
    );
    if (res.tag === 'failure') {
      const reason = res.reason;
      if (isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive) {
        throw new InvokeRejectedError(method, reason.rejectReason, 'RejectedReceive');
      }
      throw new InvokeRejectedError(method, null, isKnown(reason) ? reason.tag : 'unknown reason');
    }
    if (res.returnValue === undefined) throw new InvokeRejectedError(method, null, 'no return value');
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }

  async finalizedTxBlock(txHash: string): Promise<string | null> {
    let status;
    try {
      status = await this.#client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
    if (status.status !== TransactionStatusEnum.Finalized) return null;
    return BlockHash.toHexString(status.outcome.blockHash);
  }

  async instanceExists(contract: ContractRef, blockHash: string): Promise<boolean> {
    try {
      await this.#client.getInstanceInfo(ContractAddress.create(contract.index, contract.subindex), BlockHash.fromHexString(blockHash));
      return true;
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
  }

  async instanceModule(contract: ContractRef, blockHash: string): Promise<string | null> {
    let info;
    try {
      info = await this.#client.getInstanceInfo(ContractAddress.create(contract.index, contract.subindex), BlockHash.fromHexString(blockHash));
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
    return ModuleReference.toHexString(info.sourceModule).toLowerCase();
  }
}

function isNotFound(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 'NOT_FOUND' || code === 5 || (e instanceof Error && /not ?found/i.test(e.message));
}

const ref = (c: { index: bigint; subindex: bigint }): ContractRef => ({ index: c.index, subindex: c.subindex });

function trace(event: Upward<ContractTraceEvent>): Trace {
  if (!isKnown(event)) throw new ChainCompatError('a contract trace element of an unknown kind');
  switch (event.tag) {
    case TransactionEventTag.Updated:
      return {
        tag: 'updated',
        contract: ref(event.address),
        receiveName: ReceiveName.toString(event.receiveName),
        amount: event.amount.microCcdAmount,
        parameter: Parameter.toHexString(event.message),
        instigator: event.instigator.type === 'AddressAccount' ? event.instigator.address.address : `<${event.instigator.address.index},${event.instigator.address.subindex}>`,
        events: event.events.map((e) => toHex(e.buffer)),
      };
    case TransactionEventTag.Interrupted:
      return { tag: 'interrupted', contract: ref(event.address), events: event.events.map((e) => toHex(e.buffer)) };
    case TransactionEventTag.Resumed:
      return { tag: 'resumed', contract: ref(event.address), success: event.success };
    case TransactionEventTag.Transferred:
      return { tag: 'transferred', from: ref(event.from), to: event.to.address, amount: event.amount.microCcdAmount };
    case TransactionEventTag.Upgraded:
      return {
        tag: 'upgraded',
        contract: ref(event.address),
        from: String(event.from).toLowerCase(),
        to: String(event.to).toLowerCase(),
      };
  }
}

/**
 * Reduces a block item summary to a {@link RawTx}; `null` for block items that are not account
 * transactions (account creation, chain updates, token creation), which cannot touch a contract.
 */
export function normalizeSummary(summary: Upward<BlockItemSummary>): RawTx | null {
  if (!isKnown(summary)) throw new ChainCompatError('a block item of an unknown kind');
  if (summary.type !== TransactionSummaryType.AccountTransaction) return null;
  const base = {
    hash: TransactionHash.toHexString(summary.hash),
    index: Number(summary.index),
    sender: summary.sender.address,
    sponsor: summary.sponsor === undefined ? null : summary.sponsor.sponsor.address,
    costMicroCcd: summary.cost,
    sponsorCostMicroCcd: summary.sponsor === undefined ? 0n : summary.sponsor.cost.microCcdAmount,
    traces: [] as Trace[],
    transfer: null,
    data: null,
    init: null,
    rejected: null,
  };
  switch (summary.transactionType) {
    case TransactionKindString.Update:
      return { ...base, kind: 'update', traces: summary.events.map(trace) };
    case TransactionKindString.Transfer:
    case TransactionKindString.TransferWithMemo:
      return {
        ...base,
        kind: 'transfer',
        transfer: { to: summary.transfer.to.address, amount: summary.transfer.amount.microCcdAmount, asset: 'CCD' },
      };
    case TransactionKindString.TokenUpdate: {
      let transfer: RawTx['transfer'] = null;
      for (const event of summary.events) {
        if (!isKnown(event)) throw new ChainCompatError('a token event of an unknown kind');
        if (event.tag === TransactionEventTag.TokenTransfer && isKnown(event.to) && event.to.type === 'account') {
          transfer = { to: event.to.address.address, amount: event.amount.value, asset: event.tokenId.value };
        }
      }
      return transfer === null ? { ...base, kind: 'other' } : { ...base, kind: 'tokenTransfer', transfer };
    }
    case TransactionKindString.RegisterData:
      return { ...base, kind: 'registerData', data: summary.dataRegistered.data };
    case TransactionKindString.InitContract:
      return {
        ...base,
        kind: 'initContract',
        init: {
          contract: ref(summary.contractInitialized.address),
          initName: summary.contractInitialized.initName.value,
          events: summary.contractInitialized.events.map((e) => e.toLowerCase()),
          moduleRef: String(summary.contractInitialized.ref).toLowerCase(),
        },
      };
    case TransactionKindString.Failed: {
      const reason = summary.rejectReason;
      if (!isKnown(reason)) return { ...base, kind: 'failed', rejected: { contract: null, receiveName: null, code: null, reason: 'Unknown' } };
      if (reason.tag === RejectReasonTag.RejectedReceive) {
        return {
          ...base,
          kind: 'failed',
          rejected: {
            contract: ref(reason.contractAddress),
            receiveName: ReceiveName.toString(reason.receiveName),
            code: reason.rejectReason,
            reason: reason.tag,
          },
        };
      }
      return { ...base, kind: 'failed', rejected: { contract: null, receiveName: null, code: null, reason: reason.tag } };
    }
    default:
      return { ...base, kind: 'other' };
  }
}
