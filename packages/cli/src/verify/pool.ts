/**
 * Runs a verify command's items (one report each) a few at a time within one time limit, counted
 * from the command's start. An item that throws becomes a failed report with the error; an item not
 * started by the deadline is reported "not checked". `verify demo` and `verify agents` share it.
 */
import { errorReport, type Report } from '../report.js';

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
}

export interface PoolResult {
  /** In task order. */
  readonly results: readonly Report[];
  /** Tasks not started because the budget was spent. */
  readonly timedOut: number;
}

export async function runPool(tasks: readonly PoolTask[], opts: PoolOptions): Promise<PoolResult> {
  const results: Report[] = new Array<Report>(tasks.length);
  let next = 0;
  let timedOut = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const task = tasks[i];
      if (task === undefined) return;
      if (opts.now() - opts.startedAt > opts.deadlineMs) {
        timedOut++;
        results[i] = errorReport(task.subject, `not checked: over the ${opts.deadlineMs / 1000} s limit`);
        continue;
      }
      try {
        results[i] = await task.run();
      } catch (err) {
        results[i] = errorReport(task.subject, err instanceof Error ? err.message : String(err));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency, tasks.length)) }, worker));
  return { results, timedOut };
}
