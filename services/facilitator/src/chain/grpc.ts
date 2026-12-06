/**
 * `ChainPort` over a web-sdk 12 gRPC client and `@opentab/registry`.
 */
import {
  AccountAddress,
  BlockHash,
  Cbor,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  TokenId,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  type AccountInfo,
  type BlockItemSummary,
  type ConcordiumGRPCClient,
  type Transaction,
} from '@concordium/web-sdk';
import {
  BUREAU_CONTRACT_NAME,
  BUREAU_ENTRYPOINTS,
  decodeLineOfResult,
  decodeSellerOfResult,
  decodeStandingOfResult,
  decodeTabOfResult,
  encodeLineOfParams,
  encodeSellerOfParams,
  encodeStandingOfParams,
  encodeTabOfParams,
  type ContractAddress,
  type LineView,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabView,
} from '@opentab/codec';
import type { RegistryReader } from '@opentab/registry';
import {
  isNotFound,
  type AccountTokenState,
  type ChainPort,
  type ChainRates,
  type DryRunRequest,
  type DryRunResult,
  type TokenState,
  type TxNodeStatus,
  type TxOutcome,
} from './port.js';
import { arrayBuffer } from '../tx/wire.js';

/** The subset of the web-sdk client this adapter uses. */
export type GrpcClient = Pick<
  ConcordiumGRPCClient,
  | 'sendTransaction'
  | 'invokeContract'
  | 'waitForTransactionFinalization'
  | 'getBlockItemStatus'
  | 'getAccountInfo'
  | 'getNextAccountNonce'
  | 'getBlockChainParameters'
  | 'getTokenInfo'
>;

export interface GrpcChainOptions {
  readonly bureau: ContractAddress;
  /** Registry reader for CIS-8004 `getAgentWallet` (it checks the pinned module refs). */
  readonly registry: Pick<RegistryReader, 'getAgentWallet'>;
  /** Energy ceiling for bureau view calls. Default 100 000 NRG. */
  readonly viewEnergy?: bigint;
}

/** web-sdk 12 adapter for {@link ChainPort}. */
export class GrpcChain implements ChainPort {
  readonly #client: GrpcClient;
  readonly #bureau: ContractAddress;
  readonly #registry: Pick<RegistryReader, 'getAgentWallet'>;
  readonly #viewEnergy: bigint;

  constructor(client: GrpcClient, opts: GrpcChainOptions) {
    this.#client = client;
    this.#bureau = opts.bureau;
    this.#registry = opts.registry;
    this.#viewEnergy = opts.viewEnergy ?? 100_000n;
  }

