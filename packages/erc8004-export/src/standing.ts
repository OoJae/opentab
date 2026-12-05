/**
 * Payment reliability, computed from `tab_bureau` events only.
 *
 * For buyer agent B, seller S and the window W = [from, to):
 *
 * - L(B): B's lines (`lineOf(ℓ).buyer_token = B`, which never changes once set);
 * - T(B,S): the tabs opened on a line in L(B) with seller S; T(B,*) the same for any seller;
 * - C: the cycles `(tab, cycle)` of tabs in T(B,S) whose first `TabSettled` (block order) has a
 *   block time in W;
 * - C_ok: the cycles in C whose first `TabSettled` has `on_time = 1` and `acked = 1`, the same
 *   per-cycle rule the contract uses for `on_time_cycles`;
 * - open defaults: tabs in T(B,*) with a `DefaultReported` not followed by a `DefaultCured`
 *   (as of `to`); defaults in the window: `DefaultReported` events for T(B,*) with a block time in W.
 *
 * A post is allowed only when |C| ≥ minCycles, floor(10000·|C_ok|/|C|) ≥ 9500, there is no open
 * default, no default in the window and no standing flag. Nothing here ever yields a value below
 * 95.00 % for posting: {@link StandingResult.value} is null unless the post is allowed.
 */
import type { BureauEvent } from '@opentab/codec';
import { DEFAULT_MIN_CYCLES, FULL_VALUE, MIN_VALUE } from './constants.js';

/** A tab_bureau event confirmed on the node, with where it was logged. */
export interface StandingEvent {
  readonly event: BureauEvent;
  readonly txHash: string;
  readonly blockHash: string;
  readonly blockHeight: bigint;
  /** Block slot time, ms. */
  readonly blockTime: bigint;
  /** Position among the bureau events of its transaction. */
  readonly index: number;
}

export interface StandingWindow {
  readonly fromMs: bigint;
  readonly toMs: bigint;
}

export interface StandingInput {
  readonly events: readonly StandingEvent[];
  readonly buyerLines: ReadonlySet<bigint>;
  readonly sellerToken: bigint;
  readonly window: StandingWindow;
  readonly minCycles?: number;
  /** A standing flag on any of the buyer's standing keys at the window's end (belt and braces). */
  readonly flagged?: boolean;
}

export interface Settlement {
  readonly tab: bigint;
  readonly cycle: number;
  readonly txHash: string;
  readonly blockHeight: bigint;
  readonly blockTime: bigint;
  readonly onTime: boolean;
  readonly acked: boolean;
}

export interface StandingResult {
  readonly settledCycles: number;
  readonly onTimeAckedCycles: number;
  readonly openDefaults: number;
  readonly defaultsInWindow: number;
  /** C in block order. */
  readonly settlements: readonly Settlement[];
  /** floor(10000·|C_ok|/|C|), for reports only; null with no cycles. */
  readonly share: number | null;
  readonly minCycles: number;
  readonly eligible: boolean;
  /** The value to post (≥ 9500), or null when no post is allowed. */
  readonly value: number | null;
  /** Why no post is allowed (empty when eligible). */
  readonly reasons: readonly string[];
}

export function checkMinCycles(n: number): number {
  if (!Number.isInteger(n) || n < 1 || n > 10_000) throw new RangeError(`minCycles must be an integer from 1 to 10000, got ${n}`);
  return n;
}

const order = (a: StandingEvent, b: StandingEvent): number =>
  a.blockHeight < b.blockHeight ? -1 : a.blockHeight > b.blockHeight ? 1 : a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : a.index - b.index;

/** "93.75%" for 9375. */
export const percent = (bp: number): string => `${Math.floor(bp / 100)}.${String(bp % 100).padStart(2, '0')}%`;

export function computeStanding(input: StandingInput): StandingResult {
  const minCycles = checkMinCycles(input.minCycles ?? DEFAULT_MIN_CYCLES);
  const { fromMs, toMs } = input.window;
  if (fromMs >= toMs) throw new RangeError('the window is empty');
  // Only what happened before the window's end counts; a block's events are ordered within it.
  const events = input.events.filter((e) => e.blockTime < toMs).sort(order);
  const tabsOfBuyer = new Set<bigint>();
  const tabsOfSeller = new Set<bigint>();
  for (const e of events) {
    if (e.event.type === 'TabOpened' && input.buyerLines.has(e.event.lineId)) {
      tabsOfBuyer.add(e.event.tabId);
      if (e.event.sellerToken === input.sellerToken) tabsOfSeller.add(e.event.tabId);
    }
  }
  const firstSettlement = new Map<string, Settlement>();
  const open = new Set<bigint>();
  let defaultsInWindow = 0;
  for (const e of events) {
    const ev = e.event;
    const inWindow = e.blockTime >= fromMs;
    if (ev.type === 'TabSettled' && tabsOfSeller.has(ev.tabId)) {
      const key = `${ev.tabId}:${ev.cycle}`;
      if (!firstSettlement.has(key)) {
        firstSettlement.set(key, { tab: ev.tabId, cycle: ev.cycle, txHash: e.txHash, blockHeight: e.blockHeight, blockTime: e.blockTime, onTime: ev.onTime, acked: ev.acked });
      }
    } else if (ev.type === 'DefaultReported' && tabsOfBuyer.has(ev.tabId)) {
      open.add(ev.tabId);
      if (inWindow) defaultsInWindow++;
    } else if (ev.type === 'DefaultCured' && tabsOfBuyer.has(ev.tabId)) {
      open.delete(ev.tabId);
    }
  }
  const settlements = [...firstSettlement.values()].filter((s) => s.blockTime >= fromMs);
  const ok = settlements.filter((s) => s.onTime && s.acked).length;
  const settled = settlements.length;
  const share = settled === 0 ? null : Math.floor((FULL_VALUE * ok) / settled);
  const reasons: string[] = [];
  if (settled < minCycles) reasons.push(`${settled} settled cycle${settled === 1 ? '' : 's'} in the window, fewer than ${minCycles}`);
  if (share !== null && share < MIN_VALUE) reasons.push(`${ok} of ${settled} cycles on time and acknowledged (${percent(share)}), below ${percent(MIN_VALUE)}`);
  if (open.size > 0) reasons.push(`${open.size} open default${open.size === 1 ? '' : 's'}`);
  if (defaultsInWindow > 0) reasons.push(`${defaultsInWindow} default${defaultsInWindow === 1 ? '' : 's'} reported in the window`);
  if (input.flagged === true) reasons.push('a standing flag is set');
  const eligible = reasons.length === 0 && share !== null && share >= MIN_VALUE;
  return {
    settledCycles: settled,
    onTimeAckedCycles: ok,
    openDefaults: open.size,
    defaultsInWindow,
    settlements,
    share,
    minCycles,
    eligible,
    value: eligible ? share : null,
    reasons,
  };
}
