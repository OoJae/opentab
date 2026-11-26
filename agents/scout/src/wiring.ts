/**
 * Live wiring: builds a run's dependencies from the environment. Chain reads use the testnet gRPC
 * node (TLS), session-key signatures come from the keyd daemon over its socket, wallet signatures
 * from the exported key file or ccd-signer, Claude from ANTHROPIC_API_KEY (read by the SDK at
 * runtime). A dry run needs neither keyd nor a wallet.
 */
import Anthropic from '@anthropic-ai/sdk';
import { createClaude, createLogger, type Logger } from '@opentab/agent-kit';
import { GrpcClientChain, HttpFacilitator, OpenTabClient, type OpenTabClientOptions } from '@opentab/client';
import { caip2FromGenesis, testnetGenesis } from '@opentab/codec';
import { type RegistryAdapters, registryAdapters } from '@opentab/handshake';
import { IndexerClient } from '@opentab/indexer-client';
import { type AccountTxSigner, CcdSignerAccountSigner, defaultSocketPath, KeydClient, KeyFileAccountSigner } from '@opentab/keyd';
import { createTestnetGrpcClient, fetchAgentCard, HostedRegistry, RegistryReader, retryLogFields } from '@opentab/registry';
import { retryingChainReader } from './chainRetry.js';
import { type RunEnv, runConfigFrom } from './config.js';
import { ClientPayments, ExactGuard, type PaymentsPort, ProbeOnlyPayments, TabStateFile } from './money/payments.js';
import { RegisterDataAnchor } from './report/anchor.js';
import { FileReportStore } from './report/store.js';
import type { ScoutDeps } from './run.js';
import { HttpNotary } from './sellers/notary.js';

export interface LiveScout {
  readonly deps: ScoutDeps;
  /** Releases sockets and child processes. */
  close(): Promise<void>;
}

/**
 * The checks of a seller before a tab is opened with it (`HANDSHAKE_SELLER_CHECKS`, default on): its
 * badge recomputes valid, and its card at agent_uri hashes to the on-chain metadata_hash and
 * declares the handshake URL dialled. Both are cached per seller for 5 minutes.
 */
export function sellerChecks(on: 'on' | 'off', adapters: Pick<RegistryAdapters, 'cards' | 'badges'>): Pick<OpenTabClientOptions, 'cards' | 'badges'> {
  return on === 'on' ? { cards: adapters.cards, badges: adapters.badges } : {};
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`${name} is required for a paid run`);
  return value;
}

/** Builds live dependencies. With `dryRun`, payments only probe sellers and nothing is signed. */
export async function buildLiveScout(env: RunEnv, opts: { readonly dryRun: boolean; readonly log?: Logger }): Promise<LiveScout> {
  const log = opts.log ?? createLogger({ name: 'scout', level: env.LOG_LEVEL });
  const genesis = testnetGenesis();
  const network = caip2FromGenesis(genesis);
  const config = runConfigFrom(env, network);
  const grpc = createTestnetGrpcClient({ host: env.GRPC_HOST, port: env.GRPC_PORT });
  // Evidence reads wait out the public node's rate limiting instead of ending `unknown`.
  const chain = retryingChainReader(new RegistryReader(grpc), { onRetry: (info) => log('debug', 'chain read retry', retryLogFields(info)) });
  const hosted = new HostedRegistry({});
  const indexer = new IndexerClient({ baseUrl: env.INDEXER_URL });
  const closers: (() => Promise<void> | void)[] = [() => hosted.close()];

  let payments: PaymentsPort;
  let wallet: AccountTxSigner | null = null;
  if (opts.dryRun) {
    payments = new ProbeOnlyPayments(fetch, network);
  } else {
    const guard = new ExactGuard(fetch, network);
    const keyd = new KeydClient({ socketPath: env.KEYD_SOCKET ?? defaultSocketPath() });
    closers.push(() => keyd.close());
    if (env.WALLET_SIGNER === 'ccd-signer') {
      const signer = new CcdSignerAccountSigner({ address: required(env.SCOUT_WALLET, 'SCOUT_WALLET') });
      closers.push(() => signer.close());
      wallet = signer;
    } else {
      wallet = await KeyFileAccountSigner.fromFile(required(env.WALLET_KEY_FILE, 'WALLET_KEY_FILE'));
    }
    if (env.SCOUT_WALLET !== undefined && wallet.address !== env.SCOUT_WALLET) throw new Error('the wallet signer is not SCOUT_WALLET');
    const handshake = registryAdapters({ client: grpc, bureau: env.BUREAU });
    const client = new OpenTabClient({
      genesis,
      bureau: env.BUREAU,
      buyerToken: required(env.SCOUT_TOKEN, 'SCOUT_TOKEN'),
      lineId: required(env.LINE_ID, 'LINE_ID'),
      signer: keyd.buyer(env.KEYD_BUYER_KEY),
      wallet,
      chain: new GrpcClientChain(grpc, { bureau: env.BUREAU }),
      facilitator: new HttpFacilitator({ baseUrl: required(env.FACILITATOR_URL, 'FACILITATOR_URL') }),
      handshakeChain: handshake.chain,
      ...sellerChecks(env.HANDSHAKE_SELLER_CHECKS, handshake),
      handshakeBinding: env.HANDSHAKE_BINDING,
      cycleBudget: config.policy.sellerBudget,
      maxExactAmount: config.policy.maxExactPerCall,
      fetch: guard.fetch,
    });
    const live = new ClientPayments({ client, guard, fetch, network, state: new TabStateFile(env.OUTPUT_DIR) });
    const restored = await live.restore(config.sellers);
    log('info', 'tabs restored', restored);
    payments = live;
  }

  const deps: ScoutDeps = {
    config,
    indexer,
    chain,
    cards: (uri) => fetchAgentCard(uri),
    hosted,
    notary: env.NOTARY_URL === undefined ? null : new HttpNotary({ baseUrl: env.NOTARY_URL }),
    payments,
    claude: createClaude({ onUsage: (u) => log('info', 'claude usage', { ...u }) }),
    planner: new Anthropic({ maxRetries: 2 }),
    store: new FileReportStore(env.OUTPUT_DIR),
    anchor: !opts.dryRun && env.ANCHOR_REPORTS === '1' && wallet !== null ? new RegisterDataAnchor({ grpc, wallet }) : null,
    log,
    now: Date.now,
  };
  return {
    deps,
    async close() {
      for (const close of closers.reverse()) await close();
    },
  };
}
