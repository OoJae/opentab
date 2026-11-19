/**
 * CCD → EUR at the chain's own rate (`microGTUPerEuro` from GetBlockChainParameters, read at the
 * block of each transaction). Measured costs are rounded to the nearest microEUR.
 */
import type { ChainRates } from '../chain/types.js';

const MICRO = 1_000_000n;

/** Rounds n / d to the nearest integer (halves up); n >= 0, d > 0. */
export function roundDiv(n: bigint, d: bigint): bigint {
  if (d <= 0n) throw new Error('division by a non-positive denominator');
  if (n < 0n) throw new Error('negative amount');
  return (2n * n + d) / (2n * d);
}

/** microCCD → microEUR: microCcd / (microCCD per EUR) × 10^6. */
export function microCcdToMicroEur(microCcd: bigint, rates: ChainRates): bigint {
  const r = rates.microCcdPerEuro;
  return roundDiv(microCcd * r.denominator * MICRO, r.numerator);
}
