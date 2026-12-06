/**
 * A credit line's statement: its tabs, each tab's settlements, defaults, cures and close in chain
 * order, and its totals checked against the bureau's own figures. Pure, so the page and its tests
 * share it.
 *
 * Where the figures come from: the line's record (`GET /v1/bureau/lines/:lineId`) names its tabs
 * (its TabOpened events, and the tabs the `lineOf` view lists as open); each tab's record
 * (`GET /v1/bureau/tabs/:tabId`) gives the tab's events and its `tabOf` view, whose `settledTotal`
 * is the bureau's own running sum of what the tab has settled. A tab reconciles when the amounts of
 * its TabSettled events add up to that total exactly. The indexer returns a record's latest 500
 * events, so a line record without its LineOpened may not name every tab, and a tab record without
 * its TabOpened may not list every settlement.
 *
 * A `DefaultCured` in the same transaction as one of the tab's settlements is a cure by payment
 * (`settleTab`); any other is the bureau admin's `resolveDefault` after a human review, which logs
 * no settlement (contracts/tab_bureau/src/contract.rs).
 */
import type { BureauEvent, LineRecord, TabRecord } from '../api/indexer.js';
import { ccdInputValue, formatCcd } from './format.js';

const DECIMAL = /^(0|[1-9][0-9]*)$/;

/** One settlement: a TabSettled event of the tab. */
export interface Settlement {
  readonly lineId: string;
  readonly tabId: string;
  readonly sellerToken: string;
  /** The cycle the close voucher names; `?` when the event does not carry a decimal one. */
  readonly cycle: string;
  /** microCCD forwarded to the seller in the transaction; null when the event does not carry it. */
  readonly amount: bigint | null;
  readonly onTime: boolean;
  /** The seller acknowledged the close. */
  readonly acked: boolean;
  /** Calls the close voucher proved; null when the event does not carry it. */
  readonly calls: string | null;
  readonly txHash: string;
  readonly blockHeight: string;
  /** Block time (ISO). */
  readonly at: string;
}

/** A row of a tab's statement. */
export type TabEntry =
  | { readonly kind: 'settled'; readonly settlement: Settlement }
  | { readonly kind: 'defaultReported' | 'cured' | 'resolved' | 'closed'; readonly event: BureauEvent };

export interface TabStatement {
  readonly view: TabRecord['view'];
  /** The openTab transaction; null when the record does not reach back to it. */
  readonly openTx: string | null;
  readonly entries: readonly TabEntry[];
  readonly settlements: readonly Settlement[];
  /** The sum of the settlements' amounts; null when one of them does not carry its amount. */
  readonly listedTotal: bigint | null;
  /** The bureau's settled total (`tabOf`). */
  readonly bureauTotal: bigint;
  /** The record's events reach back to the tab's TabOpened. */
  readonly complete: boolean;
  /** The settlements listed add up to the bureau's settled total. */
  readonly matches: boolean;
}

function decimal(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && DECIMAL.test(value) ? value : null;
}

function settlementOf(view: TabRecord['view'], e: BureauEvent): Settlement {
  const amount = decimal(e.data['amountMicroCcd']);
  return {
    lineId: view.lineId,
    tabId: view.tabId,
    sellerToken: view.sellerToken,
    cycle: decimal(e.data['cycle']) ?? '?',
    amount: amount === null ? null : BigInt(amount),
    onTime: e.data['onTime'] === 'true',
    acked: e.data['acked'] === 'true',
    calls: decimal(e.data['calls']),
    txHash: e.txHash,
    blockHeight: e.blockHeight,
    at: e.at,
  };
}

/** A tab's statement from its indexer record. */
export function tabStatement(record: TabRecord): TabStatement {
  const { view, events } = record;
  const settlementTxs = new Set(events.filter((e) => e.kind === 'TabSettled').map((e) => e.txHash));
  const entries: TabEntry[] = [];
  for (const event of events) {
    if (event.kind === 'TabSettled') entries.push({ kind: 'settled', settlement: settlementOf(view, event) });
    else if (event.kind === 'DefaultReported') entries.push({ kind: 'defaultReported', event });
    else if (event.kind === 'DefaultCured') entries.push({ kind: settlementTxs.has(event.txHash) ? 'cured' : 'resolved', event });
    else if (event.kind === 'TabClosed') entries.push({ kind: 'closed', event });
  }
  const settlements = entries.flatMap((e) => (e.kind === 'settled' ? [e.settlement] : []));
  const listedTotal = settlements.every((s) => s.amount !== null) ? settlements.reduce((sum, s) => sum + (s.amount ?? 0n), 0n) : null;
  const bureauTotal = BigInt(view.settledTotal);
  return {
    view,
    openTx: events.find((e) => e.kind === 'TabOpened')?.txHash ?? null,
    entries,
    settlements,
    listedTotal,
    bureauTotal,
    complete: events.some((e) => e.kind === 'TabOpened'),
    matches: listedTotal !== null && listedTotal === bureauTotal,
  };
}

