/**
 * Ports: the public chain data a DRP-1 pack is built from, and the RegisterData anchor.
 * `adapters/grpc.ts` implements {@link DrpChain} over web-sdk 12 gRPC (read-only) and
 * `adapters/anchor.ts` implements {@link AnchorSigner}; tests use fakes.
 */
import type { BureauEvent, LineView, SellerView, TabView } from '@opentab/codec';
import type { AccountEvidence } from '@opentab/registry';

/** A finalized transaction with the `tab_bureau` events it logged. */
export interface BureauTx {
  readonly txHash: string;
  readonly blockHash: string;
  readonly blockHeight: bigint;
  /** Block slot time, ms since the Unix epoch. */
  readonly at: number;
  /** Events logged by the configured bureau instance, decoded by the codec. */
  readonly events: readonly BureauEvent[];
}

/** A finalized RegisterData transaction. */
export interface RegisteredData {
  readonly txHash: string;
  /** Base58check sender. */
  readonly sender: string;
  /** The registered bytes, lowercase hex. */
  readonly data: string;
}

/**
 * Read-only chain access. Implementations throw when the chain cannot be read; "does not exist"
 * is `null`.
 */
export interface DrpChain {
  tabOf(tabId: bigint): Promise<TabView | null>;
  lineOf(lineId: bigint): Promise<LineView | null>;
  sellerOf(tokenId: bigint): Promise<SellerView | null>;
  /** CIS-8004 `agentOf`: the agent's current owner and status, or null for an unknown token. */
  agentOf(tokenId: bigint): Promise<{ readonly owner: string; readonly status: 'Active' | 'Revoked' } | null>;
  /** `getAccountInfo` credential evidence. */
  accountEvidence(address: string): Promise<AccountEvidence>;
  /** The finalized transaction and its bureau events; null when it is unknown or not finalized. */
  bureauTx(txHash: string): Promise<BureauTx | null>;
}

/** Read access to RegisterData anchors, for `drp verify --tx`. */
export interface AnchorReader {
  registeredData(txHash: string): Promise<RegisteredData | null>;
}

/** Sends one RegisterData transaction (the anchor account pays its fee) and waits for finality. */
export interface AnchorSigner {
  registerData(payload: Uint8Array): Promise<{ readonly txHash: string }>;
}
