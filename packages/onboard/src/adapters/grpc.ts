/**
 * {@link OnboardChain} over a web-sdk 12 gRPC client: registry reads through `@opentab/registry`'s
 * `RegistryReader` (pinned module refs, strict parsers), tab_bureau `sellerOf`, dry runs as
 * `invokeContract` with the sender as invoker, and raw V0 block-item submission.
 */
import {
  AccountAddress,
  AccountTransactionV0,
  BlockHash,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  ContractEvent,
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
  type BlockItemSummary,
} from '@concordium/web-sdk';
import {
  BUREAU_CONTRACT_NAME,
  BUREAU_ENTRYPOINTS,
  type ContractAddress,
  contractAddress,
  decodeSellerOfResult,
  encodeSellerOfParams,
  type ExternalKeyId,
  fromHex,
  type SellerView,
  toHex,
} from '@opentab/codec';
import { type AgentView, externalKeyIdEquals, type RegistryReader } from '@opentab/registry';
import { OnboardError } from '../errors.js';
import { v0TransactionHash } from './keyfile.js';
import type { ContractEventLog, ContractUpdate, DryRunResult, OnboardChain, TxOutcome, TxStatus } from '../ports.js';

/** The web-sdk client calls this adapter makes. */
export type OnboardGrpc = Pick<
  ConcordiumGRPCClient,
  'invokeContract' | 'getAccountInfo' | 'getNextAccountNonce' | 'sendTransaction' | 'getBlockItemStatus' | 'waitForTransactionFinalization'
>;

export interface GrpcOnboardChainOptions {
  /** Energy ceiling of dry runs and views. Default 500 000 NRG. */
  readonly energy?: bigint;
}

function buffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

export class GrpcOnboardChain implements OnboardChain {
  readonly #client: OnboardGrpc;
  readonly #registry: RegistryReader;
  readonly #energy: bigint;

  constructor(client: OnboardGrpc, registry: RegistryReader, opts: GrpcOnboardChainOptions = {}) {
    this.#client = client;
    this.#registry = registry;
    this.#energy = opts.energy ?? 500_000n;
  }

  async assertTestnet(): Promise<void> {
    try {
      await this.#registry.assertTestnet();
    } catch (err) {
      throw new OnboardError('wrong_network', (err as Error).message, { cause: err });
    }
  }

  agentOf(tokenId: bigint): Promise<AgentView | null> {
    return this.#registry.agentOf(tokenId);
  }

  agentWalletNonce(tokenId: bigint): Promise<bigint | null> {
    return this.#registry.getAgentWalletNonce(tokenId);
  }

  async ownerOfKey(key: ExternalKeyId): Promise<{ owner: string; status: 'Active' | 'Revoked' } | null> {
    const wanted = { namespace: key.namespace, keyType: key.keyType, publicKey: toHex(key.publicKey) };
    const reg = await this.#registry.ownerOfKey(wanted);
    if (reg === null || !externalKeyIdEquals(reg.externalKey, wanted)) return null;
    return { owner: reg.owner, status: reg.status };
  }

