/**
 * {@link ClientChain} over web-sdk 12 gRPC: the `tab_bureau` views through `invokeContract`
 * (decoded strictly by the codec), the sender's next nonce, and dry runs with the buyer wallet as
 * invoker. The only transaction it ever sends is one the buyer wallet signed and pays for itself
 * ({@link GrpcClientChain.sendSelfPaid}: the settleTab fallback when the facilitator refuses).
 */
import {
  AccountAddress,
  AccountTransactionV0,
  BlockHash,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  isKnown,
  isRejectTransaction,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  TransactionHash,
  TransactionStatusEnum,
  type ConcordiumGRPCClient,
} from '@concordium/web-sdk';
import {
  BUREAU_CONTRACT_NAME,
  bureauErrorName,
  type ContractAddress,
  decodeLineOfResult,
  decodeSellerOfResult,
  decodeTabOfResult,
  encodeLineOfParams,
  encodeSellerOfParams,
  encodeTabOfParams,
  fromHex,
  type LineView,
  type SellerView,
  type TabView,
} from '@opentab/codec';
import { ClientError } from '../errors.js';
import type { ClientChain, DryRunInput, SubmitResult } from '../ports.js';

/** The part of the web-sdk gRPC client this adapter uses. */
export type ClientGrpc = Pick<ConcordiumGRPCClient, 'invokeContract' | 'getNextAccountNonce' | 'sendTransaction' | 'getBlockItemStatus'>;

export interface GrpcClientChainOptions {
  readonly bureau: ContractAddress;
  /** Energy ceiling of views and dry runs. Default 500 000 NRG. */
  readonly energy?: bigint;
  /** How long {@link GrpcClientChain.sendSelfPaid} waits for finalization, ms. Default 120 000. */
  readonly finalizationTimeoutMs?: number;
  /** Wait between status reads while it waits, ms. Default 2 000. */
  readonly pollMs?: number;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

export class GrpcClientChain implements ClientChain {
  readonly #client: ClientGrpc;
  readonly #bureau: ContractAddress;
  readonly #energy: bigint;
  readonly #finalizationMs: number;
  readonly #pollMs: number;

  constructor(client: ClientGrpc, opts: GrpcClientChainOptions) {
    this.#client = client;
    this.#bureau = opts.bureau;
    this.#energy = opts.energy ?? 500_000n;
    this.#finalizationMs = opts.finalizationTimeoutMs ?? 120_000;
    this.#pollMs = opts.pollMs ?? 2_000;
  }

  async #view<T>(entrypoint: string, parameter: Uint8Array, decode: (b: Uint8Array) => T): Promise<T> {
    const res = await this.#client.invokeContract({
      contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
      method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${entrypoint}`),
      parameter: Parameter.fromBuffer(arrayBuffer(parameter)),
      energy: Energy.create(this.#energy),
    });
    if (res.tag === 'failure') throw new ClientError('chain_unavailable', `${entrypoint} could not be read`);
    if (res.returnValue === undefined) throw new ClientError('chain_unavailable', `${entrypoint} returned nothing`);
    return decode(Uint8Array.from(ReturnValue.toBuffer(res.returnValue)));
  }

  tabOf(tabId: bigint): Promise<TabView | null> {
    return this.#view('tabOf', encodeTabOfParams(tabId), decodeTabOfResult);
  }

  lineOf(lineId: bigint): Promise<LineView | null> {
    return this.#view('lineOf', encodeLineOfParams(lineId), decodeLineOfResult);
  }

  /**
   * The seller's current record: pass it as `TabDeps.sellerOf`, so a tab's receipts and acks under a
   * rotated seller session key verify.
   */
  sellerOf(sellerToken: bigint): Promise<SellerView | null> {
    return this.#view('sellerOf', encodeSellerOfParams(sellerToken), decodeSellerOfResult);
  }

  async nextNonce(address: string): Promise<bigint> {
    return (await this.#client.getNextAccountNonce(AccountAddress.fromBase58(address))).nonce.value;
  }

  async dryRun(input: DryRunInput): Promise<bigint> {
    const res = await this.#client.invokeContract({
      invoker: AccountAddress.fromBase58(input.invoker),
      contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
      method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${input.entrypoint}`),
      parameter: Parameter.fromBuffer(arrayBuffer(input.parameter)),
      amount: CcdAmount.fromMicroCcd(input.amount),
      energy: Energy.create(this.#energy),
    });
    if (res.tag === 'success') return res.usedEnergy.value;
    const reason = res.reason;
    const rejectCode = isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : null;
    const bureauError = rejectCode === null ? null : bureauErrorName(rejectCode);
    throw new ClientError('dry_run_failed', `${input.entrypoint} would be rejected (${bureauError ?? (isKnown(reason) ? reason.tag : 'unknown')})`, {
      details: { rejectCode, bureauError },
    });
  }

  /**
   * Sends a self-paid version 0 transaction (hex of `AccountTransactionV0.serialize`) and polls its
   * status until it is finalized (see {@link ClientChain.sendSelfPaid}).
   */
  async sendSelfPaid(transactionHex: string): Promise<SubmitResult> {
    const tx = AccountTransactionV0.deserialize(arrayBuffer(fromHex(transactionHex)));
    let hash: TransactionHash.Type;
    try {
      hash = await this.#client.sendTransaction(tx);
    } catch (e) {
      throw new ClientError('self_paid_refused', `the node did not accept the transaction: ${(e as Error).message}`, { cause: e });
    }
    const txHash = TransactionHash.toHexString(hash);
    const until = performance.now() + this.#finalizationMs;
    for (;;) {
      const status = await this.#client.getBlockItemStatus(hash).catch(() => null);
      if (status?.status === TransactionStatusEnum.Finalized) {
        const summary = status.outcome.summary;
        if (isKnown(summary) && isRejectTransaction(summary)) {
          const reason = summary.rejectReason;
          const tag = isKnown(reason) ? reason.tag : 'unknown';
          const rejectCode = isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : null;
          throw new ClientError('self_paid_rejected', `transaction ${txHash} was rejected (${(rejectCode === null ? null : bureauErrorName(rejectCode)) ?? tag})`, {
            details: { txHash, rejectCode },
          });
        }
        return { txHash, blockHash: BlockHash.toHexString(status.outcome.blockHash) };
      }
      if (performance.now() + this.#pollMs > until) {
        throw new ClientError('self_paid_unconfirmed', `transaction ${txHash} is not finalized after ${this.#finalizationMs} ms`, { details: { txHash } });
      }
      await new Promise((r) => setTimeout(r, this.#pollMs));
    }
  }
}
