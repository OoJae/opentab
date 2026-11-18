/**
 * {@link BureauPort} over gRPC `InvokeInstance` (web-sdk 12 `invokeContract`): the `tab_bureau`
 * views, with parameters and results encoded and decoded strictly by the codec. Read-only.
 */
import {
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
  type ContractAddress,
  decodeLineOfResult,
  decodeSellerOfResult,
  decodeSpendDecision,
  decodeTabOfResult,
  encodeCheckSpendParams,
  encodeLineOfParams,
  encodeSellerOfParams,
  encodeTabOfParams,
  type LineView,
  type SellerView,
  type SpendDecision,
  type TabView,
  toHex,
} from '@opentab/codec';
import type { BureauPort } from '../ports.js';

/** The part of the web-sdk gRPC client this adapter uses. */
export type BureauGrpcClient = Pick<ConcordiumGRPCClient, 'invokeContract'>;

/** A view could not be read: the node failed, the contract rejected, or the result did not parse. */
export class BureauReadError extends Error {
  override readonly name = 'BureauReadError';
  readonly entrypoint: string;
  /** The contract's reject code, when it rejected. */
  readonly rejectCode: number | undefined;

  constructor(entrypoint: string, message: string, rejectCode?: number) {
    super(`${entrypoint}: ${message}`);
    this.entrypoint = entrypoint;
    this.rejectCode = rejectCode;
  }
}

export interface GrpcBureauOptions {
  /** Energy ceiling of each invocation. Default 500 000 NRG (check_spend makes three registry reads). */
  readonly energy?: bigint;
}

export class GrpcBureauReader implements BureauPort {
  readonly #client: BureauGrpcClient;
  readonly #bureau: ContractAddress;
  readonly #energy: bigint;

  constructor(client: BureauGrpcClient, bureau: ContractAddress, opts: GrpcBureauOptions = {}) {
    this.#client = client;
    this.#bureau = bureau;
    this.#energy = opts.energy ?? 500_000n;
  }

  async #invoke<T>(entrypoint: string, parameter: Uint8Array, decode: (b: Uint8Array) => T): Promise<T> {
    const method = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    let res;
    try {
      res = await this.#client.invokeContract({
        contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
        method: ReceiveName.fromString(method),
        parameter: Parameter.fromHexString(toHex(parameter)),
        energy: Energy.create(this.#energy),
      });
    } catch (e) {
      throw new BureauReadError(method, `invocation failed: ${(e as Error).message}`);
    }
    if (res.tag === 'failure') {
      const reason = res.reason;
      if (isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive) {
        throw new BureauReadError(method, `rejected with code ${reason.rejectReason}`, reason.rejectReason);
      }
      throw new BureauReadError(method, `invocation failed (${isKnown(reason) ? reason.tag : 'unknown reason'})`);
    }
    if (res.returnValue === undefined) throw new BureauReadError(method, 'no return value');
    try {
      return decode(Uint8Array.from(ReturnValue.toBuffer(res.returnValue)));
    } catch (e) {
      throw new BureauReadError(method, `unparsable result: ${(e as Error).message}`);
    }
  }

  tabOf(tabId: bigint): Promise<TabView | null> {
    return this.#invoke('tabOf', encodeTabOfParams(tabId), decodeTabOfResult);
  }

  lineOf(lineId: bigint): Promise<LineView | null> {
    return this.#invoke('lineOf', encodeLineOfParams(lineId), decodeLineOfResult);
  }

  sellerOf(tokenId: bigint): Promise<SellerView | null> {
    return this.#invoke('sellerOf', encodeSellerOfParams(tokenId), decodeSellerOfResult);
  }

  checkSpend(tabId: bigint, amountAfter: bigint): Promise<SpendDecision> {
    return this.#invoke('check_spend', encodeCheckSpendParams({ tabId, amountAfter }), decodeSpendDecision);
  }
}
