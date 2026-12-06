/**
 * The public chain data the verify kit reads: finalized transactions (with their contract calls,
 * logged events, transfers and registered data), contract balances, and tab_bureau views at a
 * block. `grpc.ts` reads them from a node; tests use a fake.
 */
import type { AgentView, ContractAddress } from '@opentab/codec';

/** One `Updated` step of a contract call. */
export interface ContractCall {
  readonly contract: ContractAddress;
  /** `<contract>.<entrypoint>`. */
  readonly receiveName: string;
  /** Attached microCCD. */
  readonly amount: bigint;
  readonly parameter: Uint8Array;
  readonly events: readonly Uint8Array[];
}

export interface TransferOut {
  readonly from: ContractAddress;
  /** Base58 receiver. */
  readonly to: string;
  readonly amount: bigint;
}

export interface TxRecord {
  readonly hash: string;
  readonly blockHash: string;
  readonly blockHeight: bigint;
  /** The block before it (state before the transaction's block). */
  readonly parentBlock: string;
  /** Block slot time, ms. */
  readonly blockTime: bigint;
  /** web-sdk transaction kind, e.g. `update`, `registerData`, `transfer`, `failed`. */
  readonly type: string;
  readonly sender: string;
  readonly sponsor: string | null;
  /** Fee paid (by the sponsor when sponsored), microCCD. */
  readonly costMicroCcd: bigint;
  readonly ok: boolean;
  readonly rejectReason: string | null;
  readonly rejectCode: number | null;
  /**
   * The contract call a `RejectedReceive` names (the one that rejected, with its parameter); null or
   * absent for a transaction that succeeded or failed another way.
   */
  readonly rejectedCall?: { readonly contract: ContractAddress; readonly receiveName: string; readonly parameter: Uint8Array } | null;
  readonly calls: readonly ContractCall[];
  /** Events of interrupted contracts (in call order with `calls`). */
  readonly interruptedEvents: readonly { readonly contract: ContractAddress; readonly events: readonly Uint8Array[] }[];
  readonly transfers: readonly TransferOut[];
  /** An account-to-account CCD transfer. */
  readonly accountTransfer: { readonly to: string; readonly amount: bigint } | null;
  readonly registeredData: Uint8Array | null;
}

export type TxLookup =
  | { readonly status: 'finalized'; readonly tx: TxRecord }
  | { readonly status: 'absent' | 'received' | 'committed' };

export interface VerifyChain {
  /** Testnet genesis check. */
  genesis(): Promise<string>;
  transaction(hash: string): Promise<TxLookup>;
  /** A contract's CCD balance at the end of `blockHash`. */
  instanceBalance(contract: ContractAddress, blockHash: string): Promise<bigint>;
  /**
   * The module reference (lowercase hex) a contract instance runs at the end of `blockHash`: the
   * code whose views answered there. Optional: a chain without it cannot check which module the
   * bureau ran, and the verifier then leaves that check out.
   */
  instanceModule?(contract: ContractAddress, blockHash: string): Promise<string>;
  /** Raw return value of a tab_bureau view, at `blockHash` (default: last finalized). */
  bureauView(entrypoint: string, parameter: Uint8Array, blockHash?: string): Promise<Uint8Array>;
  /**
   * CIS-8004 `agentOf(token)` on the testnet registry `<12802,0>` at the end of `blockHash`, strictly
   * parsed; null when no agent has that id. Optional: a chain without it cannot check a payee agent
   * or a pinned badge, and says so.
   */
  registryAgent?(tokenId: bigint, blockHash: string): Promise<AgentView | null>;
  /** Reads asked again after a transient node error so far (a live node only). */
  retries?(): number;
}
