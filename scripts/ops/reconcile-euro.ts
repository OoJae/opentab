/**
 * Recomputes, read-only, the web dashboard's € figures from the chain: the three per-call lines of
 * `GET /v1/metrics/ledger` (exact, steadyStateTab, firstCycleAllIn) and the "N× lower" ratio of the
 * first two, each compared with the dashboard within a tolerance (default ±1 %). It sends nothing and
 * reads no key.
 *
 *   pnpm exec tsx scripts/ops/reconcile-euro.ts [--indexer <url>] [--out-dir <dir>] [--concurrency <1-3>] [--tolerance <percent>]
 *
 * It reads `/healthz`, the ledger, the summary and `/healthz` again from the indexer (default
 * https://index.useopentab.com), then from the public testnet node, at most three reads at once with
 * retries: each listed transaction (fees, energy, sponsor, kind, settleTab close, bureau events), the
 * chain parameters of each block, and `tabOf` / `lineOf` for every tab and line at the reference block
 * (the follower's height after the figures were read) and before each settlement. A line whose list
 * holds fewer hashes than its transaction count is reported as "sampled k of n" and fails: its figure
 * cannot be recomputed. The pure part is scripts/ops/reconcile/ (infra/test/reconcileEuro.test.ts).
 *
 * Writes `<out-dir>/<UTC date>-euro-reconcile-<HHMMSS>Z.json` (`opentab-euro-reconcile/v1`) and a
 * `.md` companion (default out-dir e2e/runs), and prints the report. Exit codes: 0 every figure and
 * check passed, 1 one did not, 2 usage.
 */
import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { IndexerClient } from '../../packages/indexer-client/src/index.js';
import { assertTestnet, closeGrpcClient, createTestnetGrpcClient, retryRead, TESTNET_GENESIS, TESTNET_GRPC_HOST } from '../../packages/registry/src/index.js';
import { microCcdToMicroEur } from '../../services/indexer/src/metrics/eur.js';
import { labelled, parseProvenance } from '../../services/indexer/src/provenance.js';
import { decimal, parseDecimal } from './reconcile/euro.js';
import { NodeChain } from './reconcile/node.js';
import { markdownReport, reconcileId, recordOf, textReport } from './reconcile/report.js';
import { runReconcile } from './reconcile/run.js';

const REPO = path.resolve(import.meta.dirname, '..', '..');
export const USAGE = 'usage: pnpm exec tsx scripts/ops/reconcile-euro.ts [--indexer <url>] [--out-dir <dir>] [--concurrency <1-3>] [--tolerance <percent>]';

const log = (line: string): void => void process.stderr.write(`${line}\n`);

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        indexer: { type: 'string', default: 'https://index.useopentab.com' },
        'out-dir': { type: 'string', default: path.join(REPO, 'e2e', 'runs') },
        concurrency: { type: 'string', default: '3' },
        tolerance: { type: 'string', default: '1' },
      },
      strict: true,
    }));
  } catch (e) {
    log(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
    return 2;
  }
  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3) {
    log(`--concurrency must be 1, 2 or 3\n${USAGE}`);
    return 2;
  }
  if (!/^\d+(\.\d+)?$/.test(values.tolerance) || Number(values.tolerance) <= 0) {
    log(`--tolerance must be a positive percentage such as 1 or 0.5\n${USAGE}`);
    return 2;
  }
  const tolerance = parseDecimal(values.tolerance);

  const deployment = JSON.parse(readFileSync(path.join(REPO, 'docs', 'deployments', 'testnet.json'), 'utf8')) as { instance: { index: string; subindex: string } };
  const bureau = { index: BigInt(deployment.instance.index), subindex: BigInt(deployment.instance.subindex) };
  const provenance = parseProvenance(readFileSync(path.join(REPO, 'docs', 'provenance.md'), 'utf8'));
  const sponsors = new Set(labelled(provenance, 'SPONSOR'));

  const client = createTestnetGrpcClient({ timeoutMs: 20_000 });
  try {
    await retryRead(() => assertTestnet(client), { label: 'genesis check', attempts: 8, budgetMs: 60_000 });
    const chain = new NodeChain(client, bureau, {
      concurrency,
      onRetry: (info) => log(`  ${info.label}: asked again in ${info.delayMs} ms (attempt ${info.attempt})`),
    });
    const indexer = new IndexerClient({ baseUrl: values.indexer, timeoutMs: 20_000 });
    const result = await runReconcile(indexer, chain, {
      sponsors,
      tolerancePercent: tolerance,
      indexerHelper: (fee, rate) => microCcdToMicroEur(fee, { microCcdPerEuro: rate }),
      log,
    });
    const id = reconcileId(new Date(result.generatedAt));
    const record = recordOf(result, {
      id,
      genesis: TESTNET_GENESIS,
      bureau: `<${bureau.index},${bureau.subindex}>`,
      tolerancePercent: decimal(tolerance, 2),
      node: { host: TESTNET_GRPC_HOST, ...chain.stats(), concurrency },
    });
    const outDir = path.resolve(values['out-dir']);
    await mkdir(outDir, { recursive: true });
    // Written as <id>.tmp.<ext> and renamed, so a reader never sees half a file (the link check skips *.tmp.json).
    const write = async (ext: 'json' | 'md', text: string): Promise<string> => {
      const file = path.join(outDir, `${id}.${ext}`);
      const tmp = path.join(outDir, `${id}.tmp.${ext}`);
      await writeFile(tmp, text);
      await rename(tmp, file);
      return file;
    };
    const json = await write('json', `${JSON.stringify(record, null, 2)}\n`);
    const md = await write('md', markdownReport(record));
    const shown = (file: string): string => (path.relative(process.cwd(), file).startsWith('..') ? file : path.relative(process.cwd(), file));
    process.stdout.write(`${textReport(record)}\n\nWrote ${shown(json)} and ${shown(md)}\n`);
    return result.verdict === 'pass' ? 0 : 1;
  } finally {
    closeGrpcClient(client);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const code = await main();
  // Exit once the output is written: stdout may be a pipe, which Node writes asynchronously.
  process.stdout.write('', () => process.exit(code));
}
