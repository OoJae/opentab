/**
 * `runLapse`: the STAGED skip-a-tab run. Lapse opens its drill's tab with Meter (or re-attaches to
 * it; a new `DRILL_ID` retires a finished drill first, see `drill.ts`), buys Meter data about its
 * own badge, one voucher per call, as the model plans, and stops paying at the switch: after
 * exactly `switchAfterCalls` paid calls it makes no further call and never settles. It also stops
 * when the seller refuses credit (402/403, e.g. `past_due` once the grace period has passed) or a
 * call fails. The seller's tab-gate then proves the default on chain once the report window opens,
 * from Lapse's own vouchers: each voucher states the cumulative of the receipts before it on its
 * lane, so the proof is what the last answered voucher of each lane acknowledges, and a lane needs
 * two answered (charged) calls before anything on it can be proven. Lapse-3 never runs: it only probes.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import type { TabView } from '@opentab/codec';
import { DrillError, planDrillStart, previousTabToRead } from './drill.js';
import { type Plan, type PlanModel, planPurchases, type PlannedStep, type PurchaseOutcome } from './planner.js';
import type { LaneStatus, LapseChain, LapseTab, LapseTabs } from './ports.js';
import { type MeterQuery, queryUrl } from './queries.js';
import { type LapseAgent, type Staged, staged, stagedLogger } from './staged.js';
import { type LapseStateStore, type PastDrill, PaymentSwitch } from './state.js';
import { type DrillTiming, drillTimeline, timingMismatches } from './timing.js';

export interface RunOptions {
  readonly agent: LapseAgent;
  /** Lapse's own CIS-8004 token (the subject of its purchases). */
  readonly agentToken: bigint;
  /** Meter's origin (from configuration). */
  readonly meterOrigin: string;
  readonly menu: readonly MeterQuery[];
  readonly tabs: LapseTabs;
  readonly store: LapseStateStore;
  /** `DRILL_ID`: a value other than the state's starts a new drill (see `drill.ts`); null keeps the state's. */
  readonly drillId?: string | null;
  /** Reads the previous drill's tab when `drillId` starts a new drill. */
  readonly chain?: Pick<LapseChain, 'tabOf'>;
  /** Paid calls before the switch trips (the demo uses about 120). */
  readonly switchAfterCalls: number;
  readonly drill: DrillTiming;
  /** Without a model the planner uses the menu order. */
  readonly model?: PlanModel;
  /** Steps planned per model call (default 20). */
  readonly planEvery?: number;
  /** Pause between calls (default 1000 ms). */
  readonly intervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: Logger;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export type StopReason = 'switch' | 'seller_refused' | 'error' | 'aborted';

/** How the run got its tab: a fresh one, its drill's tab after a restart, or a fresh one after retiring the previous drill's tab. */
export type RunStart = 'opened' | 'attached' | 'renewed';

export type RunReport = Staged<{
  /** The drill (`DRILL_ID`) this run belongs to; null before drill ids. */
  readonly drillId: string | null;
  readonly start: RunStart;
  /** The previous drill, retired by this run (`start: renewed` over a drill that had a tab). */
  readonly retired: PastDrill | null;
  readonly tabId: string;
  readonly switchAfterCalls: number;
  /** Paid calls started over all runs of this drill (never above `switchAfterCalls`). */
  readonly calls: number;
  /** This run: calls answered 2xx, and calls refused or failed. */
  readonly answered: number;
  readonly refused: number;
  readonly stoppedBy: StopReason;
  /** Lapse never settles in a run. */
  readonly settled: false;
  readonly receiptedMicroCcd: string;
  readonly settledMicroCcd: string;
  readonly outstandingMicroCcd: string;
  /**
   * What the seller can prove from the vouchers of this run's answered calls, as the contract counts
   * it ({@link provableFrom}, over the tab as read on chain at the end of the run), less what is
   * settled, and whether that is a default at all. Null when this run answered no call (a restart
   * after the switch tripped).
   */
  readonly evidence: { readonly provableMicroCcd: string; readonly defaultProvable: boolean } | null;
  readonly timeline: { readonly openedAt: string; readonly cycleEndsAt: string; readonly graceEndsAt: string; readonly reportOpensAt: string };
  readonly timingMismatches: readonly string[];
  readonly plans: { readonly model: number; readonly fallback: number };
}>;

const MAX_ANSWER_CHARS = 2048;
const iso = (ms: number): string => new Date(ms).toISOString();

