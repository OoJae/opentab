/**
 * Ports: the chain reads and the facilitator calls the buyer SDK makes. `adapters/grpc.ts` reads
 * the chain over web-sdk 12 gRPC and `adapters/facilitator.ts` speaks the facilitator's HTTP API
 * (services/facilitator/API.md); tests and the local end-to-end loop use fakes.
 */
import type { ContractAddress, LineView, TabView } from '@opentab/codec';

/** Read-only chain access. Implementations throw when the chain cannot be read. */
export interface ClientChain {
  /** `tab_bureau.tabOf`. */
  tabOf(tabId: bigint): Promise<TabView | null>;
  /** `tab_bureau.lineOf`. */
  lineOf(lineId: bigint): Promise<LineView | null>;
  /** The account's next nonce (sequence number). */
  nextNonce(address: string): Promise<bigint>;
  /**
   * Dry-runs a `tab_bureau` update sent by `invoker` with `amount` attached and returns the
   * execution energy it used. Throws a {@link import('./errors.js').ClientError} `dry_run_failed`
   * when the contract would reject it.
   */
  dryRun(request: DryRunInput): Promise<bigint>;
}

export interface DryRunInput {
  /** Base58check sender. */
  readonly invoker: string;
  /** Entrypoint name without the contract prefix, e.g. `settleTab`. */
  readonly entrypoint: string;
  readonly parameter: Uint8Array;
  /** Attached microCCD. */
  readonly amount: bigint;
}

/** What `GET /supported` tells a client. */
export interface FacilitatorInfo {
  /** Base58check sponsor account every client-signed transaction names. */
  readonly sponsor: string;
  readonly relay: string;
  readonly bureau: ContractAddress;
  /** CAIP-2 network id. */
  readonly network: string;
}

export interface SubmitResult {
  readonly txHash: string;
  readonly blockHash: string;
}

export interface RedeemResult extends SubmitResult {
  /** microCCD forwarded to the seller's snapshot wallet. */
  readonly amount: bigint;
}

/**
 * The facilitator (API.md). Refusals throw a ClientError whose `code` is the facilitator's error
 * code (`nonce_mismatch`, `finalization_timeout`, ...) and whose `details` hold the error body.
 */
export interface FacilitatorPort {
  supported(): Promise<FacilitatorInfo>;
  /** `POST /sponsor/submit` (openTab, closeTab). */
  submit(transaction: string): Promise<SubmitResult>;
  /** `POST /redeem` (settleTab). */
  redeem(tabId: bigint, transaction: string): Promise<RedeemResult>;
}
