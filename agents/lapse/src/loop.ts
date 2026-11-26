/**
 * `runLapse`: the STAGED skip-a-tab run. Lapse opens (or re-attaches to) its tab with Meter, buys
 * Meter data about its own badge, one voucher per call, as the model plans, and stops paying at
 * the switch: after exactly `switchAfterCalls` paid calls it makes no further call and never
 * settles. It also stops when the seller refuses credit (402/403, e.g. `past_due` once the grace
 * period has passed) or a call fails. The seller's tab-gate then proves the default on chain once
 * the report window opens.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import { type Plan, type PlanModel, planPurchases, type PlannedStep, type PurchaseOutcome } from './planner.js';
import type { LapseTab, LapseTabs } from './ports.js';
import { type MeterQuery, queryUrl } from './queries.js';
import { type LapseAgent, type Staged, staged, stagedLogger } from './staged.js';
import { type LapseStateStore, PaymentSwitch } from './state.js';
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
}

export type StopReason = 'switch' | 'seller_refused' | 'error' | 'aborted';

export type RunReport = Staged<{
  readonly tabId: string;
  readonly switchAfterCalls: number;
  /** Paid calls started over all runs (never above `switchAfterCalls`). */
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
  readonly timeline: { readonly openedAt: string; readonly cycleEndsAt: string; readonly graceEndsAt: string; readonly reportOpensAt: string };
  readonly timingMismatches: readonly string[];
  readonly plans: { readonly model: number; readonly fallback: number };
}>;

const MAX_ANSWER_CHARS = 2048;
const iso = (ms: number): string => new Date(ms).toISOString();

async function openOrAttach(o: RunOptions, sw: PaymentSwitch, log: Logger): Promise<LapseTab> {
  const known = sw.state.tabId;
  if (known !== null) {
    log('info', 'attaching to the existing tab', { tabId: known });
    return o.tabs.attach(BigInt(known));
  }
  const tab = await o.tabs.openTab();
  await sw.update({ tabId: tab.tabId.toString() });
  // The client opens at most at the room the line leaves for Meter: the limit can be under TAB_LIMIT_MICROCCD.
  log('info', 'tab opened with Meter', { tabId: tab.tabId.toString(), limitMicroCcd: tab.view.limit.toString() });
  return tab;
}

/** Runs Lapse until the switch trips (or the seller refuses). Never settles. */
export async function runLapse(o: RunOptions): Promise<RunReport> {
  if (o.menu.length === 0) throw new RangeError('the Meter menu is empty');
  const log = stagedLogger(o.log ?? silentLogger, o.agent);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const planEvery = o.planEvery ?? 20;
  const intervalMs = o.intervalMs ?? 1000;
  const sw = await PaymentSwitch.open(o.switchAfterCalls, o.store);
  const tab = await openOrAttach(o, sw, log);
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
  return staged(o.agent, {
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
    timeline: { openedAt: iso(t.openedAt), cycleEndsAt: iso(t.cycleEndsAt), graceEndsAt: iso(t.graceEndsAt), reportOpensAt: iso(t.reportOpensAt) },
    timingMismatches: mismatches,
    plans,
  });
}
