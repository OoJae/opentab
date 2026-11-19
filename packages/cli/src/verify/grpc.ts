/**
 * {@link VerifyChain} over a web-sdk 12 gRPC client (read-only: block item status, block info,
 * instance info and view invocations).
 */
import {
  BlockHash,
  ContractAddress as SdkContractAddress,
  ContractEvent,
  type BlockItemSummary,
  type ConcordiumGRPCClient,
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
} from '@concordium/web-sdk';
import { BUREAU_CONTRACT_NAME, type ContractAddress, contractAddress, fromHex } from '@opentab/codec';
import { CliError } from '../errors.js';
import type { ContractCall, TransferOut, TxLookup, TxRecord, VerifyChain } from './chain.js';

export type VerifyGrpc = Pick<ConcordiumGRPCClient, 'getBlockItemStatus' | 'getBlockInfo' | 'getInstanceInfo' | 'invokeContract' | 'getConsensusStatus'>;

function buffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

const bytesOf = (e: ContractEvent.Type): Uint8Array => Uint8Array.from(ContractEvent.toBuffer(e));
const addr = (a: { index: bigint; subindex: bigint }): ContractAddress => contractAddress(a.index, a.subindex);

/** Reduces a finalized block item summary to a {@link TxRecord} (block fields filled by the caller). */
export function txRecordOf(summary: BlockItemSummary, block: Pick<TxRecord, 'hash' | 'blockHash' | 'blockHeight' | 'parentBlock' | 'blockTime'>): TxRecord {
  const base = {
    ...block,
    calls: [] as ContractCall[],
    interruptedEvents: [] as { contract: ContractAddress; events: Uint8Array[] }[],
    transfers: [] as TransferOut[],
    accountTransfer: null as { to: string; amount: bigint } | null,
    registeredData: null as Uint8Array | null,
    rejectReason: null as string | null,
    rejectCode: null as number | null,
  };
  if (summary.type !== TransactionSummaryType.AccountTransaction) {
    return { ...base, type: summary.type, sender: '', sponsor: null, costMicroCcd: 0n, ok: true };
  }
  const head = {
    ...base,
    type: summary.transactionType as string,
    sender: summary.sender.address,
    sponsor: summary.sponsor === undefined ? null : summary.sponsor.sponsor.address,
    costMicroCcd: summary.sponsor === undefined ? summary.cost : summary.sponsor.cost.microCcdAmount,
    ok: summary.transactionType !== TransactionKindString.Failed,
  };
  switch (summary.transactionType) {
    case TransactionKindString.Failed: {
      const reason = summary.rejectReason;
      return {
        ...head,
        rejectReason: isKnown(reason) ? reason.tag : 'Unknown',
        rejectCode: isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : null,
      };
    }
    case TransactionKindString.Update:
      for (const ev of summary.events) {
        if (!isKnown(ev)) continue;
        if (ev.tag === TransactionEventTag.Updated) {
          head.calls.push({
            contract: addr(ev.address),
            receiveName: ReceiveName.toString(ev.receiveName),
            amount: ev.amount.microCcdAmount,
            parameter: Uint8Array.from(Parameter.toBuffer(ev.message)),
            events: ev.events.map(bytesOf),
          });
        } else if (ev.tag === TransactionEventTag.Interrupted) {
          head.interruptedEvents.push({ contract: addr(ev.address), events: ev.events.map(bytesOf) });
        } else if (ev.tag === TransactionEventTag.Transferred) {
          head.transfers.push({ from: addr(ev.from), to: ev.to.address, amount: ev.amount.microCcdAmount });
        }
      }
      return head;
    case TransactionKindString.RegisterData:
      return { ...head, registeredData: fromHex(summary.dataRegistered.data) };
    case TransactionKindString.Transfer:
    case TransactionKindString.TransferWithMemo:
      return { ...head, accountTransfer: { to: summary.transfer.to.address, amount: summary.transfer.amount.microCcdAmount } };
    default:
      return head;
  }
}

export class GrpcVerifyChain implements VerifyChain {
  readonly #client: VerifyGrpc;
  readonly #bureau: ContractAddress;

  constructor(client: VerifyGrpc, bureau: ContractAddress) {
    this.#client = client;
    this.#bureau = bureau;
  }

  async genesis(): Promise<string> {
    return BlockHash.toHexString((await this.#client.getConsensusStatus()).genesisBlock);
  }

  async transaction(hash: string): Promise<TxLookup> {
    let status;
    try {
      status = await this.#client.getBlockItemStatus(TransactionHash.fromHexString(hash));
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'NOT_FOUND') return { status: 'absent' };
      throw err;
    }
    if (status.status !== TransactionStatusEnum.Finalized) return { status: status.status === TransactionStatusEnum.Committed ? 'committed' : 'received' };
    const { summary, blockHash } = status.outcome;
    if (!isKnown(summary)) throw new CliError('chain_unreadable', `transaction ${hash}: unknown summary type`);
    const info = await this.#client.getBlockInfo(blockHash);
    return {
      status: 'finalized',
      tx: txRecordOf(summary, {
        hash,
        blockHash: BlockHash.toHexString(blockHash),
        blockHeight: info.blockHeight,
        parentBlock: BlockHash.toHexString(info.blockParent),
        blockTime: BigInt(info.blockSlotTime.getTime()),
      }),
    };
  }

  async instanceBalance(contract: ContractAddress, blockHash: string): Promise<bigint> {
    const info = await this.#client.getInstanceInfo(SdkContractAddress.create(contract.index, contract.subindex), BlockHash.fromHexString(blockHash));
    return info.amount.microCcdAmount;
  }

  async bureauView(entrypoint: string, parameter: Uint8Array, blockHash?: string): Promise<Uint8Array> {
    const res = await this.#client.invokeContract(
      {
        contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
        method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${entrypoint}`),
        parameter: Parameter.fromBuffer(buffer(parameter)),
        energy: Energy.create(500_000n),
      },
      blockHash === undefined ? undefined : BlockHash.fromHexString(blockHash),
    );
    if (res.tag === 'failure' || res.returnValue === undefined) throw new CliError('chain_unreadable', `tab_bureau.${entrypoint} view failed`);
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }
}
