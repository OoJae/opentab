/**
 * The price table: which upstream routes are paid and the most one call costs (the voucher's
 * `max_price` must cover it). Rules are tried in order; the first match wins.
 *
 * A rule is `"[METHOD ]PATH"`, where PATH is exact or ends in `*` (a prefix match). Prices are
 * microCCD. Configured as JSON, e.g. `{"GET /v1/quote": "2000", "POST /v1/*": "5000"}`.
 */
import { z } from 'zod';

export interface PriceRule {
  /** Upper-case method, or null for any. */
  readonly method: string | null;
  /** The exact path, or the prefix when `prefix` is true. */
  readonly path: string;
  readonly prefix: boolean;
  /** microCCD. */
  readonly price: bigint;
}

const RULE_RE = /^(?:([A-Z]{3,7}) )?(\/[A-Za-z0-9._~!$&'()+,;=:@%/-]*\*?)$/;
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

/** Parses the JSON price table. Throws on any malformed rule or price. */
export function parsePrices(json: string): PriceRule[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('PRICES is not JSON');
  }
  const parsed = z.record(z.string().max(512), z.string().regex(U64_RE)).safeParse(raw);
  if (!parsed.success) throw new Error('PRICES must map "[METHOD ]PATH" to a microCCD decimal string');
  const rules = Object.entries(parsed.data).map(([key, value]) => {
    const m = RULE_RE.exec(key);
    if (m === null) throw new Error(`PRICES: "${key}" is not "[METHOD ]PATH"`);
    const path = m[2] as string;
    const price = BigInt(value);
    if (price === 0n || price >= 1n << 64n) throw new Error(`PRICES: "${key}" must cost 1..u64 microCCD`);
    const prefix = path.endsWith('*');
    return { method: m[1] ?? null, path: prefix ? path.slice(0, -1) : path, prefix, price };
  });
  if (rules.length === 0) throw new Error('PRICES lists no route');
  return rules;
}

/** The price of a request, or null when no rule covers it. */
export function priceOf(rules: readonly PriceRule[], method: string, path: string): bigint | null {
  for (const r of rules) {
    if (r.method !== null && r.method !== method.toUpperCase()) continue;
    if (r.prefix ? path.startsWith(r.path) : path === r.path) return r.price;
  }
  return null;
}

/** The highest price in the table: what a 402 offers as `maxPricePerCall` for an unknown route. */
export function maxPrice(rules: readonly PriceRule[]): bigint {
  return rules.reduce((m, r) => (r.price > m ? r.price : m), 0n);
}

/** The lowest price in the table (0 for an empty one). */
export function minPrice(rules: readonly PriceRule[]): bigint {
  return rules.reduce<bigint | null>((m, r) => (m === null || r.price < m ? r.price : m), null) ?? 0n;
}
