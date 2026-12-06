/**
 * Live wiring: builds a run's dependencies from the environment. Chain reads use the testnet gRPC
 * node (TLS), session-key signatures come from the keyd daemon over its socket, wallet signatures
 * from the exported key file or ccd-signer, Claude from ANTHROPIC_API_KEY (read by the SDK at
 * runtime). A dry run needs neither keyd nor a wallet.
 *
 * Every chain read is retried on transient node errors: the evidence reads (which also give way to
 * a settlement check near a grace deadline) and the buyer client's own views, nonce reads and dry
 * runs. One {@link SettlementGate} ties the settlement checks, the evidence reads and the anchor
 * together.
 */
import Anthropic from '@anthropic-ai/sdk';
import { AAuthAgent, aauthFetch, type AAuthSigner } from '@opentab/aauth';
import { createClaude, createLogger, type Logger } from '@opentab/agent-kit';
import { GrpcClientChain, HttpFacilitator, OpenTabClient, type OpenTabClientOptions } from '@opentab/client';
import { caip2FromGenesis, SESSION_KEY_NAMESPACE, testnetGenesis } from '@opentab/codec';
import { type RegistryAdapters, registryAdapters } from '@opentab/handshake';
import { IndexerClient } from '@opentab/indexer-client';
import { type AccountTxSigner, CcdSignerAccountSigner, defaultSocketPath, KeydClient, type KeydClientOptions, KeyFileAccountSigner } from '@opentab/keyd';
import { closeGrpcClient, createTestnetGrpcClient, fetchAgentCard, HostedRegistry, RegistryReader, retryLogFields } from '@opentab/registry';
import { retryingChainReader, retryingClientChain } from './chainRetry.js';
import { type RunEnv, runConfigFrom } from './config.js';
import { FileExtractionCache } from './llm/extractCache.js';
import { ClientPayments, ExactGuard, type PaymentsPort, ProbeOnlyPayments, type SettleDeadline, TabStateFile } from './money/payments.js';
import { SettlementGate } from './money/settlement.js';
import { RegisterDataAnchor } from './report/anchor.js';
import { FileReportStore } from './report/store.js';
import type { ScoutDeps } from './run.js';
import { HttpNotary } from './sellers/notary.js';

/** What the service reports about held tabs on `/healthz`. */
export interface TabsStatus {
  /** The next settlement deadline of every attached tab. */
  deadlines(nowMs: number): SettleDeadline[];
  /** Saved tabs not attached yet (a node or seller error), tried again before each run and check. */
  pending(): { readonly sellerId: string; readonly tabId: bigint; readonly failures: number; readonly error: string }[];
  /** Saved tabs whose seller is no longer configured the same way: never attached or settled until it is again. */
  unmatched(): { readonly sellerId: string; readonly tabId: bigint }[];
}

export interface LiveScout {
  readonly deps: ScoutDeps;
  /** Held tabs, for `/healthz`; null (or absent) in a dry run. */
  readonly tabs?: TabsStatus | null;
  /** Releases sockets and child processes. */
  close(): Promise<void>;
}

/**
 * keyd answers within about 45 s in its worst case (a terms read behind a busy node); a client that
 * gives up sooner leaves a voucher signed after it stopped waiting, and the lane jams.
 */
export const KEYD_TIMEOUT_MS = 60_000;

/** The keyd client's options: the socket and a timeout above keyd's worst case. */
export function keydClientOptions(env: Pick<RunEnv, 'KEYD_SOCKET'>): KeydClientOptions {
  return { socketPath: env.KEYD_SOCKET ?? defaultSocketPath(), timeoutMs: KEYD_TIMEOUT_MS };
}

/**
 * The checks of a seller before a tab is opened with it (`HANDSHAKE_SELLER_CHECKS`, default on): its
 * badge recomputes valid, and its card at agent_uri hashes to the on-chain metadata_hash and
 * declares the handshake URL dialled. Both are cached per seller for 5 minutes.
 */
export function sellerChecks(on: 'on' | 'off', adapters: Pick<RegistryAdapters, 'cards' | 'badges'>): Pick<OpenTabClientOptions, 'cards' | 'badges'> {
  return on === 'on' ? { cards: adapters.cards, badges: adapters.badges } : {};
}

/**
 * The client's fetch with AAuth (`AAUTH_PROVIDER`): every request to a configured seller presents
 * the session key's agent token, signed per request by keyd. Without a token (the provider refuses,
 * keyd does not allow the host) requests go out as before, and the reason is logged once a minute.
 * Unset: `inner` itself.
 */
export function aauthClientFetch(
  env: Pick<RunEnv, 'AAUTH_PROVIDER' | 'AAUTH_BADGE' | 'SCOUT_TOKEN'>,
  signer: AAuthSigner,
  origins: readonly string[],
  inner: typeof fetch,
  log: Logger,
): typeof fetch {
  if (env.AAUTH_PROVIDER === undefined) return inner;
  const badge = env.AAUTH_BADGE ?? env.SCOUT_TOKEN;
  const agent = new AAuthAgent({
    provider: env.AAUTH_PROVIDER,
    signer,
    hint: { namespace: SESSION_KEY_NAMESPACE, ...(badge === undefined ? {} : { badge }) },
    onToken: (t) => log('info', 'AAuth agent token', { agent: t.claims.agent, issuer: t.claims.issuer, expiresAt: new Date(t.claims.expiresAt * 1000).toISOString() }),
  });
  log('info', 'AAuth on: presenting an agent token to the sellers', { provider: env.AAUTH_PROVIDER, sellers: origins.length });
  return aauthFetch({ agent, fetch: inner, origins, log });
}

