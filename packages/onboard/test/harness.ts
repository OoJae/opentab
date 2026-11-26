/** A complete onboarding setup over the fakes, with real key files and keyd key files. */
import path from 'node:path';
import { ed25519PublicKey } from '@opentab/codec';
import { KeydSessionKeys } from '../src/adapters/keyd.js';
import { KeyFileOwnerSigner, KeyFileWalletProver } from '../src/adapters/keyfile.js';
import { Onboarder, type OnboarderDeps } from '../src/onboarder.js';
import { type AgentSpecInput, createPlan, MemoryPlanStore, type Plan, type PlanStore } from '../src/plan.js';
import { accountFor, BUREAU, bytes32, FakeChain, FakeMcp, MemoryCards, tempDir, walletExportFile } from './fakes.js';

export const OWNER = accountFor('owner');
export const WALLET = accountFor('wallet');
export const OTHER = accountFor('other');
export const BASE = 'https://opentab.example/agents/meter';
export const OWNER_SEED = bytes32('owner seed');
export const WALLET_SEED = bytes32('wallet seed');
export const START = Date.parse('2026-11-19T12:00:00Z');

export const POLICY = {
  maxTabLimit: '500000000',
  minBuyerTier: 0,
  minBuyerK: 0,
  minCycleMs: '60000',
  maxCycleMs: '86400000',
  maxNewTabsPerDay: 20,
  priceScheduleHash: '33'.repeat(32),
  admitBadgeInvalid: false,
};

export function specFor(role: 'buyer' | 'seller' | 'operator', patch: Partial<AgentSpecInput> = {}): AgentSpecInput {
  return {
    name: 'Meter',
    description: 'Decoded Agent Registry data on tabs.',
    skills: [{ id: 'agents', name: 'Agent history', description: 'Decoded CIS-8004 history.', tags: ['registry'] }],
    role,
    owner: OWNER,
    agentWallet: WALLET,
    publicBaseUrl: BASE,
    webBaseUrl: 'https://opentab.example',
    sessionKey: { name: 'meter', role: role === 'operator' ? 'attestor' : role },
    seller: role === 'seller' ? { policy: POLICY } : null,
    ...patch,
  };
}

export interface Harness {
  clock: { t: number };
  chain: FakeChain;
  mcp: FakeMcp;
  cards: MemoryCards;
  store: MemoryPlanStore;
  keys: KeydSessionKeys;
  dir: string;
  ownerSigner: KeyFileOwnerSigner;
  walletProver: KeyFileWalletProver;
  plan: Plan;
  onboarder(overrides?: Partial<OnboarderDeps>): Onboarder;
  /** Runs with the latest saved plan. */
  run(overrides?: Partial<OnboarderDeps>, external?: Parameters<Onboarder['run']>[1]): ReturnType<Onboarder['run']>;
  saved(): Promise<Plan>;
}

export async function harness(role: 'buyer' | 'seller' | 'operator', patch: Partial<AgentSpecInput> = {}): Promise<Harness> {
  const clock = { t: START };
  const now = (): number => clock.t;
  const chain = new FakeChain({ now });
  chain.walletKeys.set(WALLET, ed25519PublicKey(WALLET_SEED));
  chain.balances.set(OWNER, 20_000_000_000n);
  const dir = await tempDir();
  const ownerSigner = await KeyFileOwnerSigner.fromFile(await walletExportFile(dir, 'owner', OWNER, OWNER_SEED));
  const walletProver = await KeyFileWalletProver.fromFile(await walletExportFile(dir, 'wallet', WALLET, WALLET_SEED));
  const keys = new KeydSessionKeys(path.join(dir, 'keyd'), { bureau: BUREAU });
  const cards = new MemoryCards();
  const mcp = new FakeMcp(chain);
  const plan = createPlan(specFor(role, patch), { bureau: BUREAU, now: new Date(START) });
  const store = new MemoryPlanStore(plan);
  const onboarder = (overrides: Partial<OnboarderDeps> = {}): Onboarder =>
    new Onboarder({ chain, mcp, signer: ownerSigner, walletProver, keys, cards, fetchCard: cards, store, now, ...overrides });
  const saved = async (): Promise<Plan> => {
    const p = await (store as PlanStore).load();
    if (p === null) throw new Error('no plan saved');
    return p;
  };
  return {
    clock,
    chain,
    mcp,
    cards,
    store,
    keys,
    dir,
    ownerSigner,
    walletProver,
    plan,
    onboarder,
    run: async (overrides = {}, external = {}) => onboarder(overrides).run(await saved(), external),
    saved,
  };
}
