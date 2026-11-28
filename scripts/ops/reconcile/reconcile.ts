/**
 * The € reconcile's pure part: from what the node said about each transaction, the tabs and the
 * lines, recompute the three ledger lines the dashboard shows (services/indexer/src/metrics/summary.ts
 * `ledger`) and the "N× lower" ratio, and compare them with the dashboard's figures.
 *
 * - exact: the mean whole fee (sender's share + sponsor's share) in microEUR of the sponsored
 *   transfers the ledger lists; each must be a CCD or token transfer a team sponsor paid for.
 * - steadyStateTab: Σ fee / Σ calls over the settlements that are not their tab's first, proved
 *   calls > 0 and sit on a line opened without the CI flag.
 * - firstCycleAllIn: for each tab whose first settlement proved calls > 0 on a non-CI line, that
 *   settleTab's fee, its openTab's fee and, when it is the lowest tab id on its line, the line's
 *   openLine fee; Σ fee / Σ those settlements' calls.
 *
 * Calls per settlement are the per-lane seq increase the close voucher states over the tab's
 * previous settlements (the contract's `apply_close_lanes` moves a lane's seq only in settleTab). They
 * are computed twice: by replaying every settlement of the tab in chain order, and from the tab's
 * on-chain state at the end of the block before the settlement (`tabOf` at the parent block), which
 * also says whether a settlement came before. The two must agree, and the replay must reach the tab's
 * lanes at the reference block, or a settlement is missing.
 *
 * Every fee is an exact fraction of microEUR at its block's `microGTUPerEuro`; the dashboard's figure,
 * an integer of microEUR, passes when it is within the tolerance of the recomputed fraction.
 */
import type { Ledger, LedgerLine, MetricsSummary } from '../../../packages/indexer-client/src/index.js';
import {
  ceil,
  dashboardRatio,
  decimal,
  deviation,
  distance,
  divide,
  energyFeeMicroCcd,
  type Fraction,
  frac,
  microEurOf,
  parseDecimal,
  percent,
  type Rate,
  roundHalfUp,
  sum,
  within,
  ZERO,
} from './euro.js';

export const RECONCILE_FORMAT = 'opentab-euro-reconcile/v1';
export const EXPLORER_TX = 'https://ccdexplorer.io/testnet/transaction';
export const EXPLORER_BLOCK = 'https://ccdexplorer.io/testnet/block';

export type LedgerKey = 'exact' | 'steadyStateTab' | 'firstCycleAllIn';
export const LEDGER_KEYS: readonly LedgerKey[] = ['exact', 'steadyStateTab', 'firstCycleAllIn'];

/** The dashboard's row titles (apps/web/src/pages/DashboardPage.tsx LEDGER_ROWS). */
export const LINE_TITLES: Readonly<Record<LedgerKey, string>> = {
  exact: 'Exact payment: one sponsored transfer per call',
  steadyStateTab: 'Steady-state tab: one settlement per billing cycle',
  firstCycleAllIn: 'First cycle: line, tab and the first settlement',
};

/**
 * The most hashes an indexer deployed before `txCount` listed per line (summary.ts: 10, and 3 × 10
 * for firstCycleAllIn). A shorter list from such an indexer is complete.
 */
export const OLD_CAPS: Readonly<Record<LedgerKey, number>> = { exact: 10, steadyStateTab: 10, firstCycleAllIn: 30 };

/** A settleTab's close voucher, as far as the calls need it. */
export interface SettleClose {
  readonly tabId: bigint;
  readonly lanes: readonly { readonly lane: number; readonly seq: bigint }[];
}

/** The tab_bureau events the reconcile reads. */
export type BureauFact =
  | { readonly type: 'LineOpened'; readonly lineId: bigint }
  | { readonly type: 'TabOpened'; readonly tabId: bigint; readonly lineId: bigint }
  | { readonly type: 'TabSettled'; readonly tabId: bigint; readonly cycle: number };

