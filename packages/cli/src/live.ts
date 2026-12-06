/**
 * The live command environment: a TLS gRPC client for the testnet node (shared, created on first
 * use), the registry reader, the hosted registry MCP, the indexer locator, the SSRF-safe card fetch
 * and the tab settler over @opentab/client + keyd.
 *
 * Every adapter, and the module that holds it, is loaded on first use: building the environment
 * imports none of them, a verify command loads the node client and the verify kit's reader only
 * (`verify agents` adds the registry reader and the card fetch), and onboarding (with the
 * hosted-registry MCP adapter), the buyer SDK and keyd's client load only for the commands that use
 * them (test/lazy.test.ts).
 */
import type { OnboardChain, RegistryMcp } from '@opentab/onboard';
import type { createTestnetGrpcClient, HostedRegistry } from '@opentab/registry';
import type { CommandEnv, DeadlineCardFetcher, VerifyChainOptions } from './commands/env.js';
import type { SettleOutcome, SettleRequest, TabSettler } from './commands/tab.js';
import type { CliConfig } from './config.js';
import type { EventsOptions, IndexerPort, IndexedBureauEvent } from './indexer.js';
import type { CliIo } from './io.js';
import type { AgentRegistryReader } from './verify/agents.js';
import type { VerifyChain } from './verify/chain.js';
import type { BureauDryRunner } from './verify/dryRun.js';

type NodeClient = ReturnType<typeof createTestnetGrpcClient>;

/** The indexer `verify erc8004` locates settlements with when OPENTAB_INDEXER_URL is not set. */
export const PUBLIC_INDEXER_URL = 'https://index.useopentab.com';

/** Builds the real adapters lazily; `close()` releases them. */
export function liveEnv(io: CliIo, config: CliConfig): CommandEnv {
  let grpc: Promise<NodeClient> | undefined;
  let hosted: Promise<HostedRegistry> | undefined;
  const client = (): Promise<NodeClient> => {
    grpc ??= import('./liveNode.js').then(({ createTestnetGrpcClient }) =>
      createTestnetGrpcClient({ host: config.grpcHost, port: config.grpcPort, timeoutMs: 30_000 }),
    );
    return grpc;
  };
  const settler: TabSettler = {
    settle: async (req: SettleRequest): Promise<SettleOutcome | null> => {
      const [{ settleLive }, node] = await Promise.all([import('./liveSettle.js'), client()]);
      return settleLive({ config, io, grpc: node }, req);
    },
  };
  // OPENTAB_INDEXER_URL is read when a command first asks for the indexer (config.ts).
  let indexer: Promise<IndexerPort> | undefined;
  const indexerPort = (): IndexerPort | null => {
    const indexerUrl = config.indexerUrl;
    if (indexerUrl === null) return null;
    return {
      events: async (kind: 'lines' | 'tabs', id: bigint, opts?: EventsOptions): Promise<readonly IndexedBureauEvent[]> => {
        indexer ??= import('./indexer.js').then(({ HttpIndexer }) => new HttpIndexer(indexerUrl, io.fetch));
        return (await indexer).events(kind, id, opts);
      },
    };
  };
  const cardFetcher = (opts?: VerifyChainOptions): DeadlineCardFetcher => ({
    fetch: async (url: string) =>
      (await import('./liveCards.js')).fetchCard(url, { now: () => io.now(), ...(opts?.deadlineAt === undefined ? {} : { deadlineAt: opts.deadlineAt }) }),
  });
  return {
    io,
    config,
    verifyChain: async (opts?: VerifyChainOptions): Promise<VerifyChain> => {
      const [{ GrpcVerifyChain }, node] = await Promise.all([import('./liveNode.js'), client()]);
      return new GrpcVerifyChain(node, config.bureau, { retry: { now: () => io.now(), ...(opts?.deadlineAt === undefined ? {} : { deadlineAt: opts.deadlineAt }) } });
    },
    bureauDryRun: async (opts?: VerifyChainOptions): Promise<BureauDryRunner> => {
      const [{ GrpcBureauDryRunner }, node] = await Promise.all([import('./liveNode.js'), client()]);
      return new GrpcBureauDryRunner(node, config.bureau, { retry: { now: () => io.now(), ...(opts?.deadlineAt === undefined ? {} : { deadlineAt: opts.deadlineAt }) } });
    },
    agentRegistry: async (opts?: VerifyChainOptions): Promise<AgentRegistryReader> => {
      const [{ NodeAgentRegistry }, node] = await Promise.all([import('./verify/agentReads.js'), client()]);
      return new NodeAgentRegistry(node, { retry: { now: () => io.now(), ...(opts?.deadlineAt === undefined ? {} : { deadlineAt: opts.deadlineAt }) } });
    },
    indexer: indexerPort,
    onboardChain: async (): Promise<OnboardChain> => {
      const [{ GrpcOnboardChain, RegistryReader }, node] = await Promise.all([import('./liveOnboard.js'), client()]);
      return new GrpcOnboardChain(node, new RegistryReader(node));
    },
    mcp: async (): Promise<RegistryMcp | null> => {
      hosted ??= import('./liveOnboard.js').then(({ HostedRegistry }) => new HostedRegistry());
      const [{ HostedRegistryMcp }, registry] = await Promise.all([import('./liveOnboard.js'), hosted]);
      return new HostedRegistryMcp(registry);
    },
    settler: () => settler,
    cardFetcher,
    erc8004: async ({ rpc }) => {
      const [{ liveErc8004 }, node] = await Promise.all([import('./liveErc8004.js'), client()]);
      return liveErc8004(node, rpc, config.indexerUrl ?? PUBLIC_INDEXER_URL, io.fetch);
    },
    close: async () => {
      // The node's channel: a call still open (a read abandoned at the deadline) and the keepalive
      // end here, so nothing of the command outlives its report. bin.ts exits the process anyway.
      const node = await grpc?.catch(() => undefined);
      if (node !== undefined) (await import('./liveNode.js')).closeGrpcClient(node);
      // A hosted registry that failed to load has already failed its command; nothing to close.
      const registry = await hosted?.catch(() => undefined);
      await registry?.close();
    },
  };
}
