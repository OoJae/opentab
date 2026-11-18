import { describe, expect, it } from 'vitest';
import { cycleAt, cycleEndOf, graceEndOf, latestGraceExpiredCycle, latestReportableCycle, reportOpensAt } from '../src/index.js';

const T = { openedAt: 1_000_000n, cycleMs: 60_000n, graceMs: 10_000n, settleWindowMs: 5_000n };

describe('cycle arithmetic (rules.rs)', () => {
  it('places instants in cycles like current_cycle', () => {
    expect(cycleAt(T, 0n)).toBe(0n);
    expect(cycleAt(T, T.openedAt)).toBe(0n);
    expect(cycleAt(T, T.openedAt + 59_999n)).toBe(0n);
    expect(cycleAt(T, T.openedAt + 60_000n)).toBe(1n);
    expect(cycleEndOf(T, 0n)).toBe(T.openedAt + 60_000n);
    expect(cycleEndOf(T, 2n)).toBe(T.openedAt + 180_000n);
    expect(graceEndOf(T, 0n)).toBe(T.openedAt + 70_000n);
    expect(reportOpensAt(T, 0n)).toBe(T.openedAt + 75_000n);
    expect(() => cycleAt({ openedAt: 0n, cycleMs: 0n }, 1n)).toThrow();
  });

  it('finds the latest cycle whose grace has passed (strictly after end + grace)', () => {
    const graceEnd0 = graceEndOf(T, 0n);
    expect(latestGraceExpiredCycle(T, graceEnd0 - 1n)).toBeNull();
    expect(latestGraceExpiredCycle(T, graceEnd0)).toBeNull();
    expect(latestGraceExpiredCycle(T, graceEnd0 + 1n)).toBe(0n);
    expect(latestGraceExpiredCycle(T, graceEndOf(T, 1n))).toBe(0n);
    expect(latestGraceExpiredCycle(T, graceEndOf(T, 1n) + 1n)).toBe(1n);
    expect(latestGraceExpiredCycle(T, 0n)).toBeNull();
  });

  it('finds the latest reportable cycle: just before, at and after the window opens', () => {
    const open0 = reportOpensAt(T, 0n);
    expect(latestReportableCycle(T, open0 - 1n)).toBeNull();
    expect(latestReportableCycle(T, open0)).toBe(0);
    expect(latestReportableCycle(T, open0 + 1n)).toBe(0);
    const open1 = reportOpensAt(T, 1n);
    expect(latestReportableCycle(T, open1 - 1n)).toBe(0);
    expect(latestReportableCycle(T, open1)).toBe(1);
    expect(latestReportableCycle(T, 0n)).toBeNull();
  });

  it('caps a reportable cycle at u32::MAX', () => {
    expect(latestReportableCycle({ openedAt: 0n, cycleMs: 1n, graceMs: 0n, settleWindowMs: 0n }, 1n << 40n)).toBe(0xffff_ffff);
  });
});