/** A finalized transaction as the node reports it. */
export interface ChainTx {
  readonly hash: string;
  readonly blockHash: string;
  readonly blockHeight: bigint;
  readonly txIndex: bigint;
  /** The block before the transaction's block. */
  readonly parentBlock: string;
  /** web-sdk transaction kind: `transfer`, `transferWithMemo`, `tokenUpdate`, `update`, `failed`, … */
  readonly type: string;
  readonly sender: string;
  readonly sponsor: string | null;
  /** The sender's share of the fee (the summary's `cost`). */
  readonly senderCostMicroCcd: bigint;
  /** The sponsor's share (`sponsor.cost`), 0 when not sponsored. */
  readonly sponsorCostMicroCcd: bigint;
  readonly energy: bigint;
  /** A CCD transfer, a token transfer to an account, or neither. */
  readonly payment: 'transfer' | 'tokenTransfer' | null;
  /** The tab_bureau entrypoint the transaction called at the top level, or null. */
  readonly bureauEntrypoint: string | null;
  /** The decoded close of a settleTab call, or null. */
  readonly settle: SettleClose | null;
  readonly events: readonly BureauFact[];
}

/** `GetBlockChainParameters` at a block: the two rates a fee depends on. */
export interface BlockRates {
  readonly microCcdPerEuro: Rate;
  readonly euroPerEnergy: Rate;
}

/** `tabOf` at a block, as far as the reconcile needs it. */
export interface TabState {
  readonly lineId: bigint;
  /** Lane seqs, indexed by lane number. */
  readonly laneSeqs: readonly bigint[];
  /** Whether a settlement came before (`lastSettledCycle` is set). */
  readonly settled: boolean;
}

/** A transaction with its block's rates and its fee. */
export interface MeasuredTx {
  readonly tx: ChainTx;
  readonly rates: BlockRates;
  /** The whole fee: sender's share + sponsor's share. */
  readonly feeMicroCcd: bigint;
  readonly microEur: Fraction;
  /** energy × euroPerEnergy × microGTUPerEuro. */
  readonly energyFee: Fraction;
}

export function measure(tx: ChainTx, rates: BlockRates): MeasuredTx {
  const feeMicroCcd = tx.senderCostMicroCcd + tx.sponsorCostMicroCcd;
  return { tx, rates, feeMicroCcd, microEur: microEurOf(feeMicroCcd, rates.microCcdPerEuro), energyFee: energyFeeMicroCcd(tx.energy, rates.euroPerEnergy, rates.microCcdPerEuro) };
}

/** A settleTab with the tab's state at the end of the block before it. */
export interface SettlementFacts {
  readonly tx: MeasuredTx;
  readonly close: SettleClose;
  readonly before: TabState | null;
}

export interface ReplayedSettlement {
  readonly facts: SettlementFacts;
  /** From the replay of the tab's settlements in chain order. */
  readonly calls: bigint;
  readonly first: boolean;
  /** From the tab's state before the block (null without it). */
  readonly callsFromState: bigint | null;
  readonly firstFromState: boolean | null;
}

const byChainOrder = (a: { tx: MeasuredTx }, b: { tx: MeasuredTx }): number =>
  a.tx.tx.blockHeight !== b.tx.tx.blockHeight ? (a.tx.tx.blockHeight < b.tx.tx.blockHeight ? -1 : 1) : a.tx.tx.txIndex < b.tx.tx.txIndex ? -1 : a.tx.tx.txIndex > b.tx.tx.txIndex ? 1 : 0;

const short = (h: string): string => `${h.slice(0, 10)}…`;

/** The calls a close proves over recorded lane seqs: Σ over its lanes of the seq increase. */
export function callsOver(close: SettleClose, seqOf: (lane: number) => bigint): bigint {
  let calls = 0n;
  for (const l of close.lanes) {
    const before = seqOf(l.lane);
    if (l.seq > before) calls += l.seq - before;
  }
  return calls;
}

/**
 * Replays the settlements of one tab in chain order: each one's calls and whether it is the tab's
 * first, checked against the tab's state before each block and, when given, at the reference block.
 */
