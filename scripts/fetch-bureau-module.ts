/**
 * Read-only: fetch the module the live tab_bureau instance runs on Concordium testnet, so that
 * contracts/tab_bureau/tests/upgrade.rs can upgrade from the exact deployed bytes. It reads the
 * instance and its module reference from docs/deployments/testnet.json, checks that the instance
 * runs that module at the last finalized block, that the module reference recomputed from the
 * fetched source (SHA-256 of the versioned module bytes) equals it, and writes
 * contracts/tab_bureau/tests/fixtures/tab_bureau-<first 8 hex of the ref>.wasm.v1 and
 * contracts/tab_bureau/tests/fixtures/bureau-module.json. It sends nothing and reads no key.
 *
 * Usage: pnpm exec tsx scripts/fetch-bureau-module.ts
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BlockHash, calculateModuleReference, ContractAddress, InitName, ModuleReference, ReceiveName, versionedModuleSourceToBuffer } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const REPO = join(import.meta.dirname, '..');
const OUT = join(REPO, 'contracts', 'tab_bureau', 'tests', 'fixtures');
const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';

const record = JSON.parse(readFileSync(join(REPO, 'docs', 'deployments', 'testnet.json'), 'utf8')) as {
  instance: { index: string; subindex: string };
  moduleRef: string;
};
const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 60_000 });

const status = await client.getConsensusStatus();
const genesis = BlockHash.toHexString(status.genesisBlock);
if (genesis !== TESTNET_GENESIS) throw new Error(`not testnet: genesis ${genesis}`);
const block = status.lastFinalizedBlock;
const address = ContractAddress.create(BigInt(record.instance.index), BigInt(record.instance.subindex));
const info = await client.getInstanceInfo(address, block);
const running = ModuleReference.toHexString(info.sourceModule);
if (running !== record.moduleRef) throw new Error(`<${record.instance.index},${record.instance.subindex}> runs ${running}, docs/deployments/testnet.json says ${record.moduleRef}`);

const source = await client.getModuleSource(info.sourceModule, block);
const computed = ModuleReference.toHexString(calculateModuleReference(source));
const bytes = versionedModuleSourceToBuffer(source);
const fileSha = createHash('sha256').update(bytes).digest('hex');
if (computed !== record.moduleRef || fileSha !== record.moduleRef) {
  throw new Error(`module ref mismatch: recorded ${record.moduleRef}, computed ${computed}, file sha256 ${fileSha}`);
}
const file = `tab_bureau-${record.moduleRef.slice(0, 8)}.wasm.v1`;
writeFileSync(join(OUT, file), bytes);
const manifest = {
  fetchedAt: new Date().toISOString(),
  network: 'testnet',
  genesisBlock: genesis,
  atBlock: BlockHash.toHexString(block),
  instance: `<${record.instance.index},${record.instance.subindex}>`,
  contractName: InitName.toString(info.name),
  moduleRef: record.moduleRef,
  moduleRefMethod: 'sha256 of the versioned module bytes (the .wasm.v1 file)',
  file,
  bytes: bytes.length,
  methods: info.methods.map((m) => ReceiveName.toString(m)).sort(),
};
writeFileSync(join(OUT, 'bureau-module.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`${manifest.instance} runs ${record.moduleRef} (${bytes.length} bytes, ${info.methods.length} entrypoints) at ${manifest.atBlock}`);
console.log(`wrote ${join(OUT, file)} and bureau-module.json`);