async function openFresh(o: RunOptions, sw: PaymentSwitch, log: Logger, drillId: string | null): Promise<LapseTab> {
  const tab = await o.tabs.openTab();
  await sw.update({ tabId: tab.tabId.toString(), drillId });
  // The client opens at most at the room the line leaves for Meter: the limit can be under TAB_LIMIT_MICROCCD.
  log('info', 'tab opened with Meter', { tabId: tab.tabId.toString(), drillId, limitMicroCcd: tab.view.limit.toString() });
  return tab;
}

/** The drill's tab: opened, re-attached, or opened after retiring a finished drill. Throws {@link DrillError}. */
async function startTab(o: RunOptions, sw: PaymentSwitch, log: Logger): Promise<{ tab: LapseTab; start: RunStart; retired: PastDrill | null }> {
  const state = sw.state;
  const drillId = o.drillId ?? null;
  const readId = previousTabToRead(state, drillId);
  let previous: TabView | null | undefined;
  if (readId !== null) {
    if (o.chain === undefined) throw new RangeError('a new DRILL_ID needs the chain port to read the previous tab');
    previous = await o.chain.tabOf(readId);
  }
  const plan = planDrillStart(state, drillId, previous, (o.now ?? Date.now)());
  switch (plan.kind) {
    case 'refuse':
      log('error', `a new drill cannot start: ${plan.message}`, { code: plan.code, drillId, tabId: state.tabId });
      throw new DrillError(plan.code, plan.message);
    case 'attach':
      log('info', 'attaching to the existing tab', { tabId: plan.tabId.toString(), drillId: state.drillId });
      if (state.cureTx !== null) log('info', 'this drill is finished (cured): no call is made; set a new DRILL_ID to run another', { drillId: state.drillId });
      return { tab: await o.tabs.attach(plan.tabId), start: 'attached', retired: null };
    case 'renew':
      // Persisted before the tab is opened: a crash in between leaves a drill with no tab, which opens one.
      await sw.renew(drillId as string, plan.retired);
      if (plan.retired !== null) log('info', 'new drill: the previous one is retired and a fresh tab is opened', { drillId, retiredTabId: plan.retired.tabId });
      return { tab: await openFresh(o, sw, log, drillId), start: plan.retired === null ? 'opened' : 'renewed', retired: plan.retired };
    case 'open':
      return { tab: await openFresh(o, sw, log, drillId ?? state.drillId), start: 'opened', retired: null };
  }
}

/**
 * What a default report from this run's vouchers proves, less what is settled: the contract's proven
 * total (spec §3.7 reportDefault, check 6; @opentab/seller's `provenTotal`, which Lapse does not
 * depend on). Per lane, the larger of the cumulative recorded on chain and the one the lane's last
 * answered voucher acknowledged (the receipts before that call); summed over every lane, lanes this
 * run did not move included, and capped at settled + limit.
 */
export function provableFrom(tab: Pick<TabView, 'lanes' | 'settledTotal' | 'limit'>, acknowledged: ReadonlyMap<number, bigint>): bigint {
  const perLane = tab.lanes.map((l) => l.chargedCumulative);
  for (const [lane, acked] of acknowledged) {
    const recorded = perLane[lane];
    if (recorded !== undefined && acked > recorded) perLane[lane] = acked;
  }
  const total = perLane.reduce((a, b) => a + b, 0n);
  const cap = tab.settledTotal + tab.limit;
  const proven = total < cap ? total : cap;
  return proven > tab.settledTotal ? proven - tab.settledTotal : 0n;
}

/** The head a call moved its lane from (the lane whose seq advanced), or null when none did. */
function movedFrom(before: readonly LaneStatus[], after: readonly LaneStatus[]): LaneStatus | null {
  for (const a of after) {
    const b = before.find((l) => l.lane === a.lane) ?? { lane: a.lane, seq: 0n, cumulative: 0n };
    if (a.seq > b.seq) return b;
  }
  return null;
}