export function replayTab(tabId: bigint, settlements: readonly SettlementFacts[], atReference: TabState | null): { settlements: ReplayedSettlement[]; problems: string[] } {
  const problems: string[] = [];
  const sorted = [...settlements].sort(byChainOrder);
  const seqs = new Map<number, bigint>();
  const out: ReplayedSettlement[] = [];
  for (const [i, s] of sorted.entries()) {
    if (s.close.tabId !== tabId) problems.push(`settleTab ${short(s.tx.tx.hash)} closes tab ${s.close.tabId}, not tab ${tabId}`);
    const calls = callsOver(s.close, (lane) => seqs.get(lane) ?? 0n);
    for (const l of s.close.lanes) seqs.set(l.lane, (seqs.get(l.lane) ?? 0n) > l.seq ? (seqs.get(l.lane) ?? 0n) : l.seq);
    const callsFromState = s.before === null ? null : callsOver(s.close, (lane) => s.before?.laneSeqs[lane] ?? 0n);
    const firstFromState = s.before === null ? null : !s.before.settled;
    if (s.before === null) problems.push(`tab ${tabId}: no tabOf state before settleTab ${short(s.tx.tx.hash)}`);
    if (callsFromState !== null && callsFromState !== calls) {
      problems.push(`tab ${tabId}: settleTab ${short(s.tx.tx.hash)} proves ${calls} calls in the replay but ${callsFromState} over the tab's state before its block`);
    }
    if (firstFromState !== null && firstFromState !== (i === 0)) {
      problems.push(`tab ${tabId}: settleTab ${short(s.tx.tx.hash)} is ${i === 0 ? '' : 'not '}the first in the replay, but the tab's state before its block says it is ${firstFromState ? '' : 'not '}the first`);
    }
    out.push({ facts: s, calls, first: i === 0, callsFromState, firstFromState });
  }
  if (atReference !== null) {
    const lanes = Math.max(atReference.laneSeqs.length, ...[...seqs.keys()].map((l) => l + 1));
    for (let lane = 0; lane < lanes; lane++) {
      const chain = atReference.laneSeqs[lane] ?? 0n;
      const replay = seqs.get(lane) ?? 0n;
      if (chain !== replay) problems.push(`tab ${tabId}: lane ${lane} is at seq ${chain} at the reference block, the replay of ${sorted.length} settlement(s) reaches ${replay}: a settlement is missing or extra`);
    }
    if (atReference.settled !== sorted.length > 0) problems.push(`tab ${tabId}: the reference block says it has ${atReference.settled ? 'been' : 'not been'} settled, the replay has ${sorted.length} settlement(s)`);
  }
  return { settlements: out, problems };
}

/** How many transactions a ledger line is computed from, and how the reconcile knows. */
export interface TxCount {
  readonly count: bigint | null;
  readonly source: 'txCount' | 'basis' | 'list shorter than the old cap' | 'unknown';
}

/**
 * The line's transaction count: `txCount`, or, from an indexer that predates it, the count its basis
 * states (exact, steadyStateTab) or the list itself when it is shorter than that indexer's cap.
 */
export function txCountOf(key: LedgerKey, line: LedgerLine): TxCount {
  if (line.txCount !== undefined) return { count: BigInt(line.txCount), source: 'txCount' };
  if (line.perCallEurMicro === null && line.txHashes.length === 0) return { count: 0n, source: 'basis' };
  const stated = key === 'exact' ? /^Mean fee of (\d+) /.exec(line.basis) : key === 'steadyStateTab' ? /^Fees of (\d+) settleTab/.exec(line.basis) : null;
  if (stated?.[1] !== undefined) return { count: BigInt(stated[1]), source: 'basis' };
  if (line.txHashes.length < OLD_CAPS[key]) return { count: BigInt(line.txHashes.length), source: 'list shorter than the old cap' };
  return { count: null, source: 'unknown' };
}

export type TxRole = 'exact payment' | 'settleTab' | 'first settleTab' | 'openTab' | 'openLine';

export interface TxRow {
  readonly hash: string;
  readonly role: TxRole;
  readonly tabId: string | null;
  readonly lineId: string | null;
  readonly blockHeight: string;
  readonly blockHash: string;
  readonly type: string;
  readonly sender: string;
  readonly sponsor: string | null;
  readonly senderCostMicroCcd: string;
  readonly sponsorCostMicroCcd: string;
  readonly feeMicroCcd: string;
  readonly energy: string;
  /** `microGTUPerEuro` at the block, `numerator/denominator`. */
  readonly microCcdPerEuro: string;
  readonly euroPerEnergy: string;
  /** The fee in microEUR, six decimals. */
  readonly microEur: string;
  /** Rounded half up, as the indexer stores it. */
  readonly microEurRounded: string;
  /** Calls the settlement proved (settleTab rows). */
  readonly calls: string | null;
  /** In the dashboard's list. */
  readonly listed: boolean;
  /** In the set the chain says the line is computed from (exact: the listed payments that qualify). */
  readonly counted: boolean;
  readonly explorer: string;
}

