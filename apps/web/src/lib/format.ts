/**
 * Display formatting. Money stays bigint microCCD until it is printed; nothing here rounds an
 * amount the user signs.
 */
import { EXPLORER_BASE } from '../runtimeConfig.js';

const MICRO = 1_000_000n;

/** Groups the digits of a non-negative decimal integer string with commas (1,234,567). */
function groupDigits(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `1234500000n` → `"1,234.5 CCD"`. Exact: every microCCD digit that is not zero is shown. */
export function formatCcd(microCcd: bigint): string {
  const negative = microCcd < 0n;
  const abs = negative ? -microCcd : microCcd;
  const whole = groupDigits((abs / MICRO).toString());
  const frac = (abs % MICRO).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${frac === '' ? '' : `.${frac}`} CCD`;
}

/** Parses a CCD amount typed by a person (`"12.5"`) into microCCD. Returns null when invalid. */
export function parseCcd(text: string): bigint | null {
  const m = /^\s*(\d{1,13})(?:\.(\d{1,6}))?\s*$/.exec(text);
  if (m === null) return null;
  return BigInt(m[1] ?? '0') * MICRO + BigInt((m[2] ?? '').padEnd(6, '0'));
}

/** Prints microCCD as a plain decimal CCD number for an input field (`12.5`). */
export function ccdInputValue(microCcd: bigint): string {
  return formatCcd(microCcd).replace(/ CCD$/, '').replace(/,/g, '');
}

/**
 * Formats a decimal string of micro-euros (possibly fractional, e.g. `"1234.5"`) as euros with
 * enough digits to show a sub-cent amount: `"1234.5"` → `"€0.0012345"`.
 */
export function formatEurMicro(microEur: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(microEur);
  if (m === null) return microEur;
  const intPart = BigInt(m[1] ?? '0');
  const extra = (m[2] ?? '').replace(/0+$/, '');
  const whole = groupDigits((intPart / MICRO).toString());
  const frac = `${(intPart % MICRO).toString().padStart(6, '0')}${extra}`.replace(/0+$/, '');
  const shown = frac.length < 2 ? frac.padEnd(2, '0') : frac;
  return `€${whole}.${shown}`;
}

/** Groups a decimal counter string for display (`"12345"` → `"12,345"`); fractional parts are kept. */
export function formatCount(value: string): string {
  const m = /^(\d+)(\.\d+)?$/.exec(value);
  return m === null ? value : `${groupDigits(m[1] ?? '')}${m[2] ?? ''}`;
}

/** `abcdef…` with the first and last characters of a long hex string. */
export function shortHex(hex: string, keep = 8): string {
  return hex.length <= keep * 2 + 1 ? hex : `${hex.slice(0, keep)}…${hex.slice(-keep)}`;
}

/** UTC date and time for a millisecond timestamp or an ISO string: `2026-11-19 14:05 UTC`. */
export function formatUtc(value: bigint | number | string): string {
  const ms = typeof value === 'string' ? Date.parse(value) : Number(value);
  if (!Number.isFinite(ms)) return String(value);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(value);
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** A duration in milliseconds in words: `90 minutes`, `1 day 6 hours`. */
export function formatDuration(ms: bigint): string {
  const units: readonly [bigint, string][] = [
    [86_400_000n, 'day'],
    [3_600_000n, 'hour'],
    [60_000n, 'minute'],
    [1_000n, 'second'],
  ];
  const parts: string[] = [];
  let rest = ms;
  for (const [size, name] of units) {
    if (rest >= size && parts.length < 2) {
      const n = rest / size;
      rest -= n * size;
      parts.push(`${n} ${name}${n === 1n ? '' : 's'}`);
    }
  }
  return parts.length === 0 ? `${ms} ms` : parts.join(' ');
}

/** CCDExplorer page of a transaction. */
export function txExplorerUrl(hash: string): string {
  return `${EXPLORER_BASE}/transaction/${hash}`;
}

/** CCDExplorer page of an account. */
export function accountExplorerUrl(address: string): string {
  return `${EXPLORER_BASE}/account/${address}`;
}

/** CCDExplorer page of a contract instance. */
export function instanceExplorerUrl(index: string, subindex = '0'): string {
  return `${EXPLORER_BASE}/instance/${index}/${subindex}`;
}
