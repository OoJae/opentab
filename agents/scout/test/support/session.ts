/** A RunSession over fakes: the standard population, one Meter seller, FakePayments. */
import type { SellerConfig } from '../../src/config.js';
import { meterPath } from '../../src/sellers/meter.js';
import { type InScopeAgent, RunSession } from '../../src/session.js';
import type { NotaryPort } from '../../src/ports.js';
import { addr, CCD, type FixtureAgent, makeAgent, meterAgentAnswer, meterKeysAnswer, meterWalletAnswer, population, T0 } from './fixtures.js';
import { cardFetcher, FakeChain, FakePayments, indexerApp, indexerClient, memoryLog, offerFor, runConfig } from './fakes.js';

export const SELLER_WALLET = addr('meter wallet');
export const SELLER_OWNER = addr('meter owner');
export const METER: SellerConfig = { id: 'meter', origin: 'https://meter.opentab.example', token: 201n, probePath: '/v1/agents?limit=1' };
export const RUN_ID = '20261119T120000Z-abc123';

export interface SessionWorld {
  readonly session: RunSession;
  readonly payments: FakePayments;
  readonly chain: FakeChain;
  readonly agents: FixtureAgent[];
  readonly inScope: InScopeAgent[];
  readonly log: ReturnType<typeof memoryLog>;
  readonly cards: ReturnType<typeof cardFetcher>;
}

export interface SessionOptions {
  readonly dryRun?: boolean;
  readonly offerPayTo?: string;
  readonly config?: Parameters<typeof runConfig>[1];
  readonly notary?: NotaryPort | null;
  readonly bodies?: Readonly<Record<string, string>>;
  readonly cardOverrides?: Readonly<Record<string, Uint8Array>>;
}

/** Bodies Meter serves for every agent: detail, wallet history and owner keys. */
export function meterBodies(agents: readonly FixtureAgent[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of agents) {
    out[meterPath('agent_detail', a.token, a.owner)] = JSON.stringify(meterAgentAnswer(a, { recentWalletChange: a.token % 3n === 0n }));
    out[meterPath('wallet_history', a.token, a.owner)] = JSON.stringify(meterWalletAnswer(a));
    out[meterPath('owner_keys', a.token, a.owner)] = JSON.stringify(meterKeysAnswer());
  }
  return out;
}

export function sessionWorld(opts: SessionOptions = {}): SessionWorld {
  const { agents } = population();
  const chain = new FakeChain();
  for (const a of agents) chain.addAgent(a.view);
  chain.addAgent(makeAgent(201n, SELLER_OWNER, { wallet: SELLER_WALLET }).view);
  const indexer = indexerClient(indexerApp({ agents: agents.map((a) => a.summary), sellers: { '201': SELLER_WALLET } }));
  const payments = new FakePayments({ meter: { offer: offerFor('meter', 201n, opts.offerPayTo ?? SELLER_WALLET), bodies: opts.bodies ?? meterBodies(agents), charge: CCD } });
  const log = memoryLog();
  const cards = cardFetcher(agents, opts.cardOverrides);
  const inScope = agents.map((a) => ({ token: a.token, owner: a.owner, uri: a.uri }));
  const session = new RunSession(
    RUN_ID,
    inScope,
    { config: runConfig([METER], opts.config), payments, chain, indexer, cards, notary: opts.notary ?? null, log, now: () => T0 },
    { dryRun: opts.dryRun ?? false },
  );
  return { session, payments, chain, agents, inScope, log, cards };
}