export type LineStatus = 'pass' | 'fail' | 'sampled';

export interface LineResult {
  readonly key: LedgerKey;
  readonly title: string;
  readonly dashboard: {
    readonly perCallEurMicro: string | null;
    readonly basis: string;
    readonly listed: number;
    readonly txCount: string | null;
    readonly txCountSource: TxCount['source'];
  };
  readonly status: LineStatus;
  /** One line, e.g. `pass: dashboard 104 µEUR, recomputed 104.273 µEUR (0.262 %)`. */
  readonly summary: string;
  readonly recomputed: {
    /** Six decimals. */
    readonly perCallEurMicro: string;
    /** With the indexer's rounding: each fee rounded to a microEUR, the quotient rounded. */
    readonly indexerRounding: string;
    readonly totalEurMicro: string;
    readonly calls: string;
    readonly transactions: number;
  } | null;
  readonly deviationPercent: string | null;
  /** How far an integer of microEUR can be from the recomputed value by rounding alone: 0.5 / recomputed. */
  readonly roundingBoundPercent: string | null;
  readonly problems: readonly string[];
  readonly transactions: readonly TxRow[];
}

export interface RatioResult {
  readonly dashboard: string | null;
  readonly recomputed: string | null;
  readonly deviationPercent: string | null;
  /** The dashboard shows one decimal: 0.05 / recomputed is rounding alone. */
  readonly roundingBoundPercent: string | null;
  readonly status: 'pass' | 'fail';
  readonly summary: string;
}

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** What the run read, for {@link reconcileLines}. */
export interface ReconcileInput {
  readonly ledger: Ledger;
  readonly summary: MetricsSummary;
  /** The reference block: the indexer's follower height after the figures were read. */
  readonly referenceHeight: bigint;
  /** Team sponsor accounts (docs/provenance.md `SPONSOR…`). */
  readonly sponsors: ReadonlySet<string>;
  /** Every tab at the reference block, by id (0, 1, … with no gaps). */
  readonly tabs: ReadonlyMap<bigint, TabState>;
  /** The CI flag of each line at the reference block. */
  readonly lineCi: ReadonlyMap<bigint, boolean>;
  /** Every transaction read, by hash; null when the node has no finalized transaction of that hash. */
  readonly txs: ReadonlyMap<string, MeasuredTx | null>;
  /** The settlements of each settled tab on a non-CI line, with the state before each. */
  readonly settlements: ReadonlyMap<bigint, readonly SettlementFacts[]>;
  /** Tabs settled on chain whose settlements could not be listed (why). */
  readonly unlisted: ReadonlyMap<bigint, string>;
  /** The openTab transaction of each tab the first-cycle line needs (null: not found). */
  readonly openTabTx: ReadonlyMap<bigint, string | null>;
  /** The openLine transaction of each line the first-cycle line needs (null: not found). */
  readonly openLineTx: ReadonlyMap<bigint, string | null>;
  /** Percent, e.g. 1. */
  readonly tolerancePercent: Fraction;
}

export interface ReconcileOutput {
  readonly lines: readonly LineResult[];
  readonly ratio: RatioResult;
  readonly checks: readonly Check[];
  /** Calls and counts of every non-CI settlement up to the reference block, for the summary cross-check. */
  readonly settledOnChain: { readonly cycles: bigint; readonly calls: bigint };
}

const ratioText = (r: Rate): string => `${r.numerator}/${r.denominator}`;

function row(m: MeasuredTx, role: TxRole, extra: { tabId?: bigint; lineId?: bigint; calls?: bigint; listed: boolean; counted: boolean }): TxRow {
  const t = m.tx;
  return {
    hash: t.hash,
    role,
    tabId: extra.tabId?.toString() ?? null,
    lineId: extra.lineId?.toString() ?? null,
    blockHeight: t.blockHeight.toString(),
    blockHash: t.blockHash,
    type: t.type,
    sender: t.sender,
    sponsor: t.sponsor,
    senderCostMicroCcd: t.senderCostMicroCcd.toString(),
    sponsorCostMicroCcd: t.sponsorCostMicroCcd.toString(),
    feeMicroCcd: m.feeMicroCcd.toString(),
    energy: t.energy.toString(),
    microCcdPerEuro: ratioText(m.rates.microCcdPerEuro),
    euroPerEnergy: ratioText(m.rates.euroPerEnergy),
    microEur: decimal(m.microEur, 6),
    microEurRounded: roundHalfUp(m.microEur).toString(),
    calls: extra.calls?.toString() ?? null,
    listed: extra.listed,
    counted: extra.counted,
    explorer: `${EXPLORER_TX}/${t.hash}`,
  };
}

