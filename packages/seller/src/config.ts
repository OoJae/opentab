/**
 * Seller configuration: which bureau and seller token this SDK serves, and its timing tolerances.
 */
import { CodecError, type ContractAddress, toU64 } from '@opentab/codec';

/** Milliseconds since the Unix epoch, as the spec's `Timestamp`. */
export type Clock = () => bigint;

/** The wall clock in milliseconds. */
export const systemClock: Clock = () => BigInt(Date.now());

/** {@link SellerConfigInput.maxFutureSkewMs} when unset. */
export const DEFAULT_MAX_FUTURE_SKEW_MS = 15_000;

/** {@link SellerConfigInput.maxTabIdAhead} when unset. */
export const DEFAULT_MAX_TAB_ID_AHEAD = 1_000n;

export interface SellerConfigInput {
  /** Genesis hash of the chain (32 bytes); vouchers for another chain are refused. */
  genesis: Uint8Array;
  /** The `tab_bureau` instance. */
  bureau: ContractAddress;
  /** This seller's CIS-8004 agent token id; tabs of other sellers are refused. */
  sellerToken: bigint;
  /** Largest accepted age of a new voucher, `now - issued_at`. Default 120 s. */
  maxClockSkewMs?: number;
  /**
   * Largest accepted lead of a new voucher, `issued_at - now`. Default 15 s, and never more than
   * `maxClockSkewMs`. The contract counts calls up to 60 s after a tab's credit stops
   * (`CREDIT_STOP_SLACK_MS`), and the check_spend cache can be 30 s old, so a voucher dated further
   * ahead could fall into a cycle the seller cannot report before the buyer closes the tab.
   */
  maxFutureSkewMs?: number;
  /**
   * A call that has been in flight longer than this is stale: a replay of the same voucher is served
   * again, and a different voucher on that lane closes it with a zero-charge receipt. Default 120 s.
   * A call a stopped process left (an earlier process epoch) is stale at once.
   */
  pendingTimeoutMs?: number;
  /**
   * The most a tab may owe in charges that no voucher the seller holds acknowledges yet, in microCCD
   * (spec §2.4): on each lane the last receipt's charge, or the price of the call in flight there.
   * A default report proves only acknowledged amounts, so this is what a buyer that stops calling
   * can leave unpaid. A call that would take a tab past it is refused (409 `unproven_limit`, never
   * charged). Default: no bound.
   */
  maxUnproven?: bigint;
  /**
   * Tab ids more than this above the highest tab id the seller has seen (a tab it read, a
   * `TabOpened` event, a tab in its store) are refused as unknown without a chain read. Default 1000.
   */
  maxTabIdAhead?: bigint;
}

export interface SellerConfig {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  /** Largest accepted `now - issued_at` of a new voucher. */
  readonly maxClockSkewMs: bigint;
  /** Largest accepted `issued_at - now` of a new voucher (at most `maxClockSkewMs`). */
  readonly maxFutureSkewMs: bigint;
  readonly pendingTimeoutMs: bigint;
  /** Null: no bound. */
  readonly maxUnproven: bigint | null;
  readonly maxTabIdAhead: bigint;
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
  const maxClockSkewMs = positiveMs(input.maxClockSkewMs, 120_000, 'maxClockSkewMs');
  const future = positiveMs(input.maxFutureSkewMs, DEFAULT_MAX_FUTURE_SKEW_MS, 'maxFutureSkewMs');
  return Object.freeze({
    genesis: Uint8Array.from(input.genesis),
    bureau: Object.freeze({
      index: toU64(input.bureau.index, 'bureau.index'),
      subindex: toU64(input.bureau.subindex, 'bureau.subindex'),
    }),
    sellerToken: toU64(input.sellerToken, 'sellerToken'),
    maxClockSkewMs,
    maxFutureSkewMs: future < maxClockSkewMs ? future : maxClockSkewMs,
    pendingTimeoutMs: positiveMs(input.pendingTimeoutMs, 120_000, 'pendingTimeoutMs'),
    maxUnproven: input.maxUnproven === undefined ? null : toU64(input.maxUnproven, 'maxUnproven'),
    maxTabIdAhead: toU64(input.maxTabIdAhead ?? DEFAULT_MAX_TAB_ID_AHEAD, 'maxTabIdAhead'),
  });
}
