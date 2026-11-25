/**
 * Checks every CCDExplorer URL in the committed run records (e2e/runs/*.json):
 *
 *   pnpm exec tsx scripts/ci/check-explorer-links.ts            the URLs are well formed and testnet
 *   pnpm exec tsx scripts/ci/check-explorer-links.ts --online   and every transaction they name is
 *                                                               finalized on testnet, and every URL
 *                                                               answers HTTP 200
 *
 * A well-formed URL is `https://ccdexplorer.io/testnet/<kind>/<id>` with a kind and id the explorer
 * serves: `transaction/<64 hex>`, `account/<base58 address>`, `instance/<index>/<subindex>`,
 * `block/<64 hex>`, `module/<64 hex>`. Mainnet links and other hosts that look like the explorer are
 * refused. The online check reads finalization from the public testnet node, because the explorer
 * is a single-page app that answers 200 for any path.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const EXPLORER = /https?:\/\/(?:www\.)?ccdexplorer\.io\/[^\s"'<>)\]]*/g;
const TESTNET = /^https:\/\/ccdexplorer\.io\/testnet\/(transaction|account|instance|block|module)\/([^?#]+)$/;
const HEX64 = /^[0-9a-f]{64}$/;
const BASE58_ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const INSTANCE = /^(0|[1-9][0-9]{0,19})\/(0|[1-9][0-9]{0,19})$/;

export interface Link {
  readonly file: string;
  readonly url: string;
}

export interface LinkProblem extends Link {
  readonly problem: string;
}

/** Every explorer URL in `text` (JSON or not), deduplicated in order. */
export function explorerUrls(text: string): string[] {
  return [...new Set(text.match(EXPLORER) ?? [])];
}

/** Why `url` is not a well-formed testnet explorer link, or null when it is. */
export function linkProblem(url: string): string | null {
  const m = TESTNET.exec(url);
  if (m === null) return url.includes('/mainnet/') ? 'a mainnet link in a testnet run' : 'not https://ccdexplorer.io/testnet/<kind>/<id>';
  const [, kind, id] = m as unknown as [string, string, string];
  switch (kind) {
    case 'transaction':
    case 'block':
    case 'module':
      return HEX64.test(id) ? null : `${kind} id must be 64 lowercase hex digits`;
    case 'account':
      return BASE58_ACCOUNT.test(id) ? null : 'account id must be a base58 address';
    case 'instance':
      return INSTANCE.test(id) ? null : 'instance id must be <index>/<subindex>';
    default:
      return 'unknown kind';
  }
}

/** The transaction hash a link names, if it names one. */
export function transactionOf(url: string): string | null {
  const m = TESTNET.exec(url);
  return m !== null && m[1] === 'transaction' && HEX64.test(m[2] ?? '') ? (m[2] ?? null) : null;
}

/** Reads every `*.json` in `dir` (none is fine) and returns its links and their format problems. */
export async function scanRuns(dir: string): Promise<{ links: Link[]; problems: LinkProblem[] }> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.json') && !n.endsWith('.tmp.json')).sort();
  const links: Link[] = [];
  const problems: LinkProblem[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const text = await readFile(file, 'utf8');
    try {
      JSON.parse(text);
    } catch {
      problems.push({ file, url: '', problem: 'not JSON' });
      continue;
    }
    for (const url of explorerUrls(text)) {
      links.push({ file, url });
      const problem = linkProblem(url);
      if (problem !== null) problems.push({ file, url, problem });
    }
  }
  return { links, problems };
}

/** Whether a transaction is finalized, from the testnet node (an injectable port for tests). */
export type FinalizedCheck = (txHash: string) => Promise<boolean>;

/** The online checks: each URL answers 200 and each transaction is finalized. */
export async function checkOnline(links: readonly Link[], finalized: FinalizedCheck, fetchImpl: typeof fetch = fetch): Promise<LinkProblem[]> {
  const problems: LinkProblem[] = [];
  for (const link of links) {
    try {
      const res = await fetchImpl(link.url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(15_000) });
      await res.body?.cancel().catch(() => undefined);
      if (res.status !== 200) problems.push({ ...link, problem: `HTTP ${res.status}` });
    } catch {
      problems.push({ ...link, problem: 'unreachable' });
    }
    const tx = transactionOf(link.url);
    if (tx !== null && !(await finalized(tx).catch(() => false))) problems.push({ ...link, problem: 'transaction not finalized on testnet' });
  }
  return problems;
}

async function grpcFinalized(): Promise<FinalizedCheck> {
  const { createTestnetGrpcClient, retryRead } = await import('../../packages/registry/src/index.js');
  const { TransactionHash } = await import('@concordium/web-sdk');
  const grpc = createTestnetGrpcClient({ timeoutMs: 15_000 });
  return async (txHash) => {
    // The public node rate-limits a run of reads (HTTP 429); a transient failure is asked again
    // (the verify kit's budget: 12 attempts within 60 s) instead of reporting the link unfinalized.
    const status = await retryRead(() => grpc.getBlockItemStatus(TransactionHash.fromHexString(txHash)), {
      label: `getBlockItemStatus ${txHash}`,
      attempts: 12,
      budgetMs: 60_000,
    });
    return status.status === 'finalized';
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { online: { type: 'boolean', default: false }, dir: { type: 'string' } }, strict: true });
  const dir = values.dir ?? path.resolve(import.meta.dirname, '..', '..', 'e2e', 'runs');
  const { links, problems } = await scanRuns(dir);
  if (values.online && problems.length === 0) problems.push(...(await checkOnline(links, await grpcFinalized())));
  for (const p of problems) process.stderr.write(`${path.relative(process.cwd(), p.file)}: ${p.url} ${p.problem}\n`);
  process.stdout.write(`${links.length} CCDExplorer link(s) in ${dir}: ${problems.length === 0 ? 'ok' : `${problems.length} problem(s)`}\n`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main();
}
