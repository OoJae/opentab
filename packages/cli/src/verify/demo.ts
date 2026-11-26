/**
 * `opentab verify demo`: re-checks a whole evidence bundle from public chain data (every
 * transaction, line, tab, settlement and receipt log) with bounded concurrency and a time limit
 * (60 s by default, counted from the command's start), and reports how long it took and how many
 * node reads were retried after a transient error.
 */
import { contractAddressEqual, parseContractAddress } from '@opentab/codec';
import type { EvidenceBundle } from '../bundle.js';
import { type Report, ReportBuilder } from '../report.js';
import type { VerifyContext } from './common.js';
import { verifyLine } from './line.js';
import { NOT_CHECKED_FACT, type PoolTask, runPool, timeDetail } from './pool.js';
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

export async function verifyDemo(ctx: VerifyContext, bundle: EvidenceBundle, opts: DemoOptions = {}): Promise<Report> {
  const now = opts.now ?? Date.now;
  const deadlineMs = opts.deadlineMs ?? 60_000;
  const started = opts.startedAt ?? now();
  const rb = new ReportBuilder(`evidence bundle ${bundle.run.id}${bundle.run.label === undefined ? '' : ` (${bundle.run.label})`}`);
  rb.check('bundle names this bureau', contractAddressEqual(parseContractAddress(bundle.bureau), ctx.bureau), bundle.bureau);
  rb.fact('generated', bundle.generatedAt);
  if (bundle.run.ci === true) rb.fact('run', 'CI run (flagged CI attestor; its lines are left out of the usage metrics)');
  // A partial record lists what went out before its run stopped. Every item is still checked below,
  // but a record of a run that did not finish never passes as one.
  const partial = bundle.run.partial;
  if (partial !== undefined) {
    rb.check('run finished (not a partial record)', false, `partial record: the run stopped in ${partial.stoppedIn}: ${partial.reason}`);
  }

  const tasks: PoolTask[] = [
    ...bundle.transactions.map((t) => ({ subject: `tx ${t.hash}`, run: () => verifyTx(ctx, t.hash, t) })),
    ...bundle.lines.map((l) => ({ subject: `line ${l.lineId}`, run: () => verifyLine(ctx, BigInt(l.lineId), l.openTx) })),
    ...bundle.tabs.map((t) => ({ subject: `tab ${t.tabId}`, run: () => verifyTab(ctx, BigInt(t.tabId), t.openTx, t.settlements) })),
    ...bundle.receipts.map((r) => ({ subject: `receipts of tab ${r.tabId}`, run: () => verifyReceipts(r, ctx, ctx.genesis) })),
  ];
  const { results, timedOut } = await runPool(tasks, { concurrency: opts.concurrency ?? 8, deadlineMs, startedAt: started, now });
  for (const r of results) rb.child(r);
  const elapsed = now() - started;
  rb.check('bundle has something to check', tasks.length > 0, `${tasks.length} items`);
  // Under, not at: the node reads share the deadline, so a run that reached it had reads cut there.
  rb.check(`checked in under ${deadlineMs / 1000} s`, timedOut === 0 && elapsed < deadlineMs, timeDetail(elapsed, timedOut, 'item', deadlineMs));
  rb.fact('passed', `${results.filter((r) => r.ok).length} of ${results.length}`);
  if (timedOut > 0) rb.fact(NOT_CHECKED_FACT, `${timedOut} of ${results.length}`);
  const retries = ctx.chain.retries?.() ?? 0;
  if (retries > 0) rb.fact('node reads retried', retries);
  return rb.build();
}
