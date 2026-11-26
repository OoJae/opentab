/**
 * Runs a verify command's items (one report each) a few at a time within one time limit, counted
 * from the command's start. `verify demo` and `verify agents` share it.
 *
 * - An item that throws becomes a failed report with the error.
 * - "not checked": an item not started by the deadline; an item whose read ran out of time, or that
 *   threw at or after the deadline (its reads end there and throw: it was not checked, rather than
 *   failed); and an item still running {@link DEADLINE_GRACE_MS} after the deadline, which is
 *   abandoned (something in it ignored the deadline). So the pool returns by the deadline plus that
 *   grace, whatever an item waits on.
 */
import { errorReport, type Report } from '../report.js';
import { DEADLINE_GRACE_MS, settleBy } from './deadline.js';

export interface PoolTask {
  readonly subject: string;
  readonly run: () => Promise<Report>;
}

export interface PoolOptions {
  readonly concurrency: number;
  /** The budget, ms, from `startedAt`. */
  readonly deadlineMs: number;
  readonly startedAt: number;
  readonly now: () => number;
  /** How long after the deadline an item still running is abandoned. Default {@link DEADLINE_GRACE_MS}. */
  readonly graceMs?: number;
}

export interface PoolResult {
  /** In task order. */
  readonly results: readonly Report[];
  /** Items not checked because the time ran out (see the module comment). */
  readonly timedOut: number;
}

const ABANDON = Symbol('abandon');

/**
 * Whether `err` is a read that ran out of time: registry's ReadRetryExhaustedError (`outOfTime`),
 * or the CLI's `node_unavailable` that wraps it as its cause. Such an item was not checked; nothing
 * it read disproved anything. (Duck-typed: this module stays browser-safe.)
 */
function ranOutOfTime(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 3 && typeof e === 'object' && e !== null; depth++) {
    if ((e as { outOfTime?: unknown }).outOfTime === true) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The detail of a command's "checked in under N s" check: the time it took and, when items were not
 * checked in time, how many and what to do (`what` names an item: `item`, `agent`): run it again, or
 * double the time limit (the CLI takes up to 3600 s).
 */
export function timeDetail(elapsedMs: number, timedOut: number, what: string, deadlineMs: number): string {
  const took = `${(elapsedMs / 1000).toFixed(1)} s`;
  if (timedOut === 0) return took;
  const more = Math.min(3600, Math.ceil((2 * deadlineMs) / 1000));
  return `${took}; ${timedOut} ${what}${timedOut === 1 ? '' : 's'} not checked in time: the node or a host was slow; run it again, or allow more time with --timeout ${more}`;
}

export async function runPool(tasks: readonly PoolTask[], opts: PoolOptions): Promise<PoolResult> {
  const limit = `the ${opts.deadlineMs / 1000} s limit`;
  const deadlineAt = opts.startedAt + opts.deadlineMs;
  const results: (Report | undefined)[] = tasks.map(() => undefined);
  const notChecked = new Set<number>();
  let next = 0;
  let abandoned = false;
  const settle = (i: number, report: Report, timedOut: boolean): void => {
    // An abandoned item's late report is dropped: the report already says it was not checked.
    if (abandoned) return;
    results[i] = report;
    if (timedOut) notChecked.add(i);
  };
  const worker = async (): Promise<void> => {
    while (!abandoned) {
      const i = next++;
      const task = tasks[i];
      if (task === undefined) return;
      if (opts.now() > deadlineAt) {
        settle(i, errorReport(task.subject, `not checked: over ${limit}`), true);
        continue;
      }
      try {
        settle(i, await task.run(), false);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (ranOutOfTime(err)) settle(i, errorReport(task.subject, `not checked: ${message}`), true);
        else if (opts.now() >= deadlineAt) settle(i, errorReport(task.subject, `not checked: out of time at ${limit} (${message})`), true);
        else settle(i, errorReport(task.subject, message), false);
      }
    }
  };
  const all = Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, tasks.length)) }, worker));
  try {
    await settleBy(all, deadlineAt + (opts.graceMs ?? DEADLINE_GRACE_MS), opts.now, () => ABANDON);
  } catch (e) {
    if (e !== ABANDON) throw e;
    abandoned = true;
    tasks.forEach((task, i) => {
      if (results[i] !== undefined) return;
      notChecked.add(i);
      results[i] = errorReport(task.subject, i < next ? `not checked: still running at ${limit}, abandoned` : `not checked: over ${limit}`);
    });
  }
  return { results: results as Report[], timedOut: notChecked.size };
}