/** Compares a line's dashboard figure with the recomputed Σ µEUR / calls. */
function judge(
  key: LedgerKey,
  line: LedgerLine,
  counted: readonly MeasuredTx[],
  calls: bigint,
  problems: string[],
  transactions: TxRow[],
  tolerance: Fraction,
): Judged {
  const count = txCountOf(key, line);
  const dashboard = { perCallEurMicro: line.perCallEurMicro, basis: line.basis, listed: line.txHashes.length, txCount: count.count?.toString() ?? null, txCountSource: count.source };
  const total = sum(counted.map((m) => m.microEur));
  const recomputedFraction = calls === 0n ? null : divide(total, frac(calls));
  const recomputed =
    recomputedFraction === null
      ? null
      : {
          perCallEurMicro: decimal(recomputedFraction, 6),
          indexerRounding: roundHalfUp(frac(counted.reduce((a, m) => a + roundHalfUp(m.microEur), 0n), calls)).toString(),
          totalEurMicro: decimal(total, 6),
          calls: calls.toString(),
          transactions: counted.length,
        };
  const shown = line.perCallEurMicro === null ? null : parseDecimal(line.perCallEurMicro);
  const dev = shown === null || recomputedFraction === null ? null : deviation(shown, recomputedFraction);
  const roundingBound = recomputedFraction === null || recomputedFraction.n === 0n ? null : percent(divide(frac(1n, 2n), recomputedFraction));
  const sampled = count.count === null || BigInt(line.txHashes.length) < count.count;
  let status: LineStatus;
  let summary: string;
  const figures = `dashboard ${line.perCallEurMicro ?? 'not measured'} µEUR, recomputed ${recomputed === null ? 'nothing' : `${recomputed.perCallEurMicro} µEUR`}`;
  if (sampled) {
    status = 'sampled';
    summary = `sampled ${line.txHashes.length} of ${count.count ?? 'an unknown number'}: the dashboard lists ${line.txHashes.length} of the transactions its figure is computed from, so it cannot be recomputed (the listed ones give ${recomputed?.perCallEurMicro ?? 'nothing'} µEUR)`;
  } else if (shown === null && recomputedFraction === null) {
    status = problems.length === 0 ? 'pass' : 'fail';
    summary = `${status}: not measured on the dashboard, and nothing to measure on chain`;
  } else if (shown === null || recomputedFraction === null || dev === null) {
    status = 'fail';
    summary = `fail: ${figures}`;
  } else {
    const ok = within(shown, recomputedFraction, tolerance) && problems.length === 0;
    status = ok ? 'pass' : 'fail';
    summary = `${status}: ${figures} (${percent(dev)} % apart, tolerance ${decimal(tolerance, 2)} %)${problems.length === 0 ? '' : `; ${problems.length} problem(s)`}`;
  }
  return {
    line: { key, title: LINE_TITLES[key], dashboard, status, summary, recomputed, deviationPercent: dev === null ? null : percent(dev), roundingBoundPercent: roundingBound, problems, transactions },
    value: recomputedFraction,
  };
}

/** A line and its recomputed figure as an exact fraction (null when nothing is counted). */
interface Judged {
  readonly line: LineResult;
  readonly value: Fraction | null;
}

/** A transaction's role in a settlement line, from what it called. */
function roleOf(m: MeasuredTx): TxRole {
  if (m.tx.settle !== null) return 'settleTab';
  return m.tx.bureauEntrypoint === 'openLine' ? 'openLine' : m.tx.bureauEntrypoint === 'openTab' ? 'openTab' : 'settleTab';
}

