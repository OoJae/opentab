/**
 * Energy, CCD and EUR conversions with the chain's own exchange rates (`euroPerEnergy`,
 * `microGTUPerEuro` from `GetBlockChainParameters`). Amounts are bigint microCCD and microEUR
 * (1 EUR = 1 000 000 microEUR); every conversion rounds up, so estimates never undercount.
 */
import type { ChainRates } from './chain/port.js';

const MICRO = 1_000_000n;

function ceilDiv(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new Error('exchange rate has a non-positive denominator');
  return n <= 0n ? 0n : (n + d - 1n) / d;
}

/** NRG to microEUR. */
export function energyToMicroEur(energy: bigint, rates: ChainRates): bigint {
  const r = rates.euroPerEnergy;
  return ceilDiv(energy * r.numerator * MICRO, r.denominator);
}

/** NRG to microCCD (what the node charges for `energy`). */
export function energyToMicroCcd(energy: bigint, rates: ChainRates): bigint {
  const e = rates.euroPerEnergy;
  const c = rates.microCcdPerEuro;
  return ceilDiv(energy * e.numerator * c.numerator, e.denominator * c.denominator);
}

/** microCCD to microEUR at the chain's CCD/EUR rate. */
export function microCcdToMicroEur(microCcd: bigint, rates: ChainRates): bigint {
  const c = rates.microCcdPerEuro;
  return ceilDiv(microCcd * c.denominator * MICRO, c.numerator);
}

/** Parses a non-negative decimal amount with at most 6 decimals ("0.50") into micro units. */
export function parseMicro(text: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text);
  if (m === null) throw new Error(`not a decimal amount with at most 6 decimals: ${text}`);
  const whole = m[1] ?? '0';
  const frac = (m[2] ?? '').padEnd(6, '0');
  return BigInt(whole) * MICRO + BigInt(frac);
}

/** `ceil(energy * (100 + marginPct) / 100)`: the execution energy to set from a dry run. */
export function withMargin(energy: bigint, marginPct: number): bigint {
  return ceilDiv(energy * BigInt(100 + marginPct), 100n);
}
