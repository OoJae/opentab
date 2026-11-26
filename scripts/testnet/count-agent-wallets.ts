/**
 * Counts, read-only, the Active testnet agents whose agentWallet is set and is another account than
 * their owner: the figure the agentWallet guide states (apps/web/src/guides/walletCount.ts). It
 * sends nothing and reads no key.
 *
 *   pnpm exec tsx scripts/testnet/count-agent-wallets.ts [--indexer <url>] [--concurrency <n>] [--json]
 *
 * Method: the node's last finalized block is fixed first, and every count is of that block. The
 * script checks the node is on testnet and that both registries run the pinned modules, then reads
 * CIS-8004 `agentOf` for token 0, 1, 2, … until three ids in a row answer "no such agent" (the
 * registry numbers agents from 0 with no gaps; a revoked agent still answers). Agents of team
 * accounts (docs/provenance.md) are counted as ours. The OpenTab indexer's list
 * (`GET <indexer>/v1/agents`, every page) is compared with the chain, and the differences are
 * counted by kind (wallet-census.ts): the indexer may be a block or two past the census block.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BlockHash } from '@concordium/web-sdk';
import { IndexerClient } from '../../packages/indexer-client/src/index.js';
import { createTestnetGrpcClient, isAccountAlias, RegistryReader, retryRead } from '../../packages/registry/src/index.js';
import { parseProvenance } from '../../services/indexer/src/provenance.js';
import { type CensusAgent, census, differenceCounts, type IndexedAgent, indexerDifferences } from './wallet-census.js';

const REPO = join(import.meta.dirname, '..', '..');
/** Ids in a row that must answer "no such agent" before the census stops. */
const END_RUN = 3;

const { values: args } = parseArgs({
  options: {
    indexer: { type: 'string', default: 'https://index.useopentab.com' },
    concurrency: { type: 'string', default: '4' },
    json: { type: 'boolean', default: false },
  },
});
const concurrency = Number(args.concurrency);
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw new Error('--concurrency must be an integer from 1 to 16');
const log = (line: string): void => void process.stderr.write(`${line}\n`);

const client = createTestnetGrpcClient({ timeoutMs: 20_000 });
const reader = new RegistryReader(client, { moduleCheck: 'off' });
await retryRead(() => reader.assertTestnet(), { label: 'genesis check' });
const status = await retryRead(() => client.getConsensusStatus(), { label: 'consensus status' });
const blockHash = BlockHash.toHexString(status.lastFinalizedBlock);
const block = await retryRead(() => client.getBlockInfo(status.lastFinalizedBlock), { label: 'block info' });
await retryRead(() => reader.assertModules({ blockHash }), { label: 'module check' });
log(`census at block ${block.blockHeight} (${blockHash}, ${block.blockSlotTime.toISOString()})`);

/** agentOf for one id at the census block; null when there is no such agent. */
async function agentAt(tokenId: bigint): Promise<CensusAgent | null> {
  const view = await retryRead(() => reader.agentOf(tokenId, { blockHash }), { label: `agentOf ${tokenId}`, attempts: 8, budgetMs: 60_000 });
  return view === null ? null : { tokenId, owner: view.ownerAccount, agentWallet: view.agentWallet, status: view.status };
}

const agents: CensusAgent[] = [];
let next = 0n;
let missingInARow = 0;
while (missingInARow < END_RUN) {
  const ids = Array.from({ length: concurrency }, (_, i) => next + BigInt(i));
  next += BigInt(concurrency);
  for (const [i, a] of (await Promise.all(ids.map(agentAt))).entries()) {
    if (a === null) {
      missingInARow++;
      continue;
    }
    if (missingInARow > 0) throw new Error(`agent ${ids[i]} exists after ${missingInARow} missing id(s): the registry has gaps, so this census would stop early`);
    agents.push(a);
  }
  if (agents.length % 200 < concurrency) log(`  ${agents.length} agents read`);
}

const team = parseProvenance(readFileSync(join(REPO, 'docs', 'provenance.md'), 'utf8')).addresses;
const totals = census(agents, team, isAccountAlias);

const indexer = new IndexerClient({ baseUrl: args.indexer, timeoutMs: 20_000 });
const indexed: IndexedAgent[] = [];
for (let cursor: string | undefined; ; ) {
  const page = await indexer.agents({ limit: 500, ...(cursor === undefined ? {} : { cursor }) });
  indexed.push(...page.items);
  if (page.next === null) break;
  cursor = page.next;
}
const differences = indexerDifferences(agents, indexed);
const counts = differenceCounts(differences);

const result = {
  countedAt: block.blockSlotTime.toISOString(),
  blockHeight: block.blockHeight.toString(),
  blockHash,
  ...totals,
  indexer: { url: indexer.baseUrl, listed: indexed.length, differenceCounts: counts, differences: differences.map((d) => d.text) },
};
/** At most this many differences of one kind are printed as text; --json has them all. */
const SHOWN = 5;
const t = totals;
const text = args.json
  ? JSON.stringify(result, null, 2)
  : [
      `At block ${result.blockHeight} (${result.countedAt}):`,
      `  ${t.registered} agents registered, ${t.active} Active`,
      `  ${t.separate} Active agents have an agentWallet that is not their owner: ${t.separateOurs} ours, ${t.separateOthers} of ${t.separateOtherOwners} other owners`,
      `  ${t.walletIsOwner} name the owner itself, ${t.walletIsAlias} an alias of the owner, ${t.noWallet} have no agentWallet`,
      `  separate: ${t.separateTokens.join(', ')}`,
      `  the indexer lists ${indexed.length} agents; ${differences.length === 0 ? 'it agrees with the chain' : `${differences.length} difference(s)`}`,
      ...Object.entries(counts).flatMap(([kind, n]) => {
        const of = differences.filter((d) => d.kind === kind);
        return [`    ${kind}: ${n}`, ...of.slice(0, SHOWN).map((d) => `      ${d.text}`), ...(n > SHOWN ? [`      … and ${n - SHOWN} more (--json lists them all)`] : [])];
      }),
    ].join('\n');
// Exit once the output is written: stdout may be a pipe, which Node writes asynchronously, and the
// gRPC channel would otherwise keep the process alive.
process.stdout.write(`${text}\n`, () => process.exit(0));