/** Problems of a transaction any line counts: finalized, and in or before the reference block. */
function txProblems(hash: string, m: MeasuredTx | null | undefined, ref: bigint): string[] {
  if (m === undefined) return [`${short(hash)} was not read from the node`];
  if (m === null) return [`${short(hash)} is not a finalized transaction on testnet`];
  if (m.tx.blockHeight > ref) return [`${short(hash)} is in block ${m.tx.blockHeight}, after the reference block ${ref}`];
  if (m.tx.type === 'failed') return [`${short(hash)} was rejected on chain`];
  return [];
}

function exactLine(input: ReconcileInput): Judged {
  const line = input.ledger.exact;
  const problems: string[] = [];
  const counted: MeasuredTx[] = [];
  const rows: TxRow[] = [];
  for (const hash of line.txHashes) {
    const m = input.txs.get(hash);
    const p = txProblems(hash, m, input.referenceHeight);
    if (m !== null && m !== undefined) {
      if (m.tx.payment === null) p.push(`${short(hash)} is a ${m.tx.type} transaction, not a transfer`);
      if (m.tx.sponsor === null) p.push(`${short(hash)} is not sponsored`);
      else if (!input.sponsors.has(m.tx.sponsor)) p.push(`${short(hash)} is sponsored by ${m.tx.sponsor}, not a team sponsor`);
      if (p.length === 0) counted.push(m);
      rows.push(row(m, 'exact payment', { listed: true, counted: p.length === 0 }));
    }
    problems.push(...p);
  }
  // Each paid call is one transaction.
  return judge('exact', line, counted, BigInt(counted.length), problems, rows, input.tolerancePercent);
}

interface TabReplay {
  readonly tabId: bigint;
  readonly lineId: bigint;
  readonly settlements: readonly ReplayedSettlement[];
}