/** Runs Lapse until the switch trips (or the seller refuses). Never settles. */
export async function runLapse(o: RunOptions): Promise<RunReport> {
  if (o.menu.length === 0) throw new RangeError('the Meter menu is empty');
  const log = stagedLogger(o.log ?? silentLogger, o.agent);
  if (o.agent === 'Lapse-3') {
    // Lapse-3 is the owner's second agent: a run would open a tab on its line and default that one too.
    const message = 'Lapse-3 only probes (RUN_ON_START=probe): a run would open a tab on its line and default it';
    log('error', message, { code: 'probe_agent' });
    throw new DrillError('probe_agent', message);
  }
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const planEvery = o.planEvery ?? 20;
  const intervalMs = o.intervalMs ?? 1000;
  const sw = await PaymentSwitch.open(o.switchAfterCalls, o.store);
  const { tab, start, retired } = await startTab(o, sw, log);
  const mismatches = timingMismatches(tab.view, o.drill);
  if (mismatches.length > 0) log('warn', 'the tab does not have the drill timing', { mismatches });

  const byId = new Map(o.menu.map((q) => [q.id, q]));
  const history: PurchaseOutcome[] = [];
  const plans = { model: 0, fallback: 0 };
  let queue: PlannedStep[] = [];
  let lastAnswer: string | null = null;
  let answered = 0;
  let refused = 0;
  let stoppedBy: StopReason = 'switch';
  /** Per lane, the cumulative its last answered voucher acknowledged. */
  const acknowledged = new Map<number, bigint>();

  for (;;) {
    if (o.signal?.aborted === true) {
      stoppedBy = 'aborted';
      break;
    }
    if (sw.tripped) break;
    if (queue.length === 0) {
      const plan: Plan = await planPurchases(o.model, {
        agentToken: o.agentToken,
        menu: o.menu,
        history,
        lastAnswer,
        maxSteps: Math.min(planEvery, o.switchAfterCalls - sw.calls),
      });
      plans[plan.source] += 1;
      log('info', 'purchases planned', { source: plan.source, steps: plan.steps.length });
      queue = [...plan.steps];
    }
    const step = queue.shift() as PlannedStep;
    const query = byId.get(step.query) as MeterQuery;
    if (!(await sw.take())) break;
    const lanesBefore = tab.status().lanes;
    let res: Response;
    try {
      res = await tab.fetch(queryUrl(o.meterOrigin, query, o.agentToken));
    } catch (e) {
      refused += 1;
      stoppedBy = 'error';
      log('error', 'a paid call failed; stopping', { call: sw.calls, error: (e as { code?: unknown }).code ?? (e instanceof Error ? e.name : 'error') });
      break;
    }
    const body = await res.text().catch(() => '');
    history.push({ query: query.id, status: res.status, bytes: body.length });
    if (res.ok) {
      answered += 1;
      const from = movedFrom(lanesBefore, tab.status().lanes);
      if (from !== null) acknowledged.set(from.lane, from.cumulative);
      lastAnswer = body.slice(0, MAX_ANSWER_CHARS);
      log('info', 'paid call answered', { call: sw.calls, query: query.id, why: step.why });
    } else {
      refused += 1;
      log('warn', 'paid call refused', { call: sw.calls, query: query.id, status: res.status });
      if (res.status === 402 || res.status === 403) {
        stoppedBy = 'seller_refused';
        break;
      }
    }
    if (!sw.tripped) await sleep(intervalMs);
  }

  if (stoppedBy === 'switch') {
    await sw.take();
    log('info', 'payment switch tripped: no further calls, and this tab is never settled', { calls: sw.calls, limit: sw.limit });
  }
  const status = tab.status();
  const t = drillTimeline(tab.view);
  let provable: bigint | null = null;
  if (answered > 0) {
    // The proof counts every lane as recorded on chain, so read the tab now (its view at open otherwise).
    let view = tab.view;
    try {
      view = await tab.refresh();
    } catch (e) {
      log('warn', 'the tab could not be read again; the provable amount uses its view at open', { error: (e as { code?: unknown }).code ?? (e instanceof Error ? e.name : 'error') });
    }
    provable = provableFrom(view, acknowledged);
  }
  if (provable === 0n) {
    log('error', 'the seller cannot prove a default from this run: a voucher acknowledges only the receipts before it, so a lane needs two charged calls', {
      tabId: tab.tabId.toString(),
      answered,
    });
  }
  return staged(o.agent, {
    drillId: sw.state.drillId,
    start,
    retired,
    tabId: tab.tabId.toString(),
    switchAfterCalls: o.switchAfterCalls,
    calls: sw.calls,
    answered,
    refused,
    stoppedBy,
    settled: false,
    receiptedMicroCcd: status.receiptedTotal.toString(),
    settledMicroCcd: status.settledTotal.toString(),
    outstandingMicroCcd: status.outstanding.toString(),
    evidence: provable === null ? null : { provableMicroCcd: provable.toString(), defaultProvable: provable > 0n },
    timeline: { openedAt: iso(t.openedAt), cycleEndsAt: iso(t.cycleEndsAt), graceEndsAt: iso(t.graceEndsAt), reportOpensAt: iso(t.reportOpensAt) },
    timingMismatches: mismatches,
    plans,
  });
}
