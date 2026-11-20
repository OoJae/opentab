/**
 * {@link VerifyChain} over a web-sdk 12 gRPC client (read-only: block item status, block info,
 * instance info and view invocations).
 *
 * The public testnet node rate-limits (HTTP 429) and has slow spells (deadline exceeded, "Waiting
 * for LB pick"). Every read goes through @opentab/registry's `retryRead`: a transient failure is
 * asked again with exponential backoff and jitter, up to 12 attempts within 60 s per read, and never
 * past the command's deadline (`verify demo --timeout`). An answer is never retried: NOT_FOUND is an
 * absent transaction and a failed view fails at once. When the retries run out the read fails with
 * `node_unavailable`, naming the read, the attempts and the last error.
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
import { ReadRetryExhaustedError, type ReadRetryOptions, retryRead } from '@opentab/registry';
import { CliError } from '../errors.js';
import type { ContractCall, TransferOut, TxLookup, TxRecord, VerifyChain } from './chain.js';

export type VerifyGrpc = Pick<ConcordiumGRPCClient, 'getBlockItemStatus' | 'getBlockInfo' | 'getInstanceInfo' | 'invokeContract' | 'getConsensusStatus'>;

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

/**
 * Per read: waits of 0.25–0.5 s doubling to 4–8 s (random within each range), at most 12 attempts
 * and 60 s. Measured on the public node, a rate-limit spell can outlast six attempts (about 15 s), so
 * the time budget, not the attempt count, is meant to end a read that keeps failing.
 */
export const VERIFY_READ_RETRY = { attempts: 12, baseDelayMs: 500, maxDelayMs: 8_000, budgetMs: 60_000 } as const satisfies ReadRetryOptions;

export interface GrpcVerifyChainOptions {
  /** Overrides of {@link VERIFY_READ_RETRY}: a shared `deadlineAt`, and the clock in tests. */
  readonly retry?: Omit<ReadRetryOptions, 'label'>;
}

export class GrpcVerifyChain implements VerifyChain {
  readonly #client: VerifyGrpc;
  readonly #bureau: ContractAddress;
  readonly #retry: Omit<ReadRetryOptions, 'label'>;
  #retries = 0;

  constructor(client: VerifyGrpc, bureau: ContractAddress, opts: GrpcVerifyChainOptions = {}) {
    this.#client = client;
    this.#bureau = bureau;
    this.#retry = { ...VERIFY_READ_RETRY, ...opts.retry };
  }

  /** Node reads asked again so far. */
  retries(): number {
    return this.#retries;
  }

  async #read<T>(label: string, read: () => Promise<T>): Promise<T> {
    const onRetry = this.#retry.onRetry;
    try {
      return await retryRead(read, {
        ...this.#retry,
        label,
        onRetry: (info) => {
          this.#retries++;
          onRetry?.(info);
        },
      });
    } catch (err) {
      if (err instanceof ReadRetryExhaustedError) throw new CliError('node_unavailable', err.message, { cause: err });
      throw err;
    }
  }

  async genesis(): Promise<string> {
    return BlockHash.toHexString((await this.#read('getConsensusStatus', () => this.#client.getConsensusStatus())).genesisBlock);
  }

  async transaction(hash: string): Promise<TxLookup> {
    let status;
    try {
      status = await this.#read(`getBlockItemStatus ${hash.slice(0, 12)}…`, () => this.#client.getBlockItemStatus(TransactionHash.fromHexString(hash)));
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'NOT_FOUND') return { status: 'absent' };
      throw err;
    }
    if (status.status !== TransactionStatusEnum.Finalized) return { status: status.status === TransactionStatusEnum.Committed ? 'committed' : 'received' };
    const { summary, blockHash } = status.outcome;
    if (!isKnown(summary)) throw new CliError('chain_unreadable', `transaction ${hash}: unknown summary type`);
    const info = await this.#read(`getBlockInfo ${BlockHash.toHexString(blockHash).slice(0, 12)}…`, () => this.#client.getBlockInfo(blockHash));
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
    const info = await this.#read(`getInstanceInfo <${contract.index},${contract.subindex}>`, () =>
      this.#client.getInstanceInfo(SdkContractAddress.create(contract.index, contract.subindex), BlockHash.fromHexString(blockHash)),
    );
    return info.amount.microCcdAmount;
  }

  async bureauView(entrypoint: string, parameter: Uint8Array, blockHash?: string): Promise<Uint8Array> {
    const res = await this.#read(`${BUREAU_CONTRACT_NAME}.${entrypoint}`, () =>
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
}