/** The tabs a line record names (its TabOpened events and the view's open tabs), in id order. */
export function lineTabIds(line: LineRecord): string[] {
  const ids = new Set<string>(line.view.openTabs);
  for (const e of line.events) {
    const id = decimal(e.data['tabId']);
    if (e.kind === 'TabOpened' && id !== null) ids.add(id);
  }
  return [...ids].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
}

/** The line record's events reach back to its LineOpened, so they name every tab it opened. */
export function lineComplete(line: LineRecord): boolean {
  return line.events.some((e) => e.kind === 'LineOpened');
}

export interface StatementTotals {
  readonly settlements: number;
  /** On time and acknowledged by the seller: what the standing record's `onTimeCycles` counts. */
  readonly onTime: number;
  /**
   * On time without the seller's acknowledgement (settled with an empty `ack_sig`): the standing
   * record counts these apart (`onTimeUnackedCycles`), and they never step a line's cap.
   */
  readonly onTimeUnacked: number;
  readonly late: number;
  readonly defaults: number;
  /** The sum of every settlement listed; null when one does not carry its amount. */
  readonly listed: bigint | null;
  /** The sum of the tabs' settled totals (`tabOf`). */
  readonly bureau: bigint;
}

export function statementTotals(tabs: readonly TabStatement[]): StatementTotals {
  const settlements = tabs.flatMap((t) => t.settlements);
  return {
    settlements: settlements.length,
    onTime: settlements.filter((s) => s.onTime && s.acked).length,
    onTimeUnacked: settlements.filter((s) => s.onTime && !s.acked).length,
    late: settlements.filter((s) => !s.onTime).length,
    defaults: tabs.reduce((n, t) => n + t.entries.filter((e) => e.kind === 'defaultReported').length, 0),
    listed: tabs.every((t) => t.listedTotal !== null) ? tabs.reduce((sum, t) => sum + (t.listedTotal ?? 0n), 0n) : null,
    bureau: tabs.reduce((sum, t) => sum + t.bureauTotal, 0n),
  };
}

/**
 * `17 (16 on time, 1 late)`. On-time settlements the seller did not acknowledge are counted apart,
 * as the standing record counts them, so the three figures add up to the settlements.
 */
export function settlementCounts(t: StatementTotals): string {
  const unacked = t.onTimeUnacked === 0 ? '' : `${t.onTimeUnacked} on time without the seller’s acknowledgement, `;
  return `${t.settlements} (${t.onTime} on time, ${unacked}${t.late} late)`;
}

/**
 * Whether the statement's totals match the bureau's: every tab the line names was read, and each
 * tab's settlements add up to its settled total. `problems` says what stops the check, in words.
 */
export function reconcile(input: {
  readonly lineComplete: boolean;
  readonly tabs: readonly TabStatement[];
  /** Tabs the line names whose record could not be read, or belongs to another line. */
  readonly unread: readonly string[];
}): { readonly ok: boolean; readonly problems: readonly string[] } {
  const problems: string[] = [];
  if (!input.lineComplete) problems.push('the indexer returned only the line’s latest events, so tabs opened before them are not listed');
  for (const id of input.unread) problems.push(`tab ${id} could not be read`);
  for (const t of input.tabs) {
    if (t.listedTotal === null) problems.push(`a settlement of tab ${t.view.tabId} does not say its amount`);
    else if (!t.matches) problems.push(`the settlements listed for tab ${t.view.tabId} add up to ${formatCcd(t.listedTotal)}; the bureau’s settled total is ${formatCcd(t.bureauTotal)}`);
  }
  return { ok: problems.length === 0, problems };
}

/**
 * The CSV columns, one row per settlement. `amount_ccd` is exact (up to six decimals); `block_time`
 * is ISO UTC; `acked` says whether the seller acknowledged the close (an on-time settlement without
 * it is not an on-time cycle of the standing record); `calls` is what the close voucher proved, the
 * figure the indexer's per-call ledger divides by (empty when the event does not carry it). The last
 * two were added after the first eight, so a reader of those keeps its columns.
 */
export const CSV_COLUMNS = ['line', 'tab', 'seller', 'cycle', 'amount_ccd', 'on_time', 'tx_hash', 'block_time', 'acked', 'calls'] as const;

function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** RFC 4180 CSV (CRLF line ends) of the settlements, in chain order. */
export function statementCsv(settlements: readonly Settlement[]): string {
  const ordered = [...settlements].sort((a, b) => {
    const ha = BigInt(a.blockHeight);
    const hb = BigInt(b.blockHeight);
    return ha < hb ? -1 : ha > hb ? 1 : 0;
  });
  const rows = ordered.map((s) =>
    [
      s.lineId,
      s.tabId,
      s.sellerToken,
      s.cycle,
      s.amount === null ? '' : ccdInputValue(s.amount),
      s.onTime ? 'true' : 'false',
      s.txHash,
      s.at,
      s.acked ? 'true' : 'false',
      s.calls ?? '',
    ]
      .map(csvField)
      .join(','),
  );
  return `${[CSV_COLUMNS.join(','), ...rows].join('\r\n')}\r\n`;
}
