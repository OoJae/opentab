/**
 * Builds the `opentab-evidence/v1` record of the hosted agents' activity (not CI) from a spec that
 * lists transaction hashes (e2e/testnet/src/hosted.ts says what is read and how it is labelled):
 *
 *   pnpm exec tsx scripts/evidence/hosted-bundle.ts scripts/evidence/hosted-2026-11-25.json
 *   pnpm exec tsx scripts/evidence/hosted-bundle.ts <spec.json> --out-dir <dir>   (default e2e/runs)
 *   pnpm exec tsx scripts/evidence/hosted-bundle.ts <spec.json> --dry-run         prints, writes nothing
 *
 * It writes `<id>.json` and its Markdown companion `<id>.md`, where the id is
 * `YYYY-MM-DD-hosted-HHMMSSZ` (the newest transaction's block time, so a rebuild names the same
 * files). Then re-check the record against a node:
 *
 *   pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/<id>.json"
 *
 * Read-only: public testnet node reads (transactions, tabOf, lineOf), docs/provenance.md for the
 * team accounts' names (an account it marks STAGED is named "<label> (STAGED)"),
 * docs/deployments/testnet.json for the agents it marks `staged` (the build fails when the spec does
 * not name such an agent STAGED), and the receipt-log files the spec names. It sends nothing and
 * reads no key.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fromHex, type LineView, type TabView } from '@opentab/codec';
import { Chain, type TxFacts } from '../../e2e/testnet/src/chain.js';
import { BUREAU } from '../../e2e/testnet/src/config.js';
import { assertTestnetGenesis, testnetNode } from '../../e2e/testnet/src/grpc.js';
import { hostedEvidence, hostedMarkdown, hostedSpecSchema, lineAnchors, referencedIds, stagedTokensOf, teamAccountNames } from '../../e2e/testnet/src/hosted.js';
import { parseReceiptLog } from '../../packages/cli/src/bundle.js';
import { inferKind } from '../../packages/cli/src/verify/tx.js';
import { parseProvenance } from '../../services/indexer/src/provenance.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'out-dir': { type: 'string' }, 'dry-run': { type: 'boolean', default: false } },
    strict: true,
  });
  const specPath = positionals[0];
  if (specPath === undefined || positionals.length !== 1) {
    process.stderr.write('usage: hosted-bundle.ts <spec.json> [--out-dir <dir>] [--dry-run]\n');
    return 2;
  }
  const spec = hostedSpecSchema.parse(JSON.parse(await readFile(specPath, 'utf8')));
  // Receipt logs the spec names, repository-relative (strictly parsed: a malformed log stops the build).
  const receipts = await Promise.all((spec.receipts ?? []).map(async (file) => parseReceiptLog(new Uint8Array(await readFile(path.join(ROOT, file))))));
  const provenanceMd = await readFile(path.join(ROOT, 'docs', 'provenance.md'), 'utf8');
  const accountNames = teamAccountNames(parseProvenance(provenanceMd).accounts, provenanceMd);
  const stagedTokens = stagedTokensOf(JSON.parse(await readFile(path.join(ROOT, 'docs', 'deployments', 'testnet.json'), 'utf8')));

  const grpc = testnetNode({ onRetry: (n, e) => process.stderr.write(`node read retried (${n}): ${e instanceof Error ? e.message : String(e)}\n`) });
  const genesis = await assertTestnetGenesis(grpc);
  const chain = new Chain(grpc);

  const txs = new Map<string, TxFacts>();
  const read = async (hash: string): Promise<TxFacts> => {
    const known = txs.get(hash);
    if (known !== undefined) return known;
    // Finalized long ago: a short wait is enough, and a hash that is not finalized fails the build.
    const tx = await chain.tx(hash, 20_000);
    txs.set(hash, tx);
    process.stderr.write(`read ${hash} (block ${tx.blockHeight})\n`);
    return tx;
  };
  for (const t of spec.transactions) {
    const tx = await read(t.hash);
    const anchors = lineAnchors(tx, BUREAU);
    if (anchors !== null) {
      await read(anchors.vra);
      await read(anchors.vaa);
    }
  }

  const { lineIds, tabIds } = referencedIds(txs.values());
  const tabs = new Map<bigint, TabView>();
  for (const id of tabIds) {
    const view = await chain.tabOf(id);
    if (view === null) throw new Error(`tabOf(${id}) is empty`);
    tabs.set(id, view);
  }
  const lines = new Map<bigint, LineView>();
  for (const id of new Set([...lineIds, ...[...tabs.values()].map((t) => t.lineId)])) {
    const view = await chain.lineOf(id);
    if (view === null) throw new Error(`lineOf(${id}) is empty`);
    lines.set(id, view);
  }

  const evidence = hostedEvidence({
    spec,
    txs,
    lines,
    tabs,
    accountNames,
    genesis: fromHex(genesis, 32),
    bureau: BUREAU,
    generatedAt: new Date().toISOString(),
    kindOf: inferKind,
    receipts,
    stagedTokens,
  });
  const json = `${JSON.stringify(evidence.bundle, null, 2)}\n`;
  const md = hostedMarkdown(evidence, { bureau: BUREAU, accountNames, agents: spec.agents });
  const id = evidence.summary.runId;
  process.stdout.write(`${id}: ${evidence.bundle.run.label ?? ''}\n`);
  if (values['dry-run']) {
    process.stdout.write(md);
    return 0;
  }
  const outDir = path.resolve(values['out-dir'] ?? path.join(ROOT, 'e2e', 'runs'));
  await mkdir(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `${id}.json`);
  await writeFile(jsonPath, json);
  await writeFile(path.join(outDir, `${id}.md`), md);
  process.stdout.write(`wrote ${jsonPath} and ${id}.md\nre-check: pnpm --dir packages/cli opentab verify demo --bundle "${jsonPath}"\n`);
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main();
}
