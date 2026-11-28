/**
 * Exact arithmetic for the € reconcile (scripts/ops/reconcile-euro.ts): non-negative BigInt
 * fractions, a fee in microCCD at a block's `microGTUPerEuro` as microEUR, the fee the chain charges
 * for some energy, and the comparison of a dashboard figure with a recomputed one. Written apart from
 * the indexer's helper (services/indexer/src/metrics/eur.ts), which the run compares against.
 */

/** A non-negative fraction n / d with d > 0, kept in lowest terms. */
export interface Fraction {
  readonly n: bigint;
  readonly d: bigint;
}

/** A chain exchange rate (`Ratio` in the web-sdk): numerator / denominator. */
export interface Rate {
  readonly numerator: bigint;
  readonly denominator: bigint;
}

const gcd = (a: bigint, b: bigint): bigint => {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
};

export function frac(n: bigint, d = 1n): Fraction {
  if (d <= 0n) throw new Error('a fraction needs a positive denominator');
  if (n < 0n) throw new Error('a negative amount');
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}

export const ZERO: Fraction = { n: 0n, d: 1n };

export const add = (a: Fraction, b: Fraction): Fraction => frac(a.n * b.d + b.n * a.d, a.d * b.d);
export const sum = (xs: readonly Fraction[]): Fraction => xs.reduce(add, ZERO);
export const divide = (a: Fraction, b: Fraction): Fraction => {
  if (b.n === 0n) throw new Error('division by zero');
  return frac(a.n * b.d, a.d * b.n);
};
/** |a − b| */
export const distance = (a: Fraction, b: Fraction): Fraction => frac(a.n * b.d > b.n * a.d ? a.n * b.d - b.n * a.d : b.n * a.d - a.n * b.d, a.d * b.d);

/** The nearest integer, halves up (the indexer's rounding of microEUR). */
export function roundHalfUp(x: Fraction): bigint {
  return (2n * x.n + x.d) / (2n * x.d);
}

/** The smallest integer ≥ x (the chain charges ⌈energy × rates⌉ microCCD). */
export function ceil(x: Fraction): bigint {
  return (x.n + x.d - 1n) / x.d;
}

/** `x` with `places` decimals, rounded half up: `"104.274"`. */
export function decimal(x: Fraction, places: number): string {
  const scale = 10n ** BigInt(places);
  const v = roundHalfUp(frac(x.n * scale, x.d));
  if (places === 0) return v.toString();
  return `${v / scale}.${(v % scale).toString().padStart(places, '0')}`;
}

/** A decimal string (`"12700"`, `"122.1"`) as an exact fraction. */
export function parseDecimal(text: string): Fraction {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (m === null) throw new Error(`not a decimal: ${text}`);
  const fracDigits = m[2] ?? '';
  return frac(BigInt(`${m[1]}${fracDigits}`), 10n ** BigInt(fracDigits.length));
}

/** A fee in microCCD as microEUR at `microCcdPerEuro` (µCCD per EUR, the chain's `microGTUPerEuro`): fee × den × 10⁶ / num. */
export function microEurOf(feeMicroCcd: bigint, microCcdPerEuro: Rate): Fraction {
  return frac(feeMicroCcd * microCcdPerEuro.denominator * 1_000_000n, microCcdPerEuro.numerator);
}

/** The cost in microCCD of `energy` at a block's rates, before rounding: energy × euroPerEnergy × microGTUPerEuro. */
export function energyFeeMicroCcd(energy: bigint, euroPerEnergy: Rate, microCcdPerEuro: Rate): Fraction {
  return frac(energy * euroPerEnergy.numerator * microCcdPerEuro.numerator, euroPerEnergy.denominator * microCcdPerEuro.denominator);
}

/** The relative deviation |shown − recomputed| / recomputed, or null when the recomputed value is 0. */
export function deviation(shown: Fraction, recomputed: Fraction): Fraction | null {
  return recomputed.n === 0n ? null : divide(distance(shown, recomputed), recomputed);
}

/** Whether `shown` is within `percent` % of `recomputed` (exactly, in fractions). */
export function within(shown: Fraction, recomputed: Fraction, percent: Fraction): boolean {
  const dev = deviation(shown, recomputed);
  if (dev === null) return shown.n === 0n;
  // dev ≤ percent / 100
  return dev.n * 100n * percent.d <= percent.n * dev.d;
}

/** A fraction as a percentage with `places` decimals: `"0.27"`. */
export const percent = (x: Fraction, places = 3): string => decimal(frac(x.n * 100n, x.d), places);

/**
 * The dashboard's "N× lower" figure: `measuredRatio` in apps/web/src/pages/DashboardPage.tsx, the
 * quotient of two decimal strings to one decimal with JavaScript numbers, or null without both.
 */
export function dashboardRatio(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return null;
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y) || y === 0) return null;
  return (x / y).toFixed(1);
}
