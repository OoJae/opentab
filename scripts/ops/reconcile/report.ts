/**
 * The € reconcile's outputs: the record (`opentab-euro-reconcile/v1`, written to
 * e2e/runs/<UTC date>-euro-reconcile-<HHMMSS>Z.json), its Markdown companion and the text the
 * script prints. The record's name is not a run-record id (apps/web/src/lib/evidence.ts), so the web
 * app does not list it; its CCDExplorer links are testnet transaction and block links
 * (scripts/ci/check-explorer-links.ts checks them).
 */
import { EXPLORER_BLOCK, type LineResult, RECONCILE_FORMAT } from './reconcile.js';
import type { RunResult } from './run.js';

export const RECONCILE_ID = /^(\d{4}-\d{2}-\d{2})-euro-reconcile-(\d{6})Z$/;

/** `2026-11-28-euro-reconcile-183012Z` for a run at 2026-11-28T18:30:12Z. */
export function reconcileId(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}-euro-reconcile-${iso.slice(11, 19).replaceAll(':', '')}Z`;
}

export interface ReconcileRecord {
  readonly format: typeof RECONCILE_FORMAT;
  readonly id: string;
  readonly network: 'testnet';
  readonly genesis: string;
  readonly bureau: string;
  readonly generatedAt: string;
  readonly verdict: 'pass' | 'fail';
  readonly tolerancePercent: string;
  readonly indexer: RunResult['indexer'];
  readonly reference: RunResult['reference'] & { readonly explorer: string };
  readonly census: RunResult['census'];
  readonly lines: readonly LineResult[];
  readonly ratio: RunResult['output']['ratio'];
  readonly settledOnChain: { readonly cycles: string; readonly calls: string };
  readonly checks: RunResult['checks'];
  readonly sources: readonly string[];
  readonly node: { readonly host: string; readonly reads: number; readonly retries: number; readonly concurrency: number };
}

export function recordOf(
  r: RunResult,
  meta: { id: string; genesis: string; bureau: string; tolerancePercent: string; node: ReconcileRecord['node'] },
): ReconcileRecord {
  return {
    format: RECONCILE_FORMAT,
    id: meta.id,
    network: 'testnet',
    genesis: meta.genesis,
    bureau: meta.bureau,
    generatedAt: r.generatedAt,
    verdict: r.verdict,
    tolerancePercent: meta.tolerancePercent,
    indexer: r.indexer,
    reference: { ...r.reference, explorer: `${EXPLORER_BLOCK}/${r.reference.blockHash}` },
    census: r.census,
    lines: r.output.lines,
    ratio: r.output.ratio,
    settledOnChain: { cycles: r.output.settledOnChain.cycles.toString(), calls: r.output.settledOnChain.calls.toString() },
    checks: r.checks,
    sources: r.sources,
    node: meta.node,
  };
}

const mark = (ok: boolean): string => (ok ? 'PASS' : 'FAIL');
const lineMark = (l: LineResult): string => (l.status === 'pass' ? 'PASS' : l.status === 'sampled' ? 'SAMPLED' : 'FAIL');
const short = (h: string): string => `${h.slice(0, 8)}…`;

/** The text the script prints. */
export function textReport(rec: ReconcileRecord): string {
  const out: string[] = [
    `€ reconcile ${rec.id}: ${rec.verdict.toUpperCase()}`,
    `  indexer ${rec.indexer.url} (${rec.indexer.status}${rec.indexer.servesTxCount ? '' : ', no txCount: an indexer deployed before it'}); reference block ${rec.reference.height}`,
    `  tolerance ${rec.tolerancePercent} %; census ${rec.census.tabs} tabs on ${rec.census.lines} lines with tabs (CI lines ${rec.census.ciLines.join(', ') || 'none'}), settled non-CI tabs ${rec.census.settledTabs.join(', ') || 'none'}`,
    '',
  ];
  for (const l of rec.lines) {
    const counted = l.transactions.filter((t) => t.counted).length;
    out.push(`${lineMark(l)}  ${l.key}: ${l.title}`);
    out.push(`      dashboard   ${l.dashboard.perCallEurMicro ?? 'not measured'} µEUR per call; lists ${l.dashboard.listed} of ${l.dashboard.txCount ?? '?'} transactions (${l.dashboard.txCountSource})`);
    if (l.recomputed !== null) {
      out.push(`      recomputed  ${l.recomputed.perCallEurMicro} µEUR per call = ${l.recomputed.totalEurMicro} µEUR / ${l.recomputed.calls} calls over ${l.recomputed.transactions} transactions (${counted} counted); with the indexer's rounding ${l.recomputed.indexerRounding}`);
    }
    if (l.deviationPercent !== null) out.push(`      apart       ${l.deviationPercent} %; rounding to a whole µEUR alone allows ${l.roundingBoundPercent ?? '?'} %`);
    out.push(`      ${l.summary}`);
    for (const p of l.problems) out.push(`      - ${p}`);
  }
  out.push(`${mark(rec.ratio.status === 'pass')}  ratio exact / steadyStateTab ("N× lower"): ${rec.ratio.summary}${rec.ratio.roundingBoundPercent === null ? '' : `; one decimal alone allows ${rec.ratio.roundingBoundPercent} %`}`);
  out.push('', 'Checks:');
  for (const c of rec.checks) out.push(`  ${mark(c.ok)}  ${c.name}: ${c.detail}`);
  out.push('', `Node: ${rec.node.reads} reads (${rec.node.retries} asked again) at concurrency ${rec.node.concurrency}`);
  return out.join('\n');
}

