/**
 * READ-ONLY. Records a few real Concordium TESTNET responses for the parser and reader tests:
 * registry invocations (InvokeInstance dry-runs of view entrypoints), instance info, two accounts'
 * credentials, hosted MCP / REST payloads, and one agent card. Nothing here sends a transaction.
 *
 * Usage (from packages/registry): pnpm exec tsx scripts/record-fixtures.ts
 * Writes test/fixtures/testnet-{chain,hosted,cards}.json. Everything recorded is public chain data.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AccountAddress,
  BlockHash,
  ContractAddress,
  Energy,
  InitName,
  isKnown,
  ModuleReference,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';
import {
  agentBadge,
  assertTestnet,
  CIS8,
  CIS8004,
  createTestnetGrpcClient,
  externalKeyId,
  fetchAgentCard,
  formatContractAddress,
  fromHex,
  HostedRegistry,
  parseAgentOfResponse,
  sessionKeyId,
  serializeAgentTokenId,
  serializeExternalKeyId,
  serializeGetMetadataParam,
  toHex,
  type ExternalKeyId,
  type RegistryContract,
} from '../src/index.js';

const OUT = join(import.meta.dirname, '..', 'test', 'fixtures');
const MISSING_TOKEN = 999_999_999n;

/** Agents chosen to cover every AgentView branch (see test/cis8004.test.ts). */
const AGENTS = [1004n, 882n, 44n, 48n, 70n, 7n, MISSING_TOKEN];
const KEYS: { label: string; key: ExternalKeyId }[] = [
  { label: 'active (agent 882 external reference)', key: externalKeyId('solana:devnet', 'ed25519', '34857e4061edfd2199c57641842cc08e73133691a71f2f2ead12777ea215c846') },
  { label: 'revoked', key: externalKeyId('fetchai', 'secp256k1-compressed', '02218027c1fb12cba3a21a4110843b4e79ff56564458742d2a7c780de0d7c99afa') },
  { label: 'unbound ccdtab session key', key: sessionKeyId(new Uint8Array(32)) },
  {
    label: 'uncompressed secp256k1 (agent 7 reference)',
    key: externalKeyId(
      'eip155:1',
      'secp256k1-uncompressed',
      '04187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539862ded8b4cadbdd615fc03ce9894f29c7b7207daec24a182f0cfd62f0d8d13cb',
    ),
  },
];
/** The registry deployer (normal account) and an early initial account (index 13). */
const ACCOUNTS = ['3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB', '3sPayiQEQHrJUpwYUAnYCLWUTkk3JvEW5x6Vn6mD4raBgPAuSp'];

const client = createTestnetGrpcClient({ timeoutMs: 20_000 });
await assertTestnet(client);
const status = await client.getConsensusStatus();
const block = status.lastFinalizedBlock;
const blockHex = BlockHash.toHexString(block);

const invocations: unknown[] = [];
async function record(contract: RegistryContract, entrypoint: string, parameter: Uint8Array, note: string): Promise<void> {
  const method = `${contract.contractName}.${entrypoint}`;
  const res = await client.invokeContract(
    {
      contract: ContractAddress.create(contract.address.index, contract.address.subindex),
      method: ReceiveName.fromString(method),
      parameter: Parameter.fromHexString(toHex(parameter)),
      energy: Energy.create(100_000n),
    },
    block,
  );
  const base = { note, contract: formatContractAddress(contract.address), method, parameter: toHex(parameter) };
  if (res.tag === 'success') {
    invocations.push({ ...base, outcome: 'success', returnValue: res.returnValue ? ReturnValue.toHexString(res.returnValue) : null });
  } else {
    const reason = res.reason;
    const code = isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : null;
    invocations.push({ ...base, outcome: 'failure', rejectReason: code });
  }
}

for (const id of AGENTS) await record(CIS8004, 'agentOf', serializeAgentTokenId(id), `agent ${id}`);
await record(CIS8004, 'agentOf', Uint8Array.of(4, 0xec, 0x03, 0, 0), 'malformed 4-byte token id');
for (const id of [1004n, 882n, 48n, MISSING_TOKEN]) await record(CIS8004, 'getAgentWallet', serializeAgentTokenId(id), `agent ${id}`);
for (const id of [1004n, 882n, MISSING_TOKEN]) await record(CIS8004, 'getAgentWalletNonce', serializeAgentTokenId(id), `agent ${id}`);
await record(CIS8004, 'getMetadata', serializeGetMetadataParam(44n, 'topic'), 'agent 44 key topic');
await record(CIS8004, 'getMetadata', serializeGetMetadataParam(44n, 'not-set'), 'agent 44 unset key');
for (const k of KEYS) await record(CIS8, 'ownerOfKey', serializeExternalKeyId(k.key), k.label);

