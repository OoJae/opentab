/**
 * `cureLapse`: the STAGED cure. Lapse re-attaches to its Defaulted tab (resyncing every lane from
 * the seller's signed snapshot) and pays everything receipted with one sponsored settleTab
 * through @opentab/client. The bureau forwards the CCD to the seller's snapshot wallet; once
 * `settled_total` reaches `reported_total` the tab is Active again and `DefaultCured` is logged.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import type { LapseTabs } from './ports.js';
import { type LapseAgent, type Staged, staged, stagedLogger } from './staged.js';
import type { LapseStateStore } from './state.js';

export interface CureOptions {
  readonly agent: LapseAgent;
  readonly tabs: LapseTabs;
  readonly store: LapseStateStore;
  /** The tab to cure; default the one Lapse's state records. */
  readonly tabId?: bigint;
  readonly log?: Logger;
}

export type CureReport = Staged<
  | {
      readonly tabId: string;
      readonly cured: true;
      readonly txHash: string;
      readonly amountMicroCcd: string;
      readonly cycle: number;
      readonly acked: boolean;
      readonly statusBefore: 'Defaulted';
      readonly statusAfter: string;
      readonly reportedMicroCcd: string;
      readonly settledMicroCcd: string;
    }
  | {
      readonly tabId: string | null;
      readonly cured: false;
      readonly reason: 'no_tab' | 'not_defaulted' | 'nothing_due' | 'still_short';
      readonly status: string | null;
      readonly txHash: string | null;
      readonly reportedMicroCcd: string | null;
      readonly settledMicroCcd: string | null;
    }
>;

/** Cures the Defaulted tab with one settleTab. Errors from the client or chain propagate. */
export async function cureLapse(o: CureOptions): Promise<CureReport> {
  const log = stagedLogger(o.log ?? silentLogger, o.agent);
  const state = await o.store.load();
  const tabId = o.tabId ?? (state.tabId === null ? null : BigInt(state.tabId));
  if (tabId === null) {
    return staged(o.agent, { tabId: null, cured: false, reason: 'no_tab', status: null, txHash: null, reportedMicroCcd: null, settledMicroCcd: null });
  }
  const tab = await o.tabs.attach(tabId);
  const before = await tab.refresh();
  const refusal = (reason: 'not_defaulted' | 'nothing_due' | 'still_short', status: string, txHash: string | null, settled: bigint) =>
    staged(o.agent, { tabId: tabId.toString(), cured: false as const, reason, status, txHash, reportedMicroCcd: before.reportedTotal.toString(), settledMicroCcd: settled.toString() });
  if (before.status !== 'Defaulted') {
    log('warn', 'the tab is not Defaulted; nothing to cure', { tabId: tabId.toString(), status: before.status });
    return refusal('not_defaulted', before.status, null, before.settledTotal);
  }
  log('info', 'curing the defaulted tab with one settleTab', { tabId: tabId.toString(), reportedMicroCcd: before.reportedTotal.toString() });
  const settlement = await tab.settle({ through: 'current' });
  if (settlement === null) return refusal('nothing_due', before.status, null, before.settledTotal);
  const after = await tab.refresh();
  // The drill is over once a cure is sent: `tripped` too, so a later `run` with the same DRILL_ID
  // re-attaches and pays nothing, even when the drill stopped before its switch tripped.
  if (state.tabId === tabId.toString()) await o.store.save({ ...state, tripped: true, cureTx: settlement.txHash });
  if (after.status === 'Defaulted' || after.settledTotal < after.reportedTotal) {
    log('error', 'settled, but less than the reported total', { tabId: tabId.toString(), txHash: settlement.txHash });
    return refusal('still_short', after.status, settlement.txHash, after.settledTotal);
  }
  log('info', 'tab cured', { tabId: tabId.toString(), txHash: settlement.txHash, amountMicroCcd: settlement.amount.toString() });
  return staged(o.agent, {
    tabId: tabId.toString(),
    cured: true,
    txHash: settlement.txHash,
    amountMicroCcd: settlement.amount.toString(),
    cycle: settlement.cycle,
    acked: settlement.acked,
    statusBefore: 'Defaulted',
    statusAfter: after.status,
    reportedMicroCcd: after.reportedTotal.toString(),
    settledMicroCcd: after.settledTotal.toString(),
  });
}
