/** A RunSession over fakes: the standard population, one Meter seller (and optionally a Notary seller), FakePayments. */
import { NOTARY_BULK_LINT_PATH, type SellerConfig } from '../../src/config.js';
import { meterPath } from '../../src/sellers/meter.js';
import { lintRequestBody } from '../../src/sellers/notary.js';
import { type InScopeAgent, RunSession } from '../../src/session.js';
import type { NotaryPort } from '../../src/ports.js';
import { addr, CCD, type FixtureAgent, makeAgent, meterAgentAnswer, meterKeysAnswer, meterWalletAnswer, notaryLintReport, population, T0 } from './fixtures.js';
import { cardFetcher, FakeChain, FakePayments, type FakeSellerScript, indexerApp, indexerClient, memoryLog, offerFor, runConfig } from './fakes.js';

export const SELLER_WALLET = addr('meter wallet');
export const SELLER_OWNER = addr('meter owner');
export const METER: SellerConfig = { id: 'meter', origin: 'https://meter.opentab.example', token: 201n, probePath: '/v1/agents?limit=1' };
export const NOTARY_WALLET = addr('notary wallet');
export const NOTARY_OWNER = addr('notary owner');
/** A Notary seller: detailed lints at 2 CCD a call, over its own tab price cap (the policy's is 1 CCD). */
export const NOTARY: SellerConfig = { id: 'notary', origin: 'https://notary.opentab.example', token: 202n, probePath: NOTARY_BULK_LINT_PATH, api: 'notary', maxPricePerCall: 2n * CCD };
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
  /** Also allow-list {@link NOTARY}, selling these lint bodies (default {@link notaryBodies}). */
  readonly notarySeller?: { readonly bodies?: Readonly<Record<string, string>>; readonly seller?: SellerConfig };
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

/** The key of a paid lint of `token` in {@link FakeSellerScript.bodies}. */
export function lintKey(token: bigint): string {
  return `${NOTARY_BULK_LINT_PATH} ${lintRequestBody(token)}`;
}

/** Bodies Notary serves for every agent: odd tokens fail `badge.present`, even ones pass with a warning. */
export function notaryBodies(agents: readonly FixtureAgent[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of agents) {
    out[lintKey(a.token)] = JSON.stringify(a.token % 2n === 1n ? notaryLintReport(a.token, { failed: ['badge.present'] }) : notaryLintReport(a.token, { warnings: ['a2a.skills'] }));
  }
  return out;
}

export function sessionWorld(opts: SessionOptions = {}): SessionWorld {
  const { agents } = population();
  const chain = new FakeChain();
  for (const a of agents) chain.addAgent(a.view);
  chain.addAgent(makeAgent(201n, SELLER_OWNER, { wallet: SELLER_WALLET }).view);
  chain.addAgent(makeAgent(202n, NOTARY_OWNER, { wallet: NOTARY_WALLET }).view);
  const indexer = indexerClient(indexerApp({ agents: agents.map((a) => a.summary), sellers: { '201': SELLER_WALLET, '202': NOTARY_WALLET } }));
  const scripts: Record<string, FakeSellerScript> = { meter: { offer: offerFor('meter', 201n, opts.offerPayTo ?? SELLER_WALLET), bodies: opts.bodies ?? meterBodies(agents), charge: CCD } };
  if (opts.notarySeller !== undefined) {
    scripts['notary'] = { offer: offerFor('notary', 202n, NOTARY_WALLET, { tabPrice: 2n * CCD, noExact: true }), bodies: opts.notarySeller.bodies ?? notaryBodies(agents), charge: 2n * CCD };
  }
  const payments = new FakePayments(scripts);
  const log = memoryLog();
  const cards = cardFetcher(agents, opts.cardOverrides);
  const inScope = agents.map((a) => ({ token: a.token, owner: a.owner, uri: a.uri }));
  const sellers = opts.notarySeller === undefined ? [METER] : [METER, opts.notarySeller.seller ?? NOTARY];
  const session = new RunSession(
    RUN_ID,
    inScope,
    { config: runConfig(sellers, opts.config), payments, chain, indexer, cards, notary: opts.notary ?? null, log, now: () => T0 },
    { dryRun: opts.dryRun ?? false },
  );
  return { session, payments, chain, agents, inScope, log, cards };
}
