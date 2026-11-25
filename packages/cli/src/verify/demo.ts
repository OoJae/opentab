/**
 * `opentab verify demo`: re-checks a whole evidence bundle from public chain data (every
 * transaction, line, tab, settlement and receipt log) with bounded concurrency and a time limit
 * (60 s by default, counted from the command's start), and reports how long it took and how many
 * node reads were retried after a transient error.
 */
import { contractAddressEqual, parseContractAddress } from '@opentab/codec';
import type { EvidenceBundle } from '../bundle.js';
import { errorReport, type Report, ReportBuilder } from '../report.js';
import type { VerifyContext } from './common.js';
import { verifyLine } from './line.js';
import { verifyReceipts } from './receipts.js';
import { verifyTab } from './tab.js';
import { verifyTx } from './tx.js';

export interface DemoOptions {
  /** Checks in flight at once. Default 8. */
  readonly concurrency?: number;
  /** Whole-bundle budget, ms. Default 60 000. */
  readonly deadlineMs?: number;
  /** When the budget started (the command's start). Default: now. */
  readonly startedAt?: number;
  readonly now?: () => number;
}

interface Task {
  readonly subject: string;
  readonly run: () => Promise<Report>;
}

export async function verifyDemo(ctx: VerifyContext, bundle: EvidenceBundle, opts: DemoOptions = {}): Promise<Report> {
  const now = opts.now ?? Date.now;
  const deadlineMs = opts.deadlineMs ?? 60_000;
  const started = opts.startedAt ?? now();
  const rb = new ReportBuilder(`evidence bundle ${bundle.run.id}${bundle.run.label === undefined ? '' : ` (${bundle.run.label})`}`);
  rb.check('bundle names this bureau', contractAddressEqual(parseContractAddress(bundle.bureau), ctx.bureau), bundle.bureau);
  rb.fact('generated', bundle.generatedAt);
  if (bundle.run.ci === true) rb.fact('run', 'CI run (flagged CI attestor; excluded from metrics)');

  const tasks: Task[] = [
    ...bundle.transactions.map((t) => ({ subject: `tx ${t.hash}`, run: () => verifyTx(ctx, t.hash, t) })),
    ...bundle.lines.map((l) => ({ subject: `line ${l.lineId}`, run: () => verifyLine(ctx, BigInt(l.lineId), l.openTx) })),
    ...bundle.tabs.map((t) => ({ subject: `tab ${t.tabId}`, run: () => verifyTab(ctx, BigInt(t.tabId), t.openTx, t.settlements) })),
    ...bundle.receipts.map((r) => ({ subject: `receipts of tab ${r.tabId}`, run: () => verifyReceipts(r, ctx, ctx.genesis) })),
  ];
  const results: Report[] = new Array<Report>(tasks.length);
  let next = 0;
  let timedOut = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const task = tasks[i];
      if (task === undefined) return;
      if (now() - started > deadlineMs) {
        timedOut++;
        results[i] = errorReport(task.subject, `not checked: over the ${deadlineMs / 1000} s limit`);
        continue;
      }
      try {
        results[i] = await task.run();
      } catch (err) {
        results[i] = errorReport(task.subject, err instanceof Error ? err.message : String(err));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 8, tasks.length)) }, worker));
  for (const r of results) rb.child(r);
  const elapsed = now() - started;
  rb.check('bundle has something to check', tasks.length > 0, `${tasks.length} items`);
  // Under, not at: the node reads share the deadline, so a run that reached it had reads cut there.
  rb.check(`checked in under ${deadlineMs / 1000} s`, timedOut === 0 && elapsed < deadlineMs, `${(elapsed / 1000).toFixed(1)} s`);
  rb.fact('passed', `${results.filter((r) => r.ok).length} of ${results.length}`);
  const retries = ctx.chain.retries?.() ?? 0;
  if (retries > 0) rb.fact('node reads retried', retries);
  return rb.build();
}
