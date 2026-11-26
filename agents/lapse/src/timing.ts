/**
 * The compressed drill cycle and its timeline. Lapse proposes the cycle length in the handshake;
 * the seller picks the grace period (tab-gate's responder) and the bureau snapshots its
 * `settle_window_ms` at `openTab`. The bounds below are the ones `tab_bureau` enforces.
 */
import type { TabView } from '@opentab/codec';

export interface DrillTiming {
  readonly cycleMs: bigint;
  readonly graceMs: bigint;
  readonly settleWindowMs: bigint;
}

/** 2 min cycle, 1 min grace, 1 min settle window: the fastest drill, but the deployment does not give it (below). */
export const COMPRESSED_DRILL: DrillTiming = Object.freeze({ cycleMs: 120_000n, graceMs: 60_000n, settleWindowMs: 60_000n });

/** `Config.settle_window_ms` of the deployed bureau `<13064,0>` (docs/deployments/testnet.json). */
export const DEPLOYED_SETTLE_WINDOW_MS = 600_000n;

/**
 * The timing a tab opened with `cycleMs` gets from the deployment: tab-gate's handshake responder
 * picks a tenth of the cycle as grace (no setting overrides it), and the bureau snapshots its
 * 10 min settle window at openTab. Shortening the window needs an admin `setParams`, which applies
 * to every tab opened afterwards (Scout's and the nightly's too), so the drill does not ask for it.
 */
export function deployedDrillTiming(cycleMs: bigint): DrillTiming {
  return { cycleMs, graceMs: cycleMs / 10n, settleWindowMs: DEPLOYED_SETTLE_WINDOW_MS };
}

/** `tab_bureau`: 1 min ≤ cycle_ms ≤ 366 days, grace_ms ≤ cycle_ms; 1 min ≤ settle_window_ms ≤ 7 days. */
export const MIN_CYCLE_MS = 60_000n;
export const MAX_CYCLE_MS = 366n * 86_400_000n;
export const MIN_SETTLE_WINDOW_MS = 60_000n;
export const MAX_SETTLE_WINDOW_MS = 7n * 86_400_000n;

/** The problems with `t`, empty when the bureau accepts it. */
export function timingProblems(t: DrillTiming): string[] {
  const out: string[] = [];
  if (t.cycleMs < MIN_CYCLE_MS || t.cycleMs > MAX_CYCLE_MS) out.push('cycleMs must be between 1 minute and 366 days');
  if (t.graceMs < 0n || t.graceMs > t.cycleMs) out.push('graceMs must be between 0 and cycleMs');
  if (t.settleWindowMs < MIN_SETTLE_WINDOW_MS || t.settleWindowMs > MAX_SETTLE_WINDOW_MS) out.push('settleWindowMs must be between 1 minute and 7 days');
  return out;
}

export type TabTiming = Pick<TabView, 'openedAt' | 'cycleMs' | 'graceMs' | 'settleWindowMs'>;

export interface DrillTimeline {
  /** ms since the epoch. */
  readonly openedAt: number;
  readonly cycleEndsAt: number;
  /** After this, the seller refuses calls with 403 past_due (unsettled receipts of the cycle). */
  readonly graceEndsAt: number;
  /** From this instant the seller can prove the default on chain (spec §3.7, check 3). */
  readonly reportOpensAt: number;
}

/** The timeline of `cycle` (default 0) of an opened tab. */
export function drillTimeline(tab: TabTiming, cycle = 0n): DrillTimeline {
  const end = tab.openedAt + (cycle + 1n) * tab.cycleMs;
  return {
    openedAt: Number(tab.openedAt),
    cycleEndsAt: Number(end),
    graceEndsAt: Number(end + tab.graceMs),
    reportOpensAt: Number(end + tab.graceMs + tab.settleWindowMs),
  };
}

/** Which of the drill's timings the opened tab does not have. */
export function timingMismatches(tab: TabTiming, drill: DrillTiming): string[] {
  const out: string[] = [];
  if (tab.cycleMs !== drill.cycleMs) out.push(`cycleMs is ${tab.cycleMs}, the drill expects ${drill.cycleMs}`);
  if (tab.graceMs !== drill.graceMs) out.push(`graceMs is ${tab.graceMs} (chosen by the seller), the drill expects ${drill.graceMs}`);
  if (tab.settleWindowMs !== drill.settleWindowMs) {
    out.push(`settleWindowMs is ${tab.settleWindowMs} (the bureau's setting at openTab), the drill expects ${drill.settleWindowMs}`);
  }
  return out;
}
