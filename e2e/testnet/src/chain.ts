/**
 * Read-only chain facts the runner checks its expectations against: finalized transactions (with
 * energy, fee, sender, sponsor and the bureau events they logged, decoded by the codec), balances at
 * a block, and the tab_bureau and registry views. Nothing here sends a transaction.
 */
import {
  AccountAddress,
  BlockHash,
  ContractAddress as SdkContractAddress,
  isKnown,
  TransactionHash,
  TransactionStatusEnum,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import {
  type BureauConfig,
  type BureauEvent,
  contractAddressEqual,
  decodeBureauEvent,
  decodeConfigResult,
  type LineView,
  type SellerView,
  type SpendDecision,
  type Standing,
  type StandingKey,
  type TabView,
} from '@opentab/codec';
import { type HandshakeChain, registryChain } from '@opentab/handshake';
import { GrpcBureauReader } from '@opentab/seller';
import { GrpcVerifyChain, type TxRecord } from '@useopentab/cli';
import { BUREAU } from './config.js';
import { sleep } from './expect.js';

/** A finalized transaction as the runner reports it. */
export interface TxFacts extends TxRecord {
  /** Its index in its block: with the block height, the chain's order of transactions. */
  readonly txIndex: bigint;
  /** Energy the transaction used (NRG). */
  readonly energy: bigint;
  /** tab_bureau events, decoded. */
  readonly bureauEvents: readonly BureauEvent[];
}

export class Chain {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly bureau: GrpcBureauReader;
  readonly registry: HandshakeChain;
  readonly verify: GrpcVerifyChain;

  constructor(grpc: ConcordiumGRPCNodeClient) {
    this.grpc = grpc;
    this.bureau = new GrpcBureauReader(grpc, BUREAU);
    this.registry = registryChain({ client: grpc, bureau: BUREAU });
    this.verify = new GrpcVerifyChain(grpc, BUREAU);
  }

  /**
   * The finalized transaction `hash`; waits up to `timeoutMs` for it to finalize, asking every
   * `pollMs`.
   */
  async tx(hash: string, timeoutMs = 120_000, pollMs = 2_000): Promise<TxFacts> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = await this.verify.transaction(hash);
      let state: string = found.status;
      if (found.status === 'finalized') {
        const status = await this.grpc.getBlockItemStatus(TransactionHash.fromHexString(hash));
        if (status.status === TransactionStatusEnum.Finalized && isKnown(status.outcome.summary)) {
          const s = status.outcome.summary;
          const energy = s.type === TransactionSummaryType.AccountTransaction ? s.energyCost.value : 0n;
          const tx = found.tx;
          const logs = [...tx.calls, ...tx.interruptedEvents].filter((c) => contractAddressEqual(c.contract, BUREAU));
          const bureauEvents = logs.flatMap((c) => c.events.map((e) => decodeBureauEvent(e)));
          // A PLT creation summary has no index; the runner never reads one (it is a chain update).
          const txIndex = 'index' in s ? s.index : 0n;
          return { ...tx, txIndex, energy, bureauEvents };
        }
        // The verify kit read it finalized but this read did not, as when a reconnect lands on a
        // backend that lags behind: ask again until the deadline, rather than stop the run (the
        // transaction did go out) or record its energy as 0.
        state =
          status.status === TransactionStatusEnum.Finalized
            ? 'finalized, but the node reports a summary this SDK does not know'
            : `finalized for the verify kit, but ${status.status} in the node's block item status`;
      }
      if (Date.now() > deadline) throw new Error(`transaction ${hash} is ${state} after ${Math.round(timeoutMs / 1000)} s`);
      await sleep(pollMs);
    }
  }

  /** An account's CCD balance at the end of `blockHash` (default: last finalized). */
  async balance(address: string, blockHash?: string): Promise<bigint> {
    const info = await this.grpc.getAccountInfo(AccountAddress.fromBase58(address), blockHash === undefined ? undefined : BlockHash.fromHexString(blockHash));
    return info.accountAmount.microCcdAmount;
  }

  /** The account's next nonce (sequence number). */
  async nextNonce(address: string): Promise<bigint> {
    return (await this.grpc.getNextAccountNonce(AccountAddress.fromBase58(address))).nonce.value;
  }

  /** tab_bureau's CCD balance at the end of `blockHash` (default: last finalized). */
  async bureauBalance(blockHash?: string): Promise<bigint> {
    const info = await this.grpc.getInstanceInfo(
      SdkContractAddress.create(BUREAU.index, BUREAU.subindex),
      blockHash === undefined ? undefined : BlockHash.fromHexString(blockHash),
    );
    return info.amount.microCcdAmount;
  }

  tabOf(tabId: bigint): Promise<TabView | null> {
    return this.bureau.tabOf(tabId);
  }

  lineOf(lineId: bigint): Promise<LineView | null> {
    return this.bureau.lineOf(lineId);
  }

  sellerOf(token: bigint): Promise<SellerView | null> {
    return this.bureau.sellerOf(token);
  }

  checkSpend(tabId: bigint, amountAfter: bigint): Promise<SpendDecision> {
    return this.bureau.checkSpend(tabId, amountAfter);
  }

  standingOf(key: StandingKey): Promise<Standing> {
    return this.registry.standingOf(key);
  }

  /** The bureau's configuration (`config` view): tier caps, `min_step`, windows. */
  async config(): Promise<BureauConfig> {
    return decodeConfigResult(await this.verify.bureauView('config', new Uint8Array()));
  }
}