  async sellerOf(bureau: ContractAddress, tokenId: bigint): Promise<SellerView | null> {
    const res = await this.#client.invokeContract({
      contract: SdkContractAddress.create(bureau.index, bureau.subindex),
      method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${BUREAU_ENTRYPOINTS.sellerOf}`),
      parameter: Parameter.fromBuffer(buffer(encodeSellerOfParams(tokenId))),
      energy: Energy.create(this.#energy),
    });
    if (res.tag === 'failure' || res.returnValue === undefined) throw new OnboardError('chain_unavailable', 'tab_bureau.sellerOf failed');
    return decodeSellerOfResult(Uint8Array.from(ReturnValue.toBuffer(res.returnValue)));
  }

  /**
   * The available balance. An address that names no account on the node's chain is refused
   * `no_account` (the node answers NOT_FOUND), so a mistyped address, or an account Browser Wallet
   * has not finished creating, is named as such rather than as "account or block not found".
   */
  async balance(address: string): Promise<bigint> {
    try {
      const info = await this.#client.getAccountInfo(AccountAddress.fromBase58(address));
      return info.accountAvailableBalance.microCcdAmount;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'NOT_FOUND') {
        throw new OnboardError('no_account', `${address} is not an account on this chain: check the address, or wait until Browser Wallet shows the account as created`, { cause: err });
      }
      throw err;
    }
  }

  async nextNonce(address: string): Promise<bigint> {
    return (await this.#client.getNextAccountNonce(AccountAddress.fromBase58(address))).nonce.value;
  }

  async dryRun(u: ContractUpdate): Promise<DryRunResult> {
    const res = await this.#client.invokeContract({
      invoker: AccountAddress.fromBase58(u.sender),
      contract: SdkContractAddress.create(u.contract.index, u.contract.subindex),
      method: ReceiveName.fromString(u.receiveName),
      parameter: Parameter.fromBuffer(buffer(u.parameter)),
      amount: CcdAmount.fromMicroCcd(u.amount),
      energy: Energy.create(this.#energy),
    });
    if (res.tag === 'success') return { ok: true, usedEnergy: res.usedEnergy.value };
    const reason = res.reason;
    if (!isKnown(reason)) return { ok: false, rejectCode: null, reason: 'Unknown' };
    return { ok: false, rejectCode: reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : null, reason: reason.tag };
  }

  async send(transactionHex: string): Promise<string> {
    const tx = AccountTransactionV0.deserialize(buffer(fromHex(transactionHex)));
    try {
      return TransactionHash.toHexString(await this.#client.sendTransaction(tx));
    } catch (err) {
      // The node already holds this exact transaction (a resend that raced its arrival).
      if ((err as { code?: unknown } | null)?.code === 'ALREADY_EXISTS') return v0TransactionHash(tx);
      throw err;
    }
  }

  async status(txHash: string): Promise<TxStatus> {
    try {
      const s = await this.#client.getBlockItemStatus(TransactionHash.fromHexString(txHash));
      if (s.status === TransactionStatusEnum.Finalized) return 'finalized';
      return s.status === TransactionStatusEnum.Committed ? 'committed' : 'received';
    } catch (err) {
      // gRPC NOT_FOUND: the node has never seen this transaction.
      if ((err as { code?: unknown } | null)?.code === 'NOT_FOUND') return 'absent';
      throw err;
    }
  }

  async waitForFinalization(txHash: string, timeoutMs: number): Promise<TxOutcome> {
    const item = await this.#client.waitForTransactionFinalization(TransactionHash.fromHexString(txHash), timeoutMs);
    if (!isKnown(item.summary)) throw new OnboardError('tx_unexpected', `transaction ${txHash}: unknown summary`);
    return outcomeOf(txHash, BlockHash.toHexString(item.blockHash), item.summary);
  }
}

/** Reduces a finalized block item to the sender, outcome and per-contract logged events. */
export function outcomeOf(txHash: string, blockHash: string, summary: BlockItemSummary): TxOutcome {
  if (summary.type !== TransactionSummaryType.AccountTransaction) throw new OnboardError('tx_unexpected', `${txHash} is not an account transaction`);
  const base = { txHash, blockHash, sender: summary.sender.address };
  if (summary.transactionType === TransactionKindString.Failed) {
    const reason = summary.rejectReason;
    const rejectCode = isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : null;
    return { ...base, ok: false, rejectReason: isKnown(reason) ? reason.tag : 'Unknown', rejectCode, contractEvents: [] };
  }
  const contractEvents: ContractEventLog[] = [];
  if (summary.transactionType === TransactionKindString.Update) {
    for (const ev of summary.events) {
      if (!isKnown(ev)) continue;
      if (ev.tag === TransactionEventTag.Updated || ev.tag === TransactionEventTag.Interrupted) {
        contractEvents.push({
          contract: contractAddress(ev.address.index, ev.address.subindex),
          events: ev.events.map((e) => Uint8Array.from(ContractEvent.toBuffer(e))),
        });
      }
    }
  }
  return { ...base, ok: true, rejectReason: null, rejectCode: null, contractEvents };
}
