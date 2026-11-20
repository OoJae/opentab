/**
 * Seller configuration: which bureau and seller token this SDK serves, and its timing tolerances.
 */
import { CodecError, type ContractAddress, toU64 } from '@opentab/codec';

/** Milliseconds since the Unix epoch, as the spec's `Timestamp`. */
export type Clock = () => bigint;

/** The wall clock in milliseconds. */
export const systemClock: Clock = () => BigInt(Date.now());

export interface SellerConfigInput {
  /** Genesis hash of the chain (32 bytes); vouchers for another chain are refused. */
  genesis: Uint8Array;
  /** The `tab_bureau` instance. */
  bureau: ContractAddress;
  /** This seller's CIS-8004 agent token id; tabs of other sellers are refused. */
  sellerToken: bigint;
  /** Largest accepted |now - voucher.issued_at|. Default 120 s. */
  maxClockSkewMs?: number;
  /**
   * A call that has been in flight longer than this is stale: a replay of the same voucher is served
   * again, and a different voucher on that lane closes it with a zero-charge receipt. Default 120 s.
   * A call a stopped process left (an earlier process epoch) is stale at once.
   */
  pendingTimeoutMs?: number;
}

export interface SellerConfig {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  readonly maxClockSkewMs: bigint;
  readonly pendingTimeoutMs: bigint;
}

function positiveMs(value: number | undefined, fallback: number, what: string): bigint {
  const v = value ?? fallback;
  if (!Number.isSafeInteger(v) || v <= 0) throw new CodecError(`${what} must be a positive integer number of ms`);
  return BigInt(v);
}

/** Validates and freezes a seller configuration. */
export function sellerConfig(input: SellerConfigInput): SellerConfig {
  if (!(input.genesis instanceof Uint8Array) || input.genesis.length !== 32) {
    throw new CodecError('genesis must be 32 bytes');
  }
  return Object.freeze({
    genesis: Uint8Array.from(input.genesis),
    bureau: Object.freeze({
      index: toU64(input.bureau.index, 'bureau.index'),
      subindex: toU64(input.bureau.subindex, 'bureau.subindex'),
    }),
    sellerToken: toU64(input.sellerToken, 'sellerToken'),
    maxClockSkewMs: positiveMs(input.maxClockSkewMs, 120_000, 'maxClockSkewMs'),
    pendingTimeoutMs: positiveMs(input.pendingTimeoutMs, 120_000, 'pendingTimeoutMs'),
  });
}
