/**
 * Dry runs of tab_bureau entrypoints for `opentab verify attacks`: a gRPC `invokeContract`
 * (InvokeInstance) runs the contract on the node against the end state of a named block, as a
 * named account and with CCD attached, and commits nothing. No key signs anything and nothing is
 * sent. The answer is the contract's own: success with its return value, or its reject code.
 *
 * Every read goes through the verify kit's retries (grpc.ts `verifyRead`): a transient failure is
 * asked again, never past the command's deadline; an answer, a rejection included, never is.
 */
import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';
import { BUREAU_CONTRACT_NAME, type ContractAddress } from '@opentab/codec';
import type { ReadRetryOptions } from '@opentab/registry';
import { VERIFY_READ_RETRY, verifyRead, type VerifyGrpc } from './grpc.js';

/** One call to dry-run: a bureau entrypoint, its parameter bytes, who sends it and the CCD attached. */
export interface DryRunCall {
  readonly entrypoint: string;
  readonly parameter: Uint8Array;
  /** Base58 account the call runs as. Default: none (the node picks no sender, as for a view). */
  readonly invoker?: string;
  /** Attached microCCD. Default 0. */
  readonly amount?: bigint;
}

/** What the node answered: the contract accepted (its return value), rejected (its code), or the call failed otherwise. */
export type DryRunOutcome =
  | { readonly tag: 'success'; readonly returnValue: Uint8Array | null }
  | { readonly tag: 'reject'; readonly code: number }
  | { readonly tag: 'failure'; readonly reason: string };

/** A finalized block: its hash, height and slot time (ms). */
export interface BlockRef {
  readonly hash: string;
  readonly height: bigint;
  readonly timeMs: bigint;
}

/** The node reads `verify attacks` makes besides transactions and views (tests use a fake). */
export interface BureauDryRunner {
  /** The last finalized block when asked. */
  lastFinalized(): Promise<BlockRef>;
  /** Runs `call` on the bureau against the end state of `blockHash`. */
  invoke(call: DryRunCall, blockHash: string): Promise<DryRunOutcome>;
  /** Reads asked again after a transient node error so far (a live node only). */
  retries?(): number;
}

type DryRunGrpc = Pick<VerifyGrpc, 'invokeContract' | 'getConsensusStatus' | 'getBlockInfo'>;

function buffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/** {@link BureauDryRunner} over a web-sdk 12 gRPC client, with the verify kit's retries. */
export class GrpcBureauDryRunner implements BureauDryRunner {
  readonly #client: DryRunGrpc;
  readonly #bureau: ContractAddress;
  readonly #retry: Omit<ReadRetryOptions, 'label'>;
  #retries = 0;

  constructor(client: DryRunGrpc, bureau: ContractAddress, opts: { readonly retry?: Omit<ReadRetryOptions, 'label'> } = {}) {
    this.#client = client;
    this.#bureau = bureau;
    this.#retry = { ...VERIFY_READ_RETRY, ...opts.retry };
  }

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

  async lastFinalized(): Promise<BlockRef> {
    const status = await this.#read('getConsensusStatus', () => this.#client.getConsensusStatus());
    const info = await this.#read('getBlockInfo (last finalized)', () => this.#client.getBlockInfo(status.lastFinalizedBlock));
    return { hash: BlockHash.toHexString(status.lastFinalizedBlock), height: info.blockHeight, timeMs: BigInt(info.blockSlotTime.getTime()) };
  }

  async invoke(call: DryRunCall, blockHash: string): Promise<DryRunOutcome> {
    const res = await this.#read(`${BUREAU_CONTRACT_NAME}.${call.entrypoint} (dry run)`, () =>
      this.#client.invokeContract(
        {
          contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
          method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${call.entrypoint}`),
          parameter: Parameter.fromBuffer(buffer(call.parameter)),
          amount: CcdAmount.fromMicroCcd(call.amount ?? 0n),
          energy: Energy.create(500_000n),
          ...(call.invoker === undefined ? {} : { invoker: AccountAddress.fromBase58(call.invoker) }),
        },
        BlockHash.fromHexString(blockHash),
      ),
    );
    if (res.tag === 'success') return { tag: 'success', returnValue: res.returnValue === undefined ? null : Uint8Array.from(ReturnValue.toBuffer(res.returnValue)) };
    const reason = res.reason;
    if (isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive) return { tag: 'reject', code: reason.rejectReason };
    return { tag: 'failure', reason: isKnown(reason) ? reason.tag : 'unknown' };
  }
}