/** Thrown by {@link buildLiveScout} for a paid run whose variables are missing: retrying cannot help. */
export class ScoutConfigError extends Error {
  override readonly name = 'ScoutConfigError';
  readonly code = 'config_missing';
  /** The missing variables (names only). */
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    super(`${variables.join(', ')} ${variables.length === 1 ? 'is' : 'are'} required for a paid run`);
    this.variables = variables;
  }
}

/** The variables a paid (not dry) run needs that `env` lacks; empty when it has them all. */
export function missingPaidVariables(env: RunEnv): string[] {
  const missing: string[] = [];
  if (env.SCOUT_TOKEN === undefined) missing.push('SCOUT_TOKEN');
  if (env.LINE_ID === undefined) missing.push('LINE_ID');
  if (env.FACILITATOR_URL === undefined) missing.push('FACILITATOR_URL');
  if (env.WALLET_SIGNER === 'ccd-signer' ? env.SCOUT_WALLET === undefined : env.WALLET_KEY_FILE === undefined) {
    missing.push(env.WALLET_SIGNER === 'ccd-signer' ? 'SCOUT_WALLET' : 'WALLET_KEY_FILE');
  }
  return missing;
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new ScoutConfigError([name]);
  return value;
}

/**
 * Builds live dependencies. With `dryRun`, payments only probe sellers and nothing is signed. A paid
 * run without its variables fails first, with a {@link ScoutConfigError}. On any other failure,
 * whatever it opened (the gRPC channel included) is closed again before it throws.
 */
export async function buildLiveScout(env: RunEnv, opts: { readonly dryRun: boolean; readonly log?: Logger }): Promise<LiveScout> {
  if (!opts.dryRun) {
    const missing = missingPaidVariables(env);
    if (missing.length > 0) throw new ScoutConfigError(missing);
  }
  const log = opts.log ?? createLogger({ name: 'scout', level: env.LOG_LEVEL });
  const genesis = testnetGenesis();
  const network = caip2FromGenesis(genesis);
  const config = runConfigFrom(env, network);
  const grpc = createTestnetGrpcClient({ host: env.GRPC_HOST, port: env.GRPC_PORT });
  const onRetry = (info: Parameters<typeof retryLogFields>[0]): void => log('debug', 'chain read retry', retryLogFields(info));
  let live: ClientPayments | null = null;
  // Evidence reads give way while a settlement check runs and a held tab has a finished cycle to settle.
  const gate = new SettlementGate({ due: () => live?.deadlines(Date.now()).some((d) => d.due === true) ?? false });
  // Evidence reads wait out the public node's rate limiting instead of ending `unknown`.
  const chain = retryingChainReader(new RegistryReader(grpc), { onRetry, before: () => gate.evidenceTurn() });
  const hosted = new HostedRegistry({});
  const indexer = new IndexerClient({ baseUrl: env.INDEXER_URL });
  // Closed in reverse: the gRPC channel last.
  const closers: (() => Promise<void> | void)[] = [() => closeGrpcClient(grpc), () => hosted.close()];
  const close = async (): Promise<void> => {
    for (const c of closers.splice(0).reverse()) await c();
  };

  try {
    let payments: PaymentsPort;
    let wallet: AccountTxSigner | null = null;
    if (opts.dryRun) {
      payments = new ProbeOnlyPayments(fetch, network);
    } else {
      const guard = new ExactGuard(fetch, network);
      const keyd = new KeydClient(keydClientOptions(env));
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
      const clientChain = retryingClientChain(new GrpcClientChain(grpc, { bureau: env.BUREAU }), { onRetry });
      const buyer = keyd.buyer(env.KEYD_BUYER_KEY);
      const client = new OpenTabClient({
        genesis,
        bureau: env.BUREAU,
        buyerToken: required(env.SCOUT_TOKEN, 'SCOUT_TOKEN'),
        lineId: required(env.LINE_ID, 'LINE_ID'),
        signer: buyer,
        wallet,
        chain: clientChain,
        facilitator: new HttpFacilitator({ baseUrl: required(env.FACILITATOR_URL, 'FACILITATOR_URL') }),
        handshakeChain: handshake.chain,
        ...sellerChecks(env.HANDSHAKE_SELLER_CHECKS, handshake),
        handshakeBinding: env.HANDSHAKE_BINDING,
        cycleBudget: config.policy.sellerBudget,
        maxExactAmount: config.policy.maxExactPerCall,
        fetch: aauthClientFetch(env, buyer, config.sellers.map((s) => s.origin), guard.fetch, log),
      });
      live = new ClientPayments({ client, guard, fetch, network, state: new TabStateFile(env.OUTPUT_DIR), chain: clientChain, log, walletTask: (task) => gate.walletUse(task) });
      const restored = await live.restore(config.sellers);
      log(restored.pending > 0 ? 'warn' : 'info', 'tabs restored', { ...restored });
      payments = live;
    }

    const anchorWallet = wallet;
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
      extractions: new FileExtractionCache(env.OUTPUT_DIR),
      anchor:
        !opts.dryRun && env.ANCHOR_REPORTS === '1' && anchorWallet !== null
          ? new RegisterDataAnchor({ grpc, wallet: anchorWallet, exclusive: (task) => gate.walletExclusive(task) })
          : null,
      log,
      now: Date.now,
      settlement: gate,
    };
    const tabs = live;
    return {
      deps,
      tabs: tabs === null ? null : { deadlines: (nowMs) => tabs.deadlines(nowMs), pending: () => tabs.pending(), unmatched: () => tabs.unmatched() },
      close,
    };
  } catch (e) {
    await close().catch(() => undefined);
    throw e;
  }
}
