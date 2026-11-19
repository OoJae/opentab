/**
 * Shared zod primitives for untrusted input: decimal integers, lowercase hex, base58check account
 * addresses (checked with the codec), ISO times and bounded text.
 */
import { isAccountAddress } from '@opentab/codec';
import { z } from 'zod';

export const U64_MAX = (1n << 64n) - 1n;

/** A non-negative decimal integer string without leading zeros, at most `maxDigits` digits. */
export const decimal = (maxDigits = 39) => z.string().regex(new RegExp(`^(0|[1-9][0-9]{0,${maxDigits - 1}})$`), 'expected a decimal integer');

/** A decimal string that fits in u64. */
export const u64String = decimal(20).refine((s) => /^[0-9]{1,20}$/.test(s) && BigInt(s) <= U64_MAX, 'must fit in u64');

/** A non-negative decimal number string, possibly fractional (`"12.5"`), for measured ratios. */
export const decimalRatio = z.string().regex(/^(0|[1-9][0-9]{0,29})(\.[0-9]{1,18})?$/, 'expected a decimal number');

/** Exactly `bytes` bytes of lowercase hex. */
export const hexBytes = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`), `expected ${bytes} bytes of lowercase hex`);

/** Lowercase hex of any even length up to `maxBytes` bytes. */
export const hexUpTo = (maxBytes: number) =>
  z
    .string()
    .max(maxBytes * 2)
    .regex(/^(?:[0-9a-f]{2})*$/, 'expected lowercase hex');

export const hash32 = hexBytes(32);

/** A base58check Concordium account address. */
export const accountAddress = z.string().max(64).refine(isAccountAddress, 'expected an account address');

/** An ISO-8601 time. */
export const isoTime = z
  .string()
  .max(40)
  .refine((s) => /^\d{4}-\d{2}-\d{2}T/.test(s) && !Number.isNaN(Date.parse(s)), 'expected an ISO-8601 time');

/** Short single-line or multi-line text from a service, bounded. */
export const text = (max: number) => z.string().max(max);

/** Decoded event data: at most 64 short string fields. */
export const eventData = z
  .record(z.string().max(64), z.string().max(4096).nullable())
  .refine((r) => Object.keys(r).length <= 64, 'too many fields');