/** Settlement-based lines: steadyStateTab and firstCycleAllIn, from the replays. */
function settlementLines(input: ReconcileInput, replays: readonly TabReplay[], replayProblems: readonly string[]): { steady: Judged; first: Judged } {
  const ref = input.referenceHeight;
  // The lowest tab id on each line, over every tab at the reference block.
  const lowest = new Map<bigint, bigint>();
  for (const [tabId, t] of input.tabs) if (!lowest.has(t.lineId) || tabId < (lowest.get(t.lineId) as bigint)) lowest.set(t.lineId, tabId);

  const steadyListed = new Set(input.ledger.steadyStateTab.txHashes);
  const firstListed = new Set(input.ledger.firstCycleAllIn.txHashes);
  const steadyProblems = [...replayProblems];
  const firstProblems = [...replayProblems];
  for (const [tabId, why] of input.unlisted) {
    steadyProblems.push(`tab ${tabId} is settled on chain but its settlements could not be listed: ${why}`);
    firstProblems.push(`tab ${tabId} is settled on chain but its settlements could not be listed: ${why}`);
  }
  const steadyCounted: MeasuredTx[] = [];
  const steadyRows: TxRow[] = [];
  let steadyCalls = 0n;
  const firstCounted: MeasuredTx[] = [];
  const firstRows: TxRow[] = [];
  let firstCalls = 0n;
  const steadySet = new Set<string>();
  const firstSet = new Set<string>();

  for (const r of replays) {
    for (const s of r.settlements) {
      const m = s.facts.tx;
      if (m.tx.blockHeight > ref) continue;
      if (!s.first && s.calls > 0n) {
        steadyCounted.push(m);
        steadyCalls += s.calls;
        steadySet.add(m.tx.hash);
        steadyRows.push(row(m, 'settleTab', { tabId: r.tabId, lineId: r.lineId, calls: s.calls, listed: steadyListed.has(m.tx.hash), counted: true }));
      }
    }
    const first = r.settlements[0];
    if (first === undefined || first.calls === 0n || first.facts.tx.tx.blockHeight > ref) continue;
    const parts: { m: MeasuredTx; role: TxRole; lineId?: bigint }[] = [{ m: first.facts.tx, role: 'first settleTab' }];
    const openTab = input.openTabTx.get(r.tabId) ?? null;
    const ot = openTab === null ? undefined : input.txs.get(openTab);
    if (openTab === null || ot === null || ot === undefined) firstProblems.push(`tab ${r.tabId}: its openTab transaction ${openTab === null ? 'was not found' : `${short(openTab)} is not finalized`}`);
    else if (!ot.tx.events.some((e) => e.type === 'TabOpened' && e.tabId === r.tabId && e.lineId === r.lineId)) firstProblems.push(`tab ${r.tabId}: ${short(openTab)} did not log TabOpened for tab ${r.tabId} on line ${r.lineId}`);
    else parts.push({ m: ot, role: 'openTab' });
    if (lowest.get(r.lineId) === r.tabId) {
      const openLine = input.openLineTx.get(r.lineId) ?? null;
      const ol = openLine === null ? undefined : input.txs.get(openLine);
      if (openLine === null || ol === null || ol === undefined) firstProblems.push(`line ${r.lineId}: its openLine transaction ${openLine === null ? 'was not found' : `${short(openLine)} is not finalized`}`);
      else if (!ol.tx.events.some((e) => e.type === 'LineOpened' && e.lineId === r.lineId)) firstProblems.push(`line ${r.lineId}: ${short(openLine)} did not log LineOpened for line ${r.lineId}`);
      else parts.push({ m: ol, role: 'openLine', lineId: r.lineId });
    }
    firstCalls += first.calls;
    for (const p of parts) {
      firstCounted.push(p.m);
      firstSet.add(p.m.tx.hash);
      firstRows.push(row(p.m, p.role, { tabId: r.tabId, lineId: r.lineId, ...(p.role === 'first settleTab' ? { calls: first.calls } : {}), listed: firstListed.has(p.m.tx.hash), counted: true }));
    }
  }
  // What the dashboard lists and the chain does not count.
  const extras = (listed: ReadonlySet<string>, counted: ReadonlySet<string>, problems: string[], rows: TxRow[]): void => {
    for (const hash of listed) {
      if (counted.has(hash)) continue;
      const m = input.txs.get(hash);
      const p = txProblems(hash, m, ref);
      problems.push(p.length > 0 ? p.join('; ') : `${short(hash)} is listed, but the chain does not count it in this line`);
      if (m !== null && m !== undefined) rows.push(row(m, roleOf(m), { listed: true, counted: false, ...(m.tx.settle === null ? {} : { tabId: m.tx.settle.tabId }) }));
    }
  };
  extras(steadyListed, steadySet, steadyProblems, steadyRows);
  extras(firstListed, firstSet, firstProblems, firstRows);
  // The ledger lists newest first and stops at its cap: only a complete list must hold every counted one.
  const missing = (key: LedgerKey, listed: ReadonlySet<string>, counted: ReadonlySet<string>, problems: string[]): void => {
    const c = txCountOf(key, input.ledger[key]);
    if (c.count === null || BigInt(listed.size) < c.count) return;
    for (const hash of counted) if (!listed.has(hash)) problems.push(`${short(hash)} counts in this line on chain, but the dashboard does not list it`);
    if (c.count !== BigInt(counted.size)) problems.push(`the dashboard says ${c.count} transaction(s), the chain counts ${counted.size}`);
  };
  missing('steadyStateTab', steadyListed, steadySet, steadyProblems);
  missing('firstCycleAllIn', firstListed, firstSet, firstProblems);
  return {
    steady: judge('steadyStateTab', input.ledger.steadyStateTab, steadyCounted, steadyCalls, steadyProblems, steadyRows, input.tolerancePercent),
    first: judge('firstCycleAllIn', input.ledger.firstCycleAllIn, firstCounted, firstCalls, firstProblems, firstRows, input.tolerancePercent),
  };
}

function ratioOf(e: Judged, s: Judged, tolerance: Fraction): RatioResult {
  const [exact, steady] = [e.line, s.line];
  const dashboard = dashboardRatio(exact.dashboard.perCallEurMicro, steady.dashboard.perCallEurMicro);
  const value = e.value === null || s.value === null || s.value.n === 0n ? null : divide(e.value, s.value);
  const recomputed = value === null ? null : decimal(value, 3);
  const blocked = [exact, steady].filter((l) => l.status !== 'pass').map((l) => `${l.key} is ${l.status === 'sampled' ? 'sampled' : 'not reconciled'}`);
  const roundingBoundPercent = value === null || value.n === 0n ? null : percent(divide(frac(1n, 20n), value));
  if (dashboard === null || value === null) {
    return { dashboard, recomputed, deviationPercent: null, roundingBoundPercent, status: 'fail', summary: `fail: dashboard ${dashboard ?? 'not shown'}×, recomputed ${recomputed ?? 'nothing'}×` };
  }
  const shown = parseDecimal(dashboard);
  const dev = deviation(shown, value);
  const ok = dev !== null && within(shown, value, tolerance) && blocked.length === 0;
  const figures = `dashboard ${dashboard}×, recomputed ${recomputed}×${dev === null ? '' : ` (${percent(dev)} % apart)`}`;
  return {
    dashboard,
    recomputed,
    deviationPercent: dev === null ? null : percent(dev),
    roundingBoundPercent,
    status: ok ? 'pass' : 'fail',
    summary: blocked.length > 0 ? `not reconciled: ${blocked.join(', ')}; ${figures}${exact.status === 'sampled' ? ' from the sample' : ''}` : `${ok ? 'pass' : 'fail'}: ${figures}`,
  };
}

