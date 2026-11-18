/**
 * The seller's durable state: every accepted voucher (keyed by commitmentId), its receipt and the
 * response it answered, and the default reports sent. The store keeps raw signed bytes; the engine
 * decodes them with the codec. `SqliteSellerStore` is the default implementation; a Postgres store
 * implements the same interface.
 *
 * Every call is unique by commitmentId and by (tab, lane, seq), so one voucher is served (and
 * charged) at most once and one lane position holds at most one voucher.
 */

/** A response kept so that a replayed voucher gets the identical answer. */
export interface StoredResponse {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Uint8Array;
}

/** A seller-signed ReceiptV1 as stored. */
export interface ReceiptRecord {
  readonly tabId: bigint;
  readonly lane: number;
  readonly seq: bigint;
  /** ReceiptV1 bytes (domain tag ‖ body). */
  readonly bytes: Uint8Array;
  readonly sig: Uint8Array;
  /** The receipt's issued_at. */
  readonly issuedAt: bigint;
  /** The VoucherV1 bytes it answers and the buyer's signature (set when read back from the store). */
  readonly voucher?: Uint8Array;
  readonly voucherSig?: Uint8Array;
}

/** A call to claim: an accepted voucher about to be served. */
export interface NewCall {
  readonly commitmentId: Uint8Array;
  readonly tabId: bigint;
  readonly lane: number;
  readonly seq: bigint;
  /** The voucher's issued_at. */
  readonly voucherIssuedAt: bigint;
  /** VoucherV1 bytes (domain tag ‖ body). */
  readonly voucher: Uint8Array;
  readonly voucherSig: Uint8Array;
  /** The most this call may charge, counted against the tab limit while it is in flight. */
  readonly reserved: bigint;
  readonly claimedAt: bigint;
}

export interface CallRecord extends NewCall {
  /** Null while the call is in flight. */
  readonly receipt: ReceiptRecord | null;
  /** The retained response, if it was small enough to keep. */
  readonly response: StoredResponse | null;
}

/** A buyer-signed voucher as kept for default evidence. */
export interface VoucherRecord {
  readonly lane: number;
  readonly seq: bigint;
  readonly voucher: Uint8Array;
  readonly sig: Uint8Array;
}

export type ClaimResult =
  | { readonly kind: 'claimed' }
  /** Another call already holds this commitmentId or this (tab, lane, seq). */
  | { readonly kind: 'taken'; readonly existing: CallRecord };

export type ReportStatus = 'submitted' | 'failed';

export interface ReportRecord {
  readonly tabId: bigint;
  readonly cycle: number;
  /** The lane total the vouchers prove (as the contract computes it). */
  readonly proven: bigint;
  readonly vouchersHash: Uint8Array;
  readonly status: ReportStatus;
  readonly txHash: string | null;
  readonly blockHash: string | null;
  readonly error: string | null;
  /**
   * Why a failed report failed, machine-readably: the contract's reject name when the chain refused
   * it (`TooEarly`, `NoDebt`, ...), else the relay's snake_case error code; null when submitted.
   */
  readonly errorCode: string | null;
  readonly at: bigint;
}

export interface SellerStore {
  findCall(commitmentId: Uint8Array): Promise<CallRecord | null>;
  /**
   * The last receipt of each lane of a tab (lanes without receipts are absent), with the voucher it
   * answers. When `before` is given, only calls whose voucher was issued strictly before it count:
   * a call belongs to the cycle of its voucher's issued_at, the instant reportDefault judges
   * evidence by, so the buyer, keyd and the seller agree on every cycle boundary.
   */
  lastReceipts(tabId: bigint, before?: bigint): Promise<ReceiptRecord[]>;
  /** Calls of a tab that are still in flight. */
  pendingCalls(tabId: bigint): Promise<CallRecord[]>;
  /** Records an accepted voucher as in flight, unless its commitment or lane position is taken. */
  claim(call: NewCall): Promise<ClaimResult>;
  /** Moves the claim time of an in-flight call; false when the call is not in flight. */
  reclaim(commitmentId: Uint8Array, claimedAt: bigint): Promise<boolean>;
  /**
   * Stores the receipt of an in-flight call. The first receipt wins: the returned record holds
   * whichever receipt is stored.
   */
  complete(commitmentId: Uint8Array, receipt: ReceiptRecord, response: StoredResponse | null): Promise<CallRecord>;
  /** Per lane, the voucher with the highest seq among those issued in `[from, to]`, by lane. */
  highestVouchers(tabId: bigint, from: bigint, to: bigint): Promise<VoucherRecord[]>;
  /** Tabs that have calls and have not been retired. */
  trackedTabs(): Promise<bigint[]>;
  /** Stops tracking a tab (it is Closed on-chain). */
  retireTab(tabId: bigint): Promise<void>;
  recordReport(report: ReportRecord): Promise<void>;
  /** Reports of a tab, oldest first. */
  reports(tabId: bigint): Promise<ReportRecord[]>;
}
