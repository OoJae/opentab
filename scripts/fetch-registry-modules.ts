/**
 * Read-only: fetch the live CIS-8004 (Agent Registry) and CIS-8 (External Key Registry)
 * modules from Concordium testnet, so tab_bureau's integration tests run against the exact
 * bytes deployed on-chain. Writes contracts/tab_bureau/tests/fixtures/{*.wasm.v1, *.schema.bin,
 * registry-modules.json}.
 *
 * Usage: pnpm registry:fetch
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BlockHash,
  ContractAddress,
  InitName,
  ModuleReference,
  ReceiveName,
  calculateModuleReference,
  getEmbeddedModuleSchema,
  versionedModuleSourceToBuffer,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';

const OUT = join(import.meta.dirname, '..', 'contracts', 'tab_bureau', 'tests', 'fixtures');
const REGISTRIES = [
  { label: 'cis8004', index: 12802n },
  { label: 'cis8', index: 12801n },
] as const;

const client = new ConcordiumGRPCNodeClient(
  'grpc.testnet.concordium.com',
  20000,
  credentials.createSsl(),
  { timeout: 20_000 },
);

const status = await client.getConsensusStatus();
const block = status.lastFinalizedBlock;
const manifest: Record<string, unknown> = {
  fetchedAt: new Date().toISOString(),
  network: 'testnet',
  genesisBlock: BlockHash.toHexString(status.genesisBlock),
  atBlock: BlockHash.toHexString(block),
  contracts: {},
};

mkdirSync(OUT, { recursive: true });
for (const { label, index } of REGISTRIES) {
  const address = ContractAddress.create(index, 0n);
  const info = await client.getInstanceInfo(address, block);
  const source = await client.getModuleSource(info.sourceModule, block);
  const computedRef = ModuleReference.toHexString(calculateModuleReference(source));
  const moduleRef = ModuleReference.toHexString(info.sourceModule);
  if (computedRef !== moduleRef) {
    throw new Error(`${label}: module ref mismatch (${computedRef} != ${moduleRef})`);
  }
  writeFileSync(join(OUT, `${label}.wasm.v1`), versionedModuleSourceToBuffer(source));
  const schema = await getEmbeddedModuleSchema(source);
  if (schema) writeFileSync(join(OUT, `${label}.schema.bin`), new Uint8Array(schema.buffer));
  (manifest.contracts as Record<string, unknown>)[label] = {
    address: `<${index},0>`,
    moduleRef,
    moduleVersion: source.version,
    contractName: InitName.toString(info.name),
    methods: info.methods.map((m) => ReceiveName.toString(m)).sort(),
    schema: schema ? { type: schema.type, version: schema.type === 'unversioned' ? schema.version : null } : null,
  };
  console.log(`${label}: ${InitName.toString(info.name)} module ${moduleRef} (${info.methods.length} methods)`);
}

writeFileSync(join(OUT, 'registry-modules.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`genesis ${manifest.genesisBlock}`);
console.log(`wrote ${OUT}`);