/** Recomputes the three lines and the ratio, with the cross-checks. */
export function reconcileLines(input: ReconcileInput): ReconcileOutput {
  const replays: TabReplay[] = [];
  const replayProblems: string[] = [];
  for (const [tabId, list] of input.settlements) {
    const state = input.tabs.get(tabId) ?? null;
    if (state === null) {
      replayProblems.push(`tab ${tabId} has settlements but no tabOf state at the reference block`);
      continue;
    }
    const r = replayTab(tabId, list.filter((s) => s.tx.tx.blockHeight <= input.referenceHeight), state);
    replayProblems.push(...r.problems);
    replays.push({ tabId, lineId: state.lineId, settlements: r.settlements });
  }
  replays.sort((a, b) => (a.tabId < b.tabId ? -1 : a.tabId > b.tabId ? 1 : 0));
  const exact = exactLine(input);
  const { steady, first } = settlementLines(input, replays, replayProblems);
  const ratio = ratioOf(exact, steady, input.tolerancePercent);

  const checks: Check[] = [];
  const measured = [...input.txs.values()].filter((m): m is MeasuredTx => m !== null);
  // The whole fee is the energy's cost rounded up to a microCCD; a sender's share counted twice, or a sponsor's left out, would not be.
  const offRate = measured.filter((m) => m.feeMicroCcd !== ceil(m.energyFee));
  let worst = ZERO;
  for (const m of measured) {
    const d = distance(frac(m.feeMicroCcd), m.energyFee);
    if (d.n * worst.d > worst.n * d.d) worst = d;
  }
  checks.push({
    name: 'each fee (sender share + sponsor share) = ⌈energy × euroPerEnergy × microGTUPerEuro⌉ at its block',
    ok: offRate.length === 0,
    detail:
      offRate.length === 0
        ? `${measured.length} transaction(s); rounding up adds at most ${decimal(worst, 6)} microCCD`
        : `differs on ${offRate.map((m) => `${short(m.tx.hash)} (fee ${m.feeMicroCcd}, energy cost ${decimal(m.energyFee, 6)})`).join(', ')}`,
  });
  checks.push({ name: 'the tab replays agree with the tabs on chain', ok: replayProblems.length === 0, detail: replayProblems.length === 0 ? `${replays.length} tab(s), ${replays.reduce((a, r) => a + r.settlements.length, 0)} settlement(s)` : replayProblems.join('; ') });
  let cycles = 0n;
  let calls = 0n;
  for (const r of replays) {
    for (const s of r.settlements) {
      cycles += 1n;
      calls += s.calls;
    }
  }
  const sm = input.summary;
  const shownCycles = BigInt(sm.ours.settledCycles) + BigInt(sm.external.settledCycles);
  const shownCalls = BigInt(sm.ours.settledCalls) + BigInt(sm.external.settledCalls);
  checks.push({ name: 'summary: cycles settled on non-CI lines (ours + external) = the settlements on chain', ok: shownCycles === cycles && input.unlisted.size === 0, detail: `summary ${shownCycles}, chain ${cycles}` });
  checks.push({ name: 'summary: paid calls settled on non-CI lines (ours + external) = the calls those settlements proved', ok: shownCalls === calls && input.unlisted.size === 0, detail: `summary ${shownCalls}, chain ${calls}` });
  return { lines: [exact.line, steady.line, first.line], ratio, checks, settledOnChain: { cycles, calls } };
}
