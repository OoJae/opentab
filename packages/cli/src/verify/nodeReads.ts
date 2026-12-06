/**
 * The node reads of the verify kit over a web-sdk 12 gRPC client (read-only: block item status,
 * block info, instance info (balance and module) and view invocations), and the reduction of a block item summary to a
 * {@link TxRecord}. Browser-safe: it imports @concordium/web-sdk and @opentab/codec only, so the web
 * app's /verify page reads a node with the same code over a gRPC-web client (`opentab/browser`).
 *
 * Every read goes through `read`, which may ask again after a transient error: the CLI's
 * {@link GrpcVerifyChain} (grpc.ts) passes @opentab/registry's `retryRead`. An answer is never
 * retried here: NOT_FOUND is an absent transaction and a failed view fails at once.
 */
import {
  BlockHash,
  ContractAddress as SdkContractAddress,
  ContractEvent,
  type BlockItemSummary,
  type ConcordiumGRPCClient,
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
} from '@concordium/web-sdk';
import {
  type AgentView,
  BUREAU_CONTRACT_NAME,
  type ContractAddress,
  contractAddress,
  decodeAgentOfResult,
  encodeAgentOfParams,
  fromHex,
  TESTNET_CIS8004,
} from '@opentab/codec';
import { CliError } from '../errors.js';
import type { ContractCall, TransferOut, TxLookup, TxRecord, VerifyChain } from './chain.js';

export type VerifyGrpc = Pick<ConcordiumGRPCClient, 'getBlockItemStatus' | 'getBlockInfo' | 'getInstanceInfo' | 'invokeContract' | 'getConsensusStatus'>;

/** Runs one node read named `label`; a wrapper may ask again after a transient error. */
export type ReadFn = <T>(label: string, read: () => Promise<T>) => Promise<T>;

function buffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

const bytesOf = (e: ContractEvent.Type): Uint8Array => Uint8Array.from(ContractEvent.toBuffer(e));
type ContractAddressLike = { index: bigint; subindex: bigint };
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
      const receive = isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? reason : null;
      return {
        ...head,
        rejectReason: isKnown(reason) ? reason.tag : 'Unknown',
        rejectCode: receive === null ? null : receive.rejectReason,
        rejectedCall:
          receive === null || (receive.contractAddress as ContractAddressLike | undefined) === undefined
            ? null
            : { contract: addr(receive.contractAddress), receiveName: ReceiveName.toString(receive.receiveName), parameter: Uint8Array.from(Parameter.toBuffer(receive.parameter)) },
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

/** {@link VerifyChain} over a gRPC client; each read goes through `read` (by default, once). */
export class NodeVerifyChain implements VerifyChain {
  readonly #client: VerifyGrpc;
  readonly #bureau: ContractAddress;
  readonly #readFn: ReadFn;

  constructor(client: VerifyGrpc, bureau: ContractAddress, read: ReadFn = (_label, f) => f()) {
    this.#client = client;
    this.#bureau = bureau;
    this.#readFn = read;
  }

  async genesis(): Promise<string> {
    return BlockHash.toHexString((await this.#readFn('getConsensusStatus', () => this.#client.getConsensusStatus())).genesisBlock);
  }

  async transaction(hash: string): Promise<TxLookup> {
    let status;
    try {
      status = await this.#readFn(`getBlockItemStatus ${hash.slice(0, 12)}…`, () => this.#client.getBlockItemStatus(TransactionHash.fromHexString(hash)));
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'NOT_FOUND') return { status: 'absent' };
      throw err;
    }
    if (status.status !== TransactionStatusEnum.Finalized) return { status: status.status === TransactionStatusEnum.Committed ? 'committed' : 'received' };
    const { summary, blockHash } = status.outcome;
    if (!isKnown(summary)) throw new CliError('chain_unreadable', `transaction ${hash}: unknown summary type`);
    const info = await this.#readFn(`getBlockInfo ${BlockHash.toHexString(blockHash).slice(0, 12)}…`, () => this.#client.getBlockInfo(blockHash));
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
    const info = await this.#readFn(`getInstanceInfo <${contract.index},${contract.subindex}>`, () =>
      this.#client.getInstanceInfo(SdkContractAddress.create(contract.index, contract.subindex), BlockHash.fromHexString(blockHash)),
    );
    return info.amount.microCcdAmount;
  }

  async instanceModule(contract: ContractAddress, blockHash: string): Promise<string> {
    const info = await this.#readFn(`getInstanceInfo <${contract.index},${contract.subindex}> module`, () =>
      this.#client.getInstanceInfo(SdkContractAddress.create(contract.index, contract.subindex), BlockHash.fromHexString(blockHash)),
    );
    return ModuleReference.toHexString(info.sourceModule).toLowerCase();
  }

  async bureauView(entrypoint: string, parameter: Uint8Array, blockHash?: string): Promise<Uint8Array> {
    const res = await this.#readFn(`${BUREAU_CONTRACT_NAME}.${entrypoint}`, () =>
      this.#client.invokeContract(
        {
          contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
          method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${entrypoint}`),
          parameter: Parameter.fromBuffer(buffer(parameter)),
          energy: Energy.create(500_000n),
        },
        blockHash === undefined ? undefined : BlockHash.fromHexString(blockHash),
      ),
    );
    if (res.tag === 'failure' || res.returnValue === undefined) throw new CliError('chain_unreadable', `tab_bureau.${entrypoint} view failed`);
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }

  /** CIS-8004 `agentOf` on the testnet registry at the end of `blockHash`, strictly parsed. */
  async registryAgent(tokenId: bigint, blockHash: string): Promise<AgentView | null> {
    const res = await this.#readFn(`CIS-8004.agentOf ${tokenId}`, () =>
      this.#client.invokeContract(
        {
          contract: SdkContractAddress.create(TESTNET_CIS8004.index, TESTNET_CIS8004.subindex),
          method: ReceiveName.fromString('CIS-8004.agentOf'),
          parameter: Parameter.fromBuffer(buffer(encodeAgentOfParams(tokenId))),
          energy: Energy.create(500_000n),
        },
        BlockHash.fromHexString(blockHash),
      ),
    );
    if (res.tag === 'failure' || res.returnValue === undefined) throw new CliError('chain_unreadable', 'CIS-8004.agentOf view failed');
    try {
      return decodeAgentOfResult(Uint8Array.from(ReturnValue.toBuffer(res.returnValue)), tokenId);
    } catch (e) {
      throw new CliError('chain_unreadable', `CIS-8004.agentOf answer does not decode: ${(e as Error).message}`);
    }
  }
}
