/**
 * {@link ClientChain} over web-sdk 12 gRPC: the `tab_bureau` views through `invokeContract`
 * (decoded strictly by the codec), the sender's next nonce, and dry runs with the buyer wallet as
 * invoker. Read-only; it never submits a transaction.
 */
import {
  AccountAddress,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  type ConcordiumGRPCClient,
} from '@concordium/web-sdk';
import {
  BUREAU_CONTRACT_NAME,
  bureauErrorName,
  type ContractAddress,
  decodeLineOfResult,
  decodeTabOfResult,
  encodeLineOfParams,
  encodeTabOfParams,
  type LineView,
  type TabView,
} from '@opentab/codec';
import { ClientError } from '../errors.js';
import type { ClientChain, DryRunInput } from '../ports.js';

/** The part of the web-sdk gRPC client this adapter uses. */
export type ClientGrpc = Pick<ConcordiumGRPCClient, 'invokeContract' | 'getNextAccountNonce'>;

export interface GrpcClientChainOptions {
  readonly bureau: ContractAddress;
  /** Energy ceiling of views and dry runs. Default 500 000 NRG. */
  readonly energy?: bigint;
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

  constructor(client: ClientGrpc, opts: GrpcClientChainOptions) {
    this.#client = client;
    this.#bureau = opts.bureau;
    this.#energy = opts.energy ?? 500_000n;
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
}
