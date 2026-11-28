/**
 * `opentab verify demo`: re-checks a whole evidence bundle from public chain data (every
 * transaction, line, tab, settlement and receipt log) with bounded concurrency and a time limit
 * (60 s by default, counted from the command's start), and reports how long it took and how many
 * node reads were retried after a transient error. Reads that cannot change are made once per run
 * (memo.ts), and the tabs with the most settlements start first.
 */
import { contractAddressEqual, parseContractAddress } from '@opentab/codec';
import type { EvidenceBundle } from '../bundle.js';
import { type Report, ReportBuilder } from '../report.js';
import type { VerifyContext } from './common.js';
import { verifyLine } from './line.js';
import { memoizeChain } from './memo.js';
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

  // One run reads the same finalized transactions and block views many times (an openTab item runs
  // its tab's checks, a settleTab item its settlement's, a tab item all its settlements'): read once.
  const run: VerifyContext = { ...ctx, chain: memoizeChain(ctx.chain) };
  const tasks: PoolTask[] = [
    ...bundle.transactions.map((t) => ({ subject: `tx ${t.hash}`, run: () => verifyTx(run, t.hash, t) })),
    ...bundle.lines.map((l) => ({ subject: `line ${l.lineId}`, run: () => verifyLine(run, BigInt(l.lineId), l.openTx) })),
    ...bundle.tabs.map((t) => ({ subject: `tab ${t.tabId}`, run: () => verifyTab(run, BigInt(t.tabId), t.openTx, t.settlements) })),
    ...bundle.receipts.map((r) => ({ subject: `receipts of tab ${r.tabId}`, run: () => verifyReceipts(r, run, run.genesis) })),
  ];
  // The longest items start first (a tab with the most settlements reads in rounds), so the pool
  // does not finish on one; the report keeps the bundle's order.
  const weight = (i: number): number => {
    const tab = i - bundle.transactions.length - bundle.lines.length;
    return tab >= 0 && tab < bundle.tabs.length ? 1 + (bundle.tabs[tab]?.settlements.length ?? 0) : 0;
  };
  const order = tasks.map((_, i) => i).sort((a, b) => weight(b) - weight(a) || a - b);
  const pooled = await runPool(
    order.map((i) => tasks[i]!),
    { concurrency: opts.concurrency ?? 8, deadlineMs, startedAt: started, now },
  );
  const results: Report[] = new Array<Report>(tasks.length);
  order.forEach((i, k) => {
    results[i] = pooled.results[k]!;
  });
  const timedOut = pooled.timedOut;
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
