/**
 * The chain port: every node read and write this service makes. `GrpcChain` implements it with a
 * web-sdk 12 `ConcordiumGRPCNodeClient` and `@opentab/registry`; tests use an in-memory fake.
 */
import type { AccountInfo, Ratio, Transaction } from '@concordium/web-sdk';
import type { ContractAddress, LineView, SellerView, Standing, StandingKey, TabView } from '@opentab/codec';

/** A read-only contract invocation (gRPC `InvokeInstance`) standing in for a transaction. */
export interface DryRunRequest {
  /** Account the transaction will be sent from (the contract sees it as invoker and sender). */
  readonly invoker: string;
  readonly contract: ContractAddress;
  /** Full receive name, `<contract>.<entrypoint>`. */
  readonly receiveName: string;
  readonly parameter: Uint8Array;
  /** Attached microCCD. */
  readonly amount: bigint;
  /** Execution energy ceiling for the dry run. */
  readonly energy: bigint;
}

export type DryRunResult =
  | { readonly ok: true; readonly usedEnergy: bigint }
  | {
      readonly ok: false;
      readonly usedEnergy: bigint;
      /** The contract's reject code for `RejectedReceive`, else null. */
      readonly rejectCode: number | null;
      /** The node's reject reason tag (for example `RejectedReceive`, `OutOfEnergy`). */
      readonly reason: string;
    };

/** The finalized outcome of an account transaction, reduced to what this service records. */
export interface TxOutcome {
  readonly txHash: string;
  readonly blockHash: string;
  /** False when the transaction was included but rejected (the fee is still charged). */
  readonly ok: boolean;
  readonly sender: string;
  /** Sponsor account, or null for an unsponsored transaction. */
  readonly sponsor: string | null;
  /** Fee charged to the sponsor (sponsored) or the sender (unsponsored), microCCD. */
  readonly feeMicroCcd: bigint;
  readonly energyUsed: bigint;
  /** Reject code of a `RejectedReceive`, else null. */
  readonly rejectCode: number | null;
  /** Reject reason tag of a rejected transaction, else null. */
  readonly rejectReason: string | null;
  /** The CCD or PLT transfer a transfer transaction made, else null. */
  readonly transfer: { readonly to: string; readonly amount: bigint; readonly asset: string } | null;
}

/**
 * A gRPC NOT_FOUND: the node does not know the transaction hash or the account. Every port throws
 * an error with this code from `getAccountInfo` for an account that does not exist.
 */
export function isNotFound(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 'NOT_FOUND' || code === 5;
}

/** What the node knows of a transaction hash (`GetBlockItemStatus`). */
export type TxNodeStatus = 'unknown' | 'pending' | 'finalized';

/** The chain's exchange rates (`GetBlockChainParameters`). */
export interface ChainRates {
  readonly euroPerEnergy: Ratio;
  readonly microCcdPerEuro: Ratio;
}

/** Global state of a protocol-level token. */
export interface TokenState {
  readonly decimals: number;
  readonly paused: boolean;
  readonly hasAllowList: boolean;
  readonly hasDenyList: boolean;
}

/** One account's state for a protocol-level token. */
export interface AccountTokenState {
  /** Balance in the token's smallest unit. */
  readonly balance: bigint;
  readonly allowListed: boolean;
  readonly denyListed: boolean;
}

/** Every chain access the facilitator makes. All addresses are base58check strings. */
export interface ChainPort {
  /** Submits a finalized (fully signed) account transaction; returns its hash (hex). */
  sendTransaction(tx: Transaction.Finalized): Promise<string>;
  dryRun(request: DryRunRequest): Promise<DryRunResult>;
  /** Waits until the transaction is finalized; throws on timeout. */
  waitForFinalization(txHash: string, timeoutMs: number): Promise<TxOutcome>;
  /**
   * Whether the node has the transaction: `unknown` (never received), `pending` (received or in a
   * block, not finalized) or `finalized`. Throws when the node cannot be asked. Without it, the
   * pipeline cannot tell an interrupted submission from one that never happened, and releases it.
   */
  transactionStatus?(txHash: string): Promise<TxNodeStatus>;
  /** The account's state; throws a NOT_FOUND error ({@link isNotFound}) for an unknown account. */
  getAccountInfo(address: string): Promise<AccountInfo>;
  getNextAccountNonce(address: string): Promise<bigint>;
  getBlockChainParameters(): Promise<ChainRates>;
  /** CIS-8004 `getAgentWallet(token)`: the agent's payment account, or null. */
  getAgentWallet(tokenId: bigint): Promise<string | null>;
  /** `tab_bureau.tabOf`. */
  tabOf(tabId: bigint): Promise<TabView | null>;
  /** `tab_bureau.lineOf`. */
  lineOf(lineId: bigint): Promise<LineView | null>;
  /**
   * `tab_bureau.standingOf` (all zeros for a key with no record). Without it, `/relay` cannot tell
   * whether a `pruneExpired` would prune anything, and refuses it.
   */
  standingOf?(key: StandingKey): Promise<Standing>;
  /**
   * `tab_bureau.sellerOf(token)`. `/relay` reads it to learn which key the contract checks a
   * `ReportV1` signature against: the seller's current pinned key while the seller record still
   * belongs to the tab's seller owner. Without it, a relayed report must be signed with the key the
   * tab snapshotted at `openTab`.
   */
  sellerOf?(tokenId: bigint): Promise<SellerView | null>;
  /** Protocol-level token state, or null for an unknown token. */
  getTokenState(tokenId: string): Promise<TokenState | null>;
  /** An account's state for a token, or null when it holds no state for it. */
  getAccountTokenState(address: string, tokenId: string): Promise<AccountTokenState | null>;
}
