/**
 * Live spikes S1 and S2 on testnet, from the CI accounts only:
 *
 *   S1  register the agent "opentab-ci-probe" from CI_OWNER (placeholder URI, re-pinned later) and
 *       set its agentWallet to CI_WALLET with the raw ed25519 proof over the 162-byte message;
 *   S2  bind a fresh keyd session key under `ccdtab:session-v1` from CI_OWNER (registerExternalKey,
 *       proof scheme `solana-ed25519`).
 *
 * Both run through @opentab/onboard (dry run first, energy + 20 %, MCP cross-checks, finalization,
 * event checks), then are confirmed with read-only calls, and the result is written to
 * docs/deployments/testnet-spikes.json.
 *
 *   pnpm exec tsx scripts/testnet/spike-registry.ts            dry run: prints the plan, sends nothing
 *   pnpm exec tsx scripts/testnet/spike-registry.ts --execute  sends (at most 3 builds per step)
 *
 * Keys: <OPENTAB_KEYS_DIR or ~/opentab-keys>/CI_OWNER.export and CI_WALLET.export are loaded by
 * path and never printed. The session key lives in KEYD_KEY_DIR (default ~/.opentab/keyd-ci).
 * The resumable plan is kept at --plan (default <tmpdir>/opentab-spike-registry.plan.json).
 */
import { writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { contractAddress } from '../../packages/codec/src/index.js';
import {
  agentBadge,
  createTestnetGrpcClient,
  HostedRegistry,
  RegistryReader,
  sessionKeyId,
} from '../../packages/registry/src/index.js';
import {
  checkFunding,
  createPlan,
  DirCardStore,
  explorerAccount,
  explorerAgentToken,
  explorerTx,
  FilePlanStore,
  GrpcOnboardChain,
  HostedRegistryMcp,
  KeydSessionKeys,
  KeyFileOwnerSigner,
  KeyFileWalletProver,
  Onboarder,
  type Plan,
  planSummary,
  SafeCardFetcher,
} from '../../packages/onboard/src/index.js';

const CI_OWNER = '3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP';
const CI_WALLET = '4jynW1xpkbChDBbbsSsJTkqzwAZtLvAQemVdLsU5wAiQaPEDF1';
const PLACEHOLDER_URI = 'https://ci.opentab.invalid/cards/probe.json';
const BUREAU = contractAddress(13064n, 0n);
const CIS8004 = contractAddress(12802n, 0n);
const OUT = join(import.meta.dirname, '..', '..', 'docs', 'deployments', 'testnet-spikes.json');

const { values } = parseArgs({
  options: { execute: { type: 'boolean', default: false }, plan: { type: 'string' } },
  strict: true,
});
const keysDir = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
const keydDir = process.env.KEYD_KEY_DIR ?? join(homedir(), '.opentab', 'keyd-ci');
const store = new FilePlanStore(values.plan ?? join(tmpdir(), 'opentab-spike-registry.plan.json'));

const plan: Plan =
  (await store.load()) ??
  createPlan(
    {
      name: 'opentab-ci-probe',
      description: 'OpenTab CI probe agent on testnet, used by nightly checks. Not a service.',
      skills: [],
      role: 'buyer',
      owner: CI_OWNER,
      agentWallet: CI_WALLET,
      publicBaseUrl: 'https://ci.opentab.invalid',
      sessionKey: { name: 'ci-probe', role: 'buyer' },
      register: { uri: PLACEHOLDER_URI, metadataHash: null },
      steps: ['register', 'setAgentWallet', 'sessionKey'],
    },
    { bureau: BUREAU },
  );
await store.save(plan);
console.log(planSummary(plan).join('\n'));
if (!values.execute) {
  console.log('\ndry run: nothing sent. Re-run with --execute to send.');
  process.exit(0);
}

const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
const reader = new RegistryReader(grpc);
const chain = new GrpcOnboardChain(grpc, reader);
const funding = await checkFunding(chain, plan);
console.log(`\nCI_OWNER balance ${funding.balance} microCCD (${funding.ok ? 'enough' : 'too low'})`);
if (!funding.ok) {
  console.error('fund CI_OWNER from the testnet faucet first');
  process.exit(1);
}

const hosted = new HostedRegistry();
const signer = await KeyFileOwnerSigner.fromFile(join(keysDir, 'CI_OWNER.export'));
const walletProver = await KeyFileWalletProver.fromFile(join(keysDir, 'CI_WALLET.export'));
let result;
try {
  const onboarder = new Onboarder({
    chain,
    mcp: new HostedRegistryMcp(hosted),
    signer,
    walletProver,
    keys: new KeydSessionKeys(keydDir),
    cards: new DirCardStore(join(tmpdir(), 'opentab-spike-cards')),
    fetchCard: new SafeCardFetcher(),
    store,
    maxAttempts: 3,
    log: (e) => console.log(`[${e.step}] ${e.message}${e.txHash === undefined ? '' : ` ${explorerTx(e.txHash)}`}`),
  });
  result = await onboarder.run((await store.load()) ?? plan);
} finally {
  signer.destroy();
  walletProver.destroy();
}
const done = result.plan;
console.log(`\n${planSummary(done).join('\n')}\nstate: ${result.state}`);

// Read-only confirmation straight from the chain.
const tokenId = done.tokenId === null ? null : BigInt(done.tokenId);
const agent = tokenId === null ? null : await reader.agentOf(tokenId);
const keyHex = done.sessionKey?.publicKey ?? null;
const registration = keyHex === null ? null : await reader.ownerOfKey(sessionKeyId(keyHex));
const s1ok = agent !== null && agent.agentWallet === CI_WALLET && agent.agentWallet !== agent.ownerAccount && agent.ownerAccount === CI_OWNER;
const s2ok = registration !== null && registration.status === 'Active' && registration.owner === CI_OWNER;
await hosted.close();

const step = (name: 'register' | 'setAgentWallet' | 'sessionKey') => {
  const r = done.steps[name];
  return {
    status: r.status,
    txHash: r.txHash,
    explorer: r.txHash === null ? null : explorerTx(r.txHash),
    blockHash: r.blockHash,
    error: r.error,
    notes: r.notes,
  };
};
const record = {
  network: 'testnet',
  generatedAt: new Date().toISOString(),
  script: 'scripts/testnet/spike-registry.ts',
  agent: {
    name: 'opentab-ci-probe',
    tokenId: done.tokenId,
    badge: tokenId === null ? null : agentBadge(tokenId),
    tokenExplorer: tokenId === null ? null : explorerAgentToken(CIS8004, tokenId),
    owner: CI_OWNER,
    agentUri: agent?.agentUri ?? null,
  },
  S1: {
    what: 'Raw ed25519 signature over the 162-byte setAgentWallet message',
    result: s1ok ? 'proven' : 'failed',
    register: step('register'),
    setAgentWallet: step('setAgentWallet'),
    confirmed: {
      agentOfOwner: agent?.ownerAccount ?? null,
      agentOfWallet: agent?.agentWallet ?? null,
      walletDiffersFromOwner: agent !== null && agent.agentWallet !== null && agent.agentWallet !== agent.ownerAccount,
      walletExplorer: explorerAccount(CI_WALLET),
    },
    fallback: s1ok ? null : 'none needed: setAgentWallet with the raw proof is proven by others on testnet; investigate the recorded error',
  },
  S2: {
    what: 'CIS-8 registerExternalKey under ccdtab:session-v1 with a solana-ed25519 proof',
    result: s2ok ? 'proven' : 'failed',
    registerExternalKey: step('sessionKey'),
    confirmed: {
      externalKey: keyHex === null ? null : { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: keyHex },
      externalKeyIdHex: done.sessionKey?.keyIdHex ?? null,
      ownerOfKeyOwner: registration?.owner ?? null,
      ownerOfKeyStatus: registration?.status ?? null,
      proofScheme: registration?.proofScheme ?? null,
    },
    fallback: s2ok ? null : 'a different namespace convention (spec/cis8-namespace-ccdtab.md)',
  },
};
writeFileSync(OUT, `${JSON.stringify(record, null, 2)}\n`);
console.log(`\nS1 ${record.S1.result}, S2 ${record.S2.result}; wrote ${OUT}`);
process.exit(s1ok && s2ok ? 0 : 1);
