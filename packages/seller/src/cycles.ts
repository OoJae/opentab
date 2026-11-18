/**
 * Cycle arithmetic of a tab, matching contracts/tab_bureau/src/rules.rs. Cycle `c` covers
 * `[opened_at + c * cycle_ms, opened_at + (c + 1) * cycle_ms)`.
 *
 * - PastDue (spec §4): a finished cycle `c` whose receipted charges `settled_total` does not cover,
 *   once its grace period has passed (`now > end(c) + grace_ms`, the same instant from which the
 *   contract records a settlement as Late). A call's charge falls in the cycle of its voucher's
 *   issued_at, like reportDefault evidence.
 * - Report window (spec §3.7 reportDefault): open for cycle `c` from
 *   `end(c) + grace_ms + settle_window_ms` (inclusive, `now >= opens_at`).
 */
import { CodecError, U32_MAX } from '@opentab/codec';

/** The timing fields of a tab (a subset of the `tabOf` view). */
export interface TabTiming {
  readonly openedAt: bigint;
  readonly cycleMs: bigint;
  readonly graceMs: bigint;
  readonly settleWindowMs: bigint;
}

function checkCycleMs(cycleMs: bigint): void {
  if (cycleMs <= 0n) throw new CodecError('cycle_ms must be positive');
}

/** The cycle containing `t` (0 at or before `opened_at`), as the contract's `current_cycle`. */
export function cycleAt(t: Pick<TabTiming, 'openedAt' | 'cycleMs'>, now: bigint): bigint {
  checkCycleMs(t.cycleMs);
  return now <= t.openedAt ? 0n : (now - t.openedAt) / t.cycleMs;
}

/** `opened_at + (cycle + 1) * cycle_ms`: the first instant after cycle `cycle`. */
export function cycleEndOf(t: Pick<TabTiming, 'openedAt' | 'cycleMs'>, cycle: bigint): bigint {
  checkCycleMs(t.cycleMs);
  return t.openedAt + (cycle + 1n) * t.cycleMs;
}

/** When the grace period of cycle `cycle` ends; a call after this instant finds it past due. */
export function graceEndOf(t: Pick<TabTiming, 'openedAt' | 'cycleMs' | 'graceMs'>, cycle: bigint): bigint {
  return cycleEndOf(t, cycle) + t.graceMs;
}

/** The earliest instant `reportDefault` accepts a report for `cycle`. */
export function reportOpensAt(t: TabTiming, cycle: bigint): bigint {
  return cycleEndOf(t, cycle) + t.graceMs + t.settleWindowMs;
}

/** The latest cycle whose grace period has passed at `now`, or null when none has. */
export function latestGraceExpiredCycle(t: Pick<TabTiming, 'openedAt' | 'cycleMs' | 'graceMs'>, now: bigint): bigint | null {
  checkCycleMs(t.cycleMs);
  // Largest c with opened_at + (c + 1) * cycle_ms + grace_ms < now.
  const room = now - t.openedAt - t.graceMs - 1n;
  if (room < t.cycleMs) return null;
  return room / t.cycleMs - 1n;
}

/** The latest cycle whose report window is open at `now` (it fits the u32 a report names), or null. */
export function latestReportableCycle(t: TabTiming, now: bigint): number | null {
  checkCycleMs(t.cycleMs);
  // Largest c with opened_at + (c + 1) * cycle_ms + grace_ms + settle_window_ms <= now.
  const room = now - t.openedAt - t.graceMs - t.settleWindowMs;
  if (room < t.cycleMs) return null;
  const c = room / t.cycleMs - 1n;
  return Number(c > BigInt(U32_MAX) ? BigInt(U32_MAX) : c);
}