const cell = (s: string): string => s.replaceAll('|', '\\|');

/** The Markdown companion. */
export function markdownReport(rec: ReconcileRecord): string {
  const out: string[] = [
    `# ${rec.id}: dashboard € figures against the chain`,
    '',
    `**${rec.verdict.toUpperCase()}** at tolerance ±${rec.tolerancePercent} %. Generated ${rec.generatedAt} by \`scripts/ops/reconcile-euro.ts\` against ${rec.indexer.url}` +
      ` (follower at ${rec.indexer.heightAfter}${rec.indexer.servesTxCount ? '' : '; this indexer predates `txCount`'}),` +
      ` reference block [${rec.reference.height}](${rec.reference.explorer}). Bureau \`${rec.bureau}\` on testnet.`,
    '',
    'Each figure is recomputed from the testnet node: the whole fee of each transaction (the sender’s share plus the sponsor’s) at its block’s',
    '`microGTUPerEuro`, as an exact fraction of microEUR, over the calls the close vouchers proved.',
    '',
    '| Line | Dashboard (µEUR per call) | Recomputed (µEUR per call) | Apart | Listed / transactions | Result |',
    '|---|---:|---:|---:|---|---|',
  ];
  for (const l of rec.lines) {
    out.push(
      `| ${cell(l.title)} (\`${l.key}\`) | ${l.dashboard.perCallEurMicro ?? 'not measured'} | ${l.recomputed?.perCallEurMicro ?? '—'} | ${l.deviationPercent === null ? '—' : `${l.deviationPercent} %`} | ${l.dashboard.listed} / ${l.dashboard.txCount ?? '?'} | ${l.status === 'sampled' ? `sampled ${l.dashboard.listed} of ${l.dashboard.txCount ?? '?'}` : l.status} |`,
    );
  }
  out.push(`| Ratio exact / steady-state (“N× lower”) | ${rec.ratio.dashboard ?? '—'}× | ${rec.ratio.recomputed ?? '—'}× | ${rec.ratio.deviationPercent === null ? '—' : `${rec.ratio.deviationPercent} %`} | | ${rec.ratio.status} |`);
  out.push('', 'An integer of microEUR is within 0.5 µEUR of the exact figure by rounding alone: that is the “rounding allows” share below.', '');
  for (const l of rec.lines) {
    out.push(`## ${l.title} (\`${l.key}\`)`, '', l.summary, '');
    out.push(`Dashboard basis: ${l.dashboard.basis}`, '');
    if (l.recomputed !== null) {
      out.push(
        `Recomputed: ${l.recomputed.totalEurMicro} µEUR over ${l.recomputed.calls} calls = ${l.recomputed.perCallEurMicro} µEUR per call; with the indexer’s rounding (each fee to a whole µEUR, then the quotient) ${l.recomputed.indexerRounding}. Rounding allows ${l.roundingBoundPercent ?? '?'} %.`,
        '',
      );
    }
    if (l.problems.length > 0) out.push(...l.problems.map((p) => `- ${p}`), '');
    if (l.transactions.length > 0) {
      out.push('| Transaction | Role | Tab | Block | Fee (µCCD) | Sponsor share | Energy | µEUR | Calls | Listed | Counted |', '|---|---|---|---:|---:|---:|---:|---:|---:|---|---|');
      for (const t of l.transactions) {
        out.push(`| [${short(t.hash)}](${t.explorer}) | ${t.role} | ${t.tabId ?? ''} | ${t.blockHeight} | ${t.feeMicroCcd} | ${t.sponsorCostMicroCcd} | ${t.energy} | ${t.microEur} | ${t.calls ?? ''} | ${t.listed ? 'yes' : 'no'} | ${t.counted ? 'yes' : 'no'} |`);
      }
      out.push('');
    }
  }
  out.push('## Checks', '');
  for (const c of rec.checks) out.push(`- ${mark(c.ok)} ${c.name}: ${c.detail}`);
  out.push('', '## Where the inputs came from', '', ...rec.sources.map((s) => `- ${s}`), '');
  out.push(`Node: ${rec.node.host}, ${rec.node.reads} reads (${rec.node.retries} asked again after a transient error), at most ${rec.node.concurrency} at once.`, '');
  out.push('Run it again:', '', '```sh', 'pnpm exec tsx scripts/ops/reconcile-euro.ts --indexer ' + rec.indexer.url, '```', '');
  return out.join('\n');
}