const instances: unknown[] = [];
for (const c of [CIS8004, CIS8]) {
  const info = await client.getInstanceInfo(ContractAddress.create(c.address.index, c.address.subindex), block);
  instances.push({
    address: formatContractAddress(c.address),
    version: info.version,
    sourceModule: ModuleReference.toHexString(info.sourceModule),
    name: InitName.toString(info.name),
    owner: AccountAddress.toBase58(info.owner),
    methods: info.methods.map((m) => ReceiveName.toString(m)).sort(),
  });
}

const accounts: unknown[] = [];
for (const a of ACCOUNTS) {
  const info = await client.getAccountInfo(AccountAddress.fromBase58(a), block);
  accounts.push({
    accountAddress: AccountAddress.toBase58(info.accountAddress),
    accountIndex: info.accountIndex.toString(),
    accountThreshold: info.accountThreshold,
    accountCredentials: info.accountCredentials,
  });
}

const chain = {
  _comment: 'Read-only recording of public Concordium TESTNET data by scripts/record-fixtures.ts. Do not edit by hand.',
  recordedAt: new Date().toISOString(),
  genesis: BlockHash.toHexString(status.genesisBlock),
  block: blockHex,
  invocations,
  instances,
  accounts,
};
writeFileSync(join(OUT, 'testnet-chain.json'), `${JSON.stringify(chain, null, 2)}\n`);
console.log(`chain: ${invocations.length} invocations, ${instances.length} instances, ${accounts.length} accounts at ${blockHex}`);

// Hosted service: every call goes out with network=testnet (enforced by HostedRegistry).
const hosted = new HostedRegistry({ maxWaitMs: 30_000 });
const badge1004 = agentBadge(1004n);
const hostedOut = {
  _comment: 'Read-only recording of the hosted Agent Registry service (network=testnet) by scripts/record-fixtures.ts.',
  recordedAt: new Date().toISOString(),
  rest: { [`check-badge/${badge1004}`]: (await hosted.checkBadge(badge1004)).raw },
  mcp: {
    'agent_of 1004': await hosted.callTool('agent_of', { token_id: '1004' }),
    'agent_of 999999999': await hosted.callTool('agent_of', { token_id: String(MISSING_TOKEN) }),
    'get_agent_wallet 882': await hosted.callTool('get_agent_wallet', { token_id: '882' }),
    'owner_of_key 882': await hosted.ownerOfKey(KEYS[0]!.key),
    contract_info: await hosted.contractInfo(),
  },
};
await hosted.close();
writeFileSync(join(OUT, 'testnet-hosted.json'), `${JSON.stringify(hostedOut, null, 2)}\n`);
console.log('hosted: recorded');

// One agent card, fetched with the SSRF-safe fetch, stored as exact bytes (base64).
const view = (chain.invocations as { method: string; note: string; returnValue?: string }[]).find(
  (i) => i.method === 'CIS-8004.agentOf' && i.note === 'agent 1004',
);
if (!view?.returnValue) throw new Error('agent 1004 missing');
const agent = parseAgentOfResponse(fromHex(view.returnValue), 1004n);
if (!agent?.agentUri) throw new Error('agent 1004 has no agent_uri');
const card = await fetchAgentCard(agent.agentUri);
if (!card.ok || !card.body) throw new Error(`card fetch failed: ${card.error}`);
const cards = {
  _comment: 'Agent card bytes recorded by scripts/record-fixtures.ts with the SSRF-safe fetch. bodyBase64 is exact.',
  recordedAt: new Date().toISOString(),
  cards: [{ tokenId: '1004', uri: agent.agentUri, status: card.status, bodyBase64: Buffer.from(card.body).toString('base64') }],
};
writeFileSync(join(OUT, 'testnet-cards.json'), `${JSON.stringify(cards, null, 2)}\n`);
console.log(`card: ${card.body.length} bytes from ${agent.agentUri}`);
process.exit(0);
