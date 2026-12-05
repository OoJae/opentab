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
 * The resumable plan (no secret) is kept at --plan (default
 * ~/.opentab/spike-registry/opentab-ci-probe.plan.json, which survives a reboot, unlike a temporary
 * directory). The tab_bureau instance is the one docs/deployments/testnet.json records.
 *
 * The spikes ran on 19 Nov 2026 (agent 1307, recorded in testnet-spikes.json, which the web guide's
 * worked example and the CLI's live test read). --execute refuses to run when that record names a
 * token and the plan does not carry the same one, so a rerun without the saved plan cannot register
 * a second probe agent, nor overwrite the record with it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { contractAddress, parseContractAddress } from '../../packages/codec/src/index.js';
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
const CIS8004 = contractAddress(12802n, 0n);
const DEPLOYMENTS = join(import.meta.dirname, '..', '..', 'docs', 'deployments');
const OUT = join(DEPLOYMENTS, 'testnet-spikes.json');

/** Where the plan is kept by default: under ~/.opentab, beside the runner's other state. */
export function defaultSpikePlanPath(home: string = homedir()): string {
  return join(home, '.opentab', 'spike-registry', 'opentab-ci-probe.plan.json');
}

/** The tab_bureau instance docs/deployments/testnet.json records (`instance`). */
export function recordedBureau(testnetJson: string): ReturnType<typeof parseContractAddress> {
  const { instance } = JSON.parse(testnetJson) as { instance?: { index?: unknown; subindex?: unknown } };
  if (typeof instance?.index !== 'string' || typeof instance.subindex !== 'string') throw new Error('docs/deployments/testnet.json has no instance');
  return parseContractAddress(`${instance.index},${instance.subindex}`);
}

/** The probe agent's token the spike record names, or null (no record, or no token in it). */
export function recordedSpikeToken(spikesJson: string | null): string | null {
  if (spikesJson === null) return null;
  const token = (JSON.parse(spikesJson) as { agent?: { tokenId?: unknown } }).agent?.tokenId;
  return typeof token === 'string' && token !== '' ? token : null;
}

/**
 * Why --execute must not run, or null. The record names agent `recorded`: a plan without that
 * token (none saved, a fresh one, or another agent's) would register a second probe agent and
 * overwrite the record the web guide and the CLI's live test read.
 */
export function spikeGuard(recorded: string | null, plan: Pick<Plan, 'tokenId'> | null, planFile: string): string | null {
  if (recorded === null) return null;
  if (plan === null) return `agent ${recorded} is recorded in docs/deployments/testnet-spikes.json but no plan is saved at ${planFile}; running on would register a new agent. Restore the plan (--plan) first.`;
  if (plan.tokenId !== recorded) {
    return `the plan at ${planFile} is for ${plan.tokenId === null ? 'an agent not yet registered' : `agent ${plan.tokenId}`}, but docs/deployments/testnet-spikes.json records agent ${recorded}; running on would register or record another agent. Restore the plan of agent ${recorded} (--plan) first.`;
  }
  return null;
}

const readOrNull = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
};

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { execute: { type: 'boolean', default: false }, plan: { type: 'string' } },
    strict: true,
  });
  const keysDir = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
  const keydDir = process.env.KEYD_KEY_DIR ?? join(homedir(), '.opentab', 'keyd-ci');
  const BUREAU = recordedBureau(readFileSync(join(DEPLOYMENTS, 'testnet.json'), 'utf8'));
  const planFile = values.plan ?? defaultSpikePlanPath();
  const store = new FilePlanStore(planFile);
  const saved = await store.load();
  const recorded = recordedSpikeToken(readOrNull(OUT));

  const plan: Plan =
    saved ??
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
  console.log(planSummary(plan).join('\n'));
  const refused = spikeGuard(recorded, saved, planFile);
  if (!values.execute) {
    // The dry run saves nothing: a fresh plan saved here would let a later --execute register anew.
    if (refused !== null) console.log(`\nnote: --execute would refuse: ${refused}`);
    console.log('\ndry run: nothing sent. Re-run with --execute to send.');
    return 0;
  }
  if (refused !== null) {
    console.error(`refusing --execute: ${refused}`);
    return 2;
  }
  await store.save(plan);

  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const reader = new RegistryReader(grpc);
  const chain = new GrpcOnboardChain(grpc, reader);
  const funding = await checkFunding(chain, plan);
  console.log(`\nCI_OWNER balance ${funding.balance} microCCD (${funding.ok ? 'enough' : 'too low'})`);
  if (!funding.ok) {
    console.error('fund CI_OWNER from the testnet faucet first');
    return 1;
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
  return s1ok && s2ok ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
