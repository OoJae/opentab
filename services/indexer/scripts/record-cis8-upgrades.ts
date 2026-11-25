/**
 * READ-ONLY. Records the module history of the testnet CIS-8 registry `<12801,0>` before the
 * tab_bureau init block, and every block in which the registry was upgraded, reduced to RawTx JSON by
 * the gRPC adapter. Each upgrade logged the CIS-8 event tag 234 (`Upgraded`, declared in the event
 * schema of every CIS-8 module before the one tab_bureau pins). Nothing here sends a transaction.
 *
 * Usage (from services/indexer): pnpm exec tsx scripts/record-cis8-upgrades.ts
 * Writes test/fixtures/testnet-cis8-upgrades.json. Everything recorded is public chain data.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TESTNET_CIS8 } from '@opentab/codec';
import { assertTestnet, createTestnetGrpcClient } from '@opentab/registry';
import { GrpcChain } from '../src/chain/grpc.js';
import { Backoff, RetryingChain } from '../src/chain/retry.js';
import { rawTxToJson } from '../src/chain/types.js';
import { creationHeight } from '../src/ingest/startHeights.js';
import deployment from '../../../docs/deployments/testnet.json' with { type: 'json' };

const OUT = join(import.meta.dirname, '..', 'test', 'fixtures', 'testnet-cis8-upgrades.json');

const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
await assertTestnet(grpc);
const chain = new RetryingChain(new GrpcChain(grpc), new Backoff({ onRetry: (e, n, ms) => console.error(`retry ${n} in ${ms} ms: ${String(e)}`) }));

const initHash = await chain.finalizedTxBlock(deployment.initTx);
if (initHash === null) throw new Error('tab_bureau init tx is not finalized');
const bureauInit = (await chain.blockInfo(initHash)).height;
const created = await creationHeight(chain, TESTNET_CIS8, bureauInit);
const moduleAt = async (h: bigint): Promise<string | null> => chain.instanceModule(TESTNET_CIS8, await chain.blockAt(h));

// Bisection between heights with different modules (a module that comes back after another would be missed).
const transitions: { height: bigint; from: string; to: string }[] = [];
async function scan(lo: bigint, mlo: string | null, hi: bigint, mhi: string | null): Promise<void> {
  if (mlo === mhi) return;
  if (hi - lo === 1n) {
    if (mlo === null || mhi === null) throw new Error(`CIS-8 missing at ${mlo === null ? lo : hi}`);
    transitions.push({ height: hi, from: mlo, to: mhi });
    console.error(`upgrade at ${hi}: ${mlo} -> ${mhi}`);
    return;
  }
  const mid = (lo + hi) / 2n;
  const mm = await moduleAt(mid);
  await scan(lo, mlo, mid, mm);
  await scan(mid, mm, hi, mhi);
}
const first = await moduleAt(created);
const last = await moduleAt(bureauInit - 1n);
await scan(created, first, bureauInit - 1n, last);

const blocks = [];
for (const t of transitions) {
  const hash = await chain.blockAt(t.height);
  const info = await chain.blockInfo(hash);
  const txs = await chain.blockItems(hash);
  blocks.push({ height: t.height.toString(), hash, at: info.at, from: t.from, to: t.to, txs: txs.map(rawTxToJson) });
}

writeFileSync(
  OUT,
  `${JSON.stringify(
    {
      _comment: 'READ-ONLY testnet recording (scripts/record-cis8-upgrades.ts): the CIS-8 <12801,0> module history before the tab_bureau init block, and each upgrade block as RawTx JSON.',
      recordedAt: new Date().toISOString(),
      contract: '<12801,0>',
      createdAt: created.toString(),
      createdModule: first,
      bureauInitHeight: bureauInit.toString(),
      moduleBeforeBureauInit: last,
      upgrades: blocks,
    },
    null,
    2,
  )}\n`,
);
console.error(`wrote ${OUT}`);
