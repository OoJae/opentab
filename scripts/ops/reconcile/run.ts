/**
 * The € reconcile's run: reads the dashboard's figures from the indexer, fixes a reference block,
 * reads every transaction, tab and line they depend on from the node, and hands the facts to
 * {@link reconcileLines}. Both sources are ports, so tests drive it with fakes.
 *
 * Order: `/healthz`, the ledger, the summary, `/healthz` again. The follower's height after the
 * figures were read is the reference block; the census of tabs and lines is taken at it, and a
 * transaction after it is not counted.
 */
import type { Health, IndexerClient } from '../../../packages/indexer-client/src/index.js';
import { type Fraction, type Rate, roundHalfUp } from './euro.js';
import type { ChainPort } from './node.js';
import { type Check, type MeasuredTx, measure, type ReconcileOutput, reconcileLines, type SettlementFacts, type TabState } from './reconcile.js';

export type IndexerPort = Pick<IndexerClient, 'health' | 'metricsSummary' | 'ledger' | 'tab' | 'line' | 'baseUrl'>;

export interface RunOptions {
  /** Team sponsor accounts (docs/provenance.md `SPONSOR…`). */
  readonly sponsors: ReadonlySet<string>;
  readonly tolerancePercent: Fraction;
  /** The indexer's own microEUR helper (services/indexer/src/metrics/eur.ts), compared per transaction. */
  readonly indexerHelper?: (feeMicroCcd: bigint, microCcdPerEuro: Rate) => bigint;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
  /** Tab ids read at once in the census (the chain port bounds the reads in flight). Default 6. */
  readonly censusBatch?: number;
}

export interface RunResult {
  readonly generatedAt: string;
  readonly indexer: {
    readonly url: string;
    readonly status: Health['status'];
    readonly heightBefore: string | null;
    readonly heightAfter: string;
    /** Whether the ledger lines carry `txCount` (an indexer deployed after it). */
    readonly servesTxCount: boolean;
  };
  readonly reference: { readonly height: string; readonly blockHash: string };
  readonly census: { readonly tabs: number; readonly lines: number; readonly ciLines: readonly string[]; readonly settledTabs: readonly string[] };
  readonly output: ReconcileOutput;
  /** The run's own checks, then the reconcile's. */
  readonly checks: readonly Check[];
  readonly verdict: 'pass' | 'fail';
  /** Where each figure's inputs came from. */
  readonly sources: readonly string[];
}

const settled = <T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