  async sendTransaction(tx: Transaction.Finalized): Promise<string> {
    return TransactionHash.toHexString(await this.#client.sendTransaction(tx));
  }

  async dryRun(request: DryRunRequest): Promise<DryRunResult> {
    const res = await this.#client.invokeContract({
      invoker: AccountAddress.fromBase58(request.invoker),
      contract: SdkContractAddress.create(request.contract.index, request.contract.subindex),
      method: ReceiveName.fromString(request.receiveName),
      parameter: Parameter.fromBuffer(arrayBuffer(request.parameter)),
      amount: CcdAmount.fromMicroCcd(request.amount),
      energy: Energy.create(request.energy),
    });
    if (res.tag === 'success') return { ok: true, usedEnergy: res.usedEnergy.value };
    const reason = res.reason;
    if (!isKnown(reason)) return { ok: false, usedEnergy: res.usedEnergy.value, rejectCode: null, reason: 'Unknown' };
    const rejectCode = reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : null;
    return { ok: false, usedEnergy: res.usedEnergy.value, rejectCode, reason: reason.tag };
  }

  async waitForFinalization(txHash: string, timeoutMs: number): Promise<TxOutcome> {
    const hash = TransactionHash.fromHexString(txHash);
    const item = await this.#client.waitForTransactionFinalization(hash, timeoutMs);
    if (!isKnown(item.summary)) throw new Error(`transaction ${txHash}: unknown summary type`);
    return summarize(txHash, BlockHash.toHexString(item.blockHash), item.summary);
  }

  async transactionStatus(txHash: string): Promise<TxNodeStatus> {
    let status: Awaited<ReturnType<GrpcClient['getBlockItemStatus']>> | undefined;
    try {
      status = await this.#client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
    } catch (e) {
      if (isNotFound(e)) return 'unknown';
      throw e;
    }
    if (status === undefined) return 'unknown';
    return status.status === TransactionStatusEnum.Finalized ? 'finalized' : 'pending';
  }

  getAccountInfo(address: string): Promise<AccountInfo> {
    return this.#client.getAccountInfo(AccountAddress.fromBase58(address));
  }

  async getNextAccountNonce(address: string): Promise<bigint> {
    return (await this.#client.getNextAccountNonce(AccountAddress.fromBase58(address))).nonce.value;
  }

  async getBlockChainParameters(): Promise<ChainRates> {
    const params = await this.#client.getBlockChainParameters();
    return { euroPerEnergy: params.euroPerEnergy, microCcdPerEuro: params.microGTUPerEuro };
  }

  getAgentWallet(tokenId: bigint): Promise<string | null> {
    return this.#registry.getAgentWallet(tokenId);
  }

  async tabOf(tabId: bigint): Promise<TabView | null> {
    return decodeTabOfResult(await this.#view(BUREAU_ENTRYPOINTS.tabOf, encodeTabOfParams(tabId)));
  }

  async lineOf(lineId: bigint): Promise<LineView | null> {
    return decodeLineOfResult(await this.#view(BUREAU_ENTRYPOINTS.lineOf, encodeLineOfParams(lineId)));
  }

  async standingOf(key: StandingKey): Promise<Standing> {
    return decodeStandingOfResult(await this.#view(BUREAU_ENTRYPOINTS.standingOf, encodeStandingOfParams(key)));
  }

  async sellerOf(tokenId: bigint): Promise<SellerView | null> {
    return decodeSellerOfResult(await this.#view(BUREAU_ENTRYPOINTS.sellerOf, encodeSellerOfParams(tokenId)));
  }

  async getTokenState(tokenId: string): Promise<TokenState | null> {
    let info;
    try {
      info = await this.#client.getTokenInfo(TokenId.fromString(tokenId));
    } catch {
      return null;
    }
    const module = Cbor.decode(info.state.moduleState, 'TokenModuleState');
    return {
      decimals: info.state.decimals,
      paused: module.paused === true,
      hasAllowList: module.allowList === true,
      hasDenyList: module.denyList === true,
    };
  }

  async getAccountTokenState(address: string, tokenId: string): Promise<AccountTokenState | null> {
    const info = await this.getAccountInfo(address);
    const entry = info.accountTokens.find((t) => t.id.value === TokenId.fromString(tokenId).value);
    if (entry === undefined) return null;
    const module = entry.state.moduleState === undefined ? {} : Cbor.decode(entry.state.moduleState, 'TokenModuleAccountState');
    return {
      balance: entry.state.balance.value,
      allowListed: module.allowList === true,
      denyListed: module.denyList === true,
    };
  }

  async #view(entrypoint: string, parameter: Uint8Array): Promise<Uint8Array> {
    const receiveName = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    const res = await this.#client.invokeContract({
      contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
      method: ReceiveName.fromString(receiveName),
      parameter: Parameter.fromBuffer(arrayBuffer(parameter)),
      energy: Energy.create(this.#viewEnergy),
    });
    if (res.tag === 'failure') {
      const tag = isKnown(res.reason) ? res.reason.tag : 'Unknown';
      throw new Error(`${receiveName} failed: ${tag}`);
    }
    if (res.returnValue === undefined) throw new Error(`${receiveName}: no return value`);
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }
}

/** Reduces a finalized block item summary to a {@link TxOutcome}. */
export function summarize(txHash: string, blockHash: string, summary: BlockItemSummary): TxOutcome {
  if (summary.type !== TransactionSummaryType.AccountTransaction) {
    throw new Error(`transaction ${txHash} is not an account transaction`);
  }
  const sponsor = summary.sponsor === undefined ? null : summary.sponsor.sponsor.address;
  const feeMicroCcd = summary.sponsor === undefined ? summary.cost : summary.sponsor.cost.microCcdAmount;
  let rejectCode: number | null = null;
  let rejectReason: string | null = null;
  let transfer: TxOutcome['transfer'] = null;
  switch (summary.transactionType) {
    case TransactionKindString.Failed: {
      const reason = summary.rejectReason;
      rejectReason = isKnown(reason) ? reason.tag : 'Unknown';
      if (isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive) rejectCode = reason.rejectReason;
      break;
    }
    case TransactionKindString.Transfer:
    case TransactionKindString.TransferWithMemo:
      transfer = { to: summary.transfer.to.address, amount: summary.transfer.amount.microCcdAmount, asset: 'CCD' };
      break;
    case TransactionKindString.TokenUpdate:
      for (const event of summary.events) {
        if (isKnown(event) && event.tag === TransactionEventTag.TokenTransfer && isKnown(event.to)) {
          transfer = { to: event.to.address.address, amount: event.amount.value, asset: event.tokenId.value };
        }
      }
      break;
    default:
      break;
  }
  return {
    txHash,
    blockHash,
    ok: rejectReason === null,
    sender: summary.sender.address,
    sponsor,
    feeMicroCcd,
    energyUsed: summary.energyCost.value,
    rejectCode,
    rejectReason,
    transfer,
  };
}
