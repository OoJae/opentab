/**
 * READ-ONLY. Records real Concordium TESTNET data for the indexer tests: whole blocks reduced to
 * RawTx JSON by the gRPC adapter (CIS-8004 registrations and transfers, a revocation, the tab_bureau
 * init, CIS-8 registrations located through the CIS-8 `view`), hosted indexer histories, and
 * tab_bureau / CIS-8 view return values. Nothing here sends a transaction.
 *
 * Usage (from services/indexer): pnpm exec tsx scripts/record-fixtures.ts
 * Writes test/fixtures/testnet-{blocks,hosted,views}.json. Everything recorded is public chain data.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUREAU_CONTRACT_NAME,
  encodeCapOfParams,
  encodeOwnerOfKeyParams,
  encodeStandingOfParams,
  encodeWith,
  accountAddressFromBase58,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { assertTestnet, createTestnetGrpcClient } from '@opentab/registry';
import { Cis8Reader, cis8ViewResult } from '../src/bureau/reader.js';
import { GrpcChain } from '../src/chain/grpc.js';
import { Backoff, RetryingChain } from '../src/chain/retry.js';
import { rawTxToJson } from '../src/chain/types.js';
import { BlockLocator } from '../src/ingest/cis8Backfill.js';
import deployment from '../../../docs/deployments/testnet.json' with { type: 'json' };

const OUT = join(import.meta.dirname, '..', 'test', 'fixtures');
const HOSTED = 'https://agent-registry-indexer.concordium.com';
const BUREAU = { index: BigInt(deployment.instance.index), subindex: BigInt(deployment.instance.subindex) };

const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
await assertTestnet(grpc);
const chain = new RetryingChain(new GrpcChain(grpc), new Backoff({ onRetry: (e, n, ms) => console.error(`retry ${n} in ${ms} ms: ${String(e)}`) }));
const cis8 = new Cis8Reader(chain, TESTNET_CIS8);

async function block(height: bigint, note: string): Promise<unknown> {
  const hash = await chain.blockAt(height);
  const info = await chain.blockInfo(hash);
  const txs = await chain.blockItems(hash);
  const rates = await chain.rates(hash);
  console.error(`block ${height}: ${txs.length} account transactions (${note})`);
  return {
    note,
    height: height.toString(),
    hash,
    at: info.at,
    rates: { numerator: rates.microCcdPerEuro.numerator.toString(), denominator: rates.microCcdPerEuro.denominator.toString() },
    txs: txs.map(rawTxToJson),
  };
}

const initHash = await chain.finalizedTxBlock(deployment.initTx);
if (initHash === null) throw new Error('tab_bureau init tx is not finalized');
const initHeight = (await chain.blockInfo(initHash)).height;

// CIS-8 registrations at the block before the bureau, located by their last_updated time.
const regs = await cis8.registrations(await chain.blockAt(initHeight - 1n));
const locator = new BlockLocator(chain);
const cis8Start = 43_395_585n;
const picks = [regs.find((r) => r.status === 'Active' && r.externalKey.namespace === 'solana:devnet'), regs.find((r) => r.status === 'Revoked')].filter(
  (r) => r !== undefined,
);
const cis8Blocks: unknown[] = [];
for (const r of picks) {
  const h = await locator.byTime(Number(r.lastUpdated), cis8Start, initHeight - 1n);
  if (h === null) throw new Error(`no block at ${r.lastUpdated}`);
  cis8Blocks.push(await block(h, `CIS-8 ${r.status} ${r.externalKey.namespace} key, located by last_updated`));
}

const blocks = [
  await block(50_388_609n, 'CIS-8004 token 1004: Mint, Registered, AgentWalletSet'),
  await block(44_084_525n, 'CIS-8004 token 48: Transfer, ExternalReferenceSet, AgentWalletSet'),
  await block(44_087_406n, 'CIS-8004 token 48: Revoked'),
  await block(initHeight, 'tab_bureau init'),
  ...cis8Blocks,
];
writeFileSync(
  join(OUT, 'testnet-blocks.json'),
  `${JSON.stringify({ _comment: 'Read-only recording of Concordium testnet blocks, reduced to RawTx by GrpcChain (scripts/record-fixtures.ts).', recordedAt: new Date().toISOString(), bureauInitHeight: initHeight.toString(), blocks }, null, 2)}\n`,
);

// Hosted indexer.
async function hosted(path: string): Promise<unknown> {
  const res = await fetch(`${HOSTED}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}
writeFileSync(
  join(OUT, 'testnet-hosted.json'),
  `${JSON.stringify(
    {
      _comment: 'Read-only recording of the hosted agent-registry-indexer (network=testnet) by scripts/record-fixtures.ts.',
      recordedAt: new Date().toISOString(),
      status: await hosted('/status'),
      agents: await hosted('/agents?network=testnet&limit=3&offset=0'),
      history: {
        '1004': await hosted('/agents/1004/history?network=testnet'),
        '48': await hosted('/agents/48/history?network=testnet'),
        '882': await hosted('/agents/882/history?network=testnet'),
      },
    },
    null,
    2,
  )}\n`,
);

// Views at the last finalized block.
const tip = await chain.lastFinalizedHeight();
const tipHash = await chain.blockAt(tip);
const deployer = { kind: 'account' as const, account: accountAddressFromBase58(deployment.admin) };
const bureauView = (ep: string, p: Uint8Array): Promise<Uint8Array> => chain.invoke(BUREAU, `${BUREAU_CONTRACT_NAME}.${ep}`, p, tipHash);
const standingOf = await bureauView('standingOf', encodeStandingOfParams(deployer));
const capOf = await bureauView('capOf', encodeCapOfParams({ key: deployer, tier: 0 }));
const pickKey = picks[0]?.externalKey ?? null;
const ownerOfKey = pickKey === null ? null : await chain.invoke(TESTNET_CIS8, 'CIS-8.ownerOfKey', encodeOwnerOfKeyParams(pickKey), tipHash);
writeFileSync(
  join(OUT, 'testnet-views.json'),
  `${JSON.stringify(
    {
      _comment: 'Read-only view invocations on testnet by scripts/record-fixtures.ts.',
      recordedAt: new Date().toISOString(),
      block: { height: tip.toString(), hash: tipHash },
      bureau: `<${BUREAU.index},${BUREAU.subindex}>`,
      cis8004: `<${TESTNET_CIS8004.index},${TESTNET_CIS8004.subindex}>`,
      standingOfDeployer: toHex(standingOf),
      capOfDeployerT0: toHex(capOf),
      cis8ViewCount: regs.length,
      cis8ViewFirstThree: toHex(encodeWith(cis8ViewResult, { registrations: regs.slice(0, 3), genesis: testnetGenesis(), admin: null })),
      ownerOfKey: pickKey === null || ownerOfKey === null ? null : { key: { namespace: pickKey.namespace, keyType: pickKey.keyType, publicKey: toHex(pickKey.publicKey) }, result: toHex(ownerOfKey) },
    },
    null,
    2,
  )}\n`,
);
console.error('done');
process.exit(0);
