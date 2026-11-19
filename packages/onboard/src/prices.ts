/**
 * The seller policy's `price_schedule_hash`: SHA-256 of the canonical (JCS) JSON of the price map
 * tab-gate serves (`PRICES`: `"[METHOD ]PATH"` → microCCD as a decimal string).
 */
import { z } from 'zod';
import { OnboardError } from './errors.js';
import { jcsBytes, sha256Hex } from './jcs.js';

const prices = z.record(z.string().min(1).max(256), z.string().regex(/^(0|[1-9][0-9]{0,19})$/));

/** Lowercase hex SHA-256 of JCS(`schedule`). */
export function priceScheduleHash(schedule: Readonly<Record<string, string>>): string {
  const parsed = prices.safeParse(schedule);
  if (!parsed.success || Object.keys(parsed.data).length === 0) throw new OnboardError('invalid_input', 'a price schedule maps routes to microCCD decimal strings');
  return sha256Hex(jcsBytes(parsed.data));
}