const isNotFound = (e: unknown): boolean => (e as { status?: unknown } | null)?.status === 404;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function runReconcile(indexer: IndexerPort, chain: ChainPort, opts: RunOptions): Promise<RunResult> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? (() => new Date());
  const batch = opts.censusBatch ?? 6;

  const before = await indexer.health();
  const ledger = await indexer.ledger();
  const summary = await indexer.metricsSummary();
  const after = await indexer.health();
  if (after.follower.height === null) throw new Error('the indexer reports no follower height');
  const ref = BigInt(after.follower.height);
  const refBlock = await chain.blockAt(ref);
  log(`indexer ${indexer.baseUrl}: ${after.status}, follower at ${ref}; reference block ${refBlock}`);

  // Census of tabs (ids 0, 1, … with no gaps) and their lines at the reference block.
  const tabs = new Map<bigint, TabState>();
  for (let next = 0n; ; next += BigInt(batch)) {
    const ids = Array.from({ length: batch }, (_, i) => next + BigInt(i));
    const states = await Promise.all(ids.map((id) => chain.tab(id, refBlock)));
    const end = states.findIndex((s) => s === null);
    for (const [i, s] of states.entries()) {
      if (s === null) continue;
      if (end !== -1 && i > end) throw new Error(`tab ${ids[i]} exists after a missing tab ${ids[end]}: tab ids have gaps`);
      tabs.set(ids[i] as bigint, s);
    }
    if (end !== -1) break;
  }
  const lineIds = [...new Set([...tabs.values()].map((t) => t.lineId))].sort((a, b) => (a < b ? -1 : 1));
  const lineCi = new Map<bigint, boolean>();
  for (const [i, ci] of (await Promise.all(lineIds.map((l) => chain.lineCi(l, refBlock)))).entries()) {
    const lineId = lineIds[i] as bigint;
    if (ci === null) throw new Error(`tab census: line ${lineId} of a tab does not exist`);
    lineCi.set(lineId, ci);
  }
  const settledTabs = [...tabs].filter(([, t]) => t.settled && lineCi.get(t.lineId) === false).map(([id]) => id);
  log(`census: ${tabs.size} tabs on ${lineIds.length} lines (${[...lineCi.values()].filter(Boolean).length} CI); ${settledTabs.length} settled tab(s) on non-CI lines: ${settledTabs.join(', ')}`);

  // Each settled tab's settlements and openTab, and the openLine of each line whose lowest tab is one of them, through the indexer.
  const lowest = new Map<bigint, bigint>();
  for (const [id, t] of tabs) if (!lowest.has(t.lineId) || id < (lowest.get(t.lineId) as bigint)) lowest.set(t.lineId, id);
  const unlisted = new Map<bigint, string>();
  const settleHashes = new Map<bigint, string[]>();
  const openTabTx = new Map<bigint, string | null>();
  for (const [i, rec] of (await Promise.all(settledTabs.map((id) => settled(indexer.tab(id))))).entries()) {
    const id = settledTabs[i] as bigint;
    if (!rec.ok) {
      unlisted.set(id, isNotFound(rec.error) ? 'the indexer has no record of it' : `the indexer did not answer (${message(rec.error)})`);
      continue;
    }
    settleHashes.set(id, [...new Set(rec.value.events.filter((e) => e.kind === 'TabSettled').map((e) => e.txHash))]);
    openTabTx.set(id, rec.value.events.find((e) => e.kind === 'TabOpened')?.txHash ?? null);
  }
  const firstLines = [...new Set(settledTabs.filter((id) => lowest.get(tabs.get(id)?.lineId ?? -1n) === id).map((id) => tabs.get(id)?.lineId as bigint))];
  const openLineTx = new Map<bigint, string | null>();
  for (const [i, rec] of (await Promise.all(firstLines.map((l) => settled(indexer.line(l))))).entries()) {
    openLineTx.set(firstLines[i] as bigint, rec.ok ? (rec.value.events.find((e) => e.kind === 'LineOpened')?.txHash ?? null) : null);
  }

  // Every transaction, from the node, with its block's rates.
  const hashes = new Set<string>([
    ...ledger.exact.txHashes,
    ...ledger.steadyStateTab.txHashes,
    ...ledger.firstCycleAllIn.txHashes,
    ...[...settleHashes.values()].flat(),
    ...[...openTabTx.values(), ...openLineTx.values()].filter((h): h is string => h !== null),
  ]);
  log(`reading ${hashes.size} transactions from the node`);
  const txs = new Map<string, MeasuredTx | null>();
  await Promise.all(
    [...hashes].map(async (hash) => {
      const tx = await chain.tx(hash);
      txs.set(hash, tx === null ? null : measure(tx, await chain.rates(tx.blockHash)));
    }),
  );

  // Each settlement with the tab's state before its block.
  const settlements = new Map<bigint, SettlementFacts[]>();
  await Promise.all(
    [...settleHashes].map(async ([tabId, list]) => {
      const facts: SettlementFacts[] = [];
      for (const hash of list) {
        const m = txs.get(hash) ?? null;
        if (m === null) {
          unlisted.set(tabId, `the indexer lists settlement ${hash}, which is not finalized on the node`);
          continue;
        }
        if (m.tx.settle === null || m.tx.settle.tabId !== tabId) {
          unlisted.set(tabId, `the indexer lists ${hash} as a settlement of tab ${tabId}, but it is not a settleTab of that tab`);
          continue;
        }
        facts.push({ tx: m, close: m.tx.settle, before: await chain.tab(tabId, m.tx.parentBlock) });
      }
      settlements.set(tabId, facts);
    }),
  );
  log(`replaying ${[...settlements.values()].reduce((a, l) => a + l.length, 0)} settlement(s) of ${settlements.size} tab(s)`);

  const output = reconcileLines({ ledger, summary, referenceHeight: ref, sponsors: opts.sponsors, tabs, lineCi, txs, settlements, unlisted, openTabTx, openLineTx, tolerancePercent: opts.tolerancePercent });

  // The follower keeps following while the figures are read: a transaction in the blocks it applied
  // meanwhile may be in one figure and not another, or in the chain's count and not the dashboard's.
  const measured = [...txs.values()].filter((m): m is MeasuredTx => m !== null);
  const from = before.follower.height === null ? null : BigInt(before.follower.height);
  const between = from === null ? measured : measured.filter((m) => m.tx.blockHeight > from && m.tx.blockHeight <= ref);
  const checks: Check[] = [
    { name: 'the indexer is healthy', ok: after.status === 'ok', detail: `status ${after.status}, follower ${after.follower.height ?? 'none'} of tip ${after.follower.tip ?? 'unknown'}` },
    {
      name: 'no transaction read here is in a block the follower applied while the figures were read',
      ok: between.length === 0,
      detail:
        from === ref
          ? `the follower stayed at ${ref}`
          : `the follower moved from ${from ?? 'none'} to ${ref}; ${between.length === 0 ? 'none of the transactions read here is in those blocks' : `${between.map((m) => m.tx.hash).join(', ')} is in them: run it again`}`,
    },
  ];
  if (opts.indexerHelper !== undefined) {
    const differ = measured.filter((m) => opts.indexerHelper?.(m.feeMicroCcd, m.rates.microCcdPerEuro) !== roundHalfUp(m.microEur));
    checks.push({
      name: "the indexer's microEUR helper rounds each fee as recomputed here",
      ok: differ.length === 0,
      detail: differ.length === 0 ? `${measured.length} transaction(s)` : `differs on ${differ.map((m) => m.tx.hash).join(', ')}`,
    });
  }
  checks.push(...output.checks);
  const verdict = output.lines.every((l) => l.status === 'pass') && output.ratio.status === 'pass' && checks.every((c) => c.ok) ? 'pass' : 'fail';
  const servesTxCount = [ledger.exact, ledger.steadyStateTab, ledger.firstCycleAllIn].every((l) => l.txCount !== undefined);
  const sources = [
    'Fees (the sender’s and the sponsor’s share), energy, blocks, senders, sponsors, transaction kinds, settleTab close vouchers and bureau events: getBlockItemStatus on the testnet node, for every hash.',
    'CCD/EUR and EUR/energy rates: getBlockChainParameters at each transaction’s block. Each fee’s microEUR is an exact fraction here, not the indexer’s.',
    'Calls per settlement and which settlement is a tab’s first: from the decoded close vouchers, replayed per tab in chain order and checked against tabOf at the block before each settlement and at the reference block.',
    'Tabs, their lines and the lines’ CI flag: tabOf for every tab id and lineOf for every line at the reference block, so the lowest tab id on each line is the chain’s.',
    'Which transactions to read: the exact line’s payments are the ones the dashboard lists (the node has no index of a sponsor’s transactions, so completeness rests on the indexer’s count). Each tab’s settlements and openTab and each line’s openLine are found through the indexer (GET /v1/bureau/tabs/:id and /v1/bureau/lines/:id) and then read from the node; the tab state checks above catch a missing settlement.',
    'Team sponsors: docs/provenance.md (labels SPONSOR…); the hosted indexer uses the same list unless SPONSOR_ACCOUNTS overrides it.',
  ];
  return {
    generatedAt: now().toISOString(),
    indexer: { url: indexer.baseUrl, status: after.status, heightBefore: before.follower.height, heightAfter: ref.toString(), servesTxCount },
    reference: { height: ref.toString(), blockHash: refBlock },
    census: { tabs: tabs.size, lines: lineIds.length, ciLines: lineIds.filter((l) => lineCi.get(l) === true).map(String), settledTabs: settledTabs.map(String) },
    output,
    checks,
    verdict,
    sources,
  };
}
