/**
 * The live command environment: a TLS gRPC client for the testnet node (shared, created on first
 * use), the registry reader, the hosted registry MCP, the indexer locator, the SSRF-safe card fetch
 * and the tab settler over @opentab/client + keyd.
 */
import { caip2FromGenesis, fromHex, TESTNET_GENESIS_HEX } from '@opentab/codec';
import { GrpcClientChain, HttpFacilitator, SponsoredSender, Tab } from '@opentab/client';
import { KeydClient, KeyFileAccountSigner } from '@opentab/keyd';
import { type CardFetcher, GrpcOnboardChain, HostedRegistryMcp, type OnboardChain, type RegistryMcp, SafeCardFetcher } from '@opentab/onboard';
import { createTestnetGrpcClient, HostedRegistry, RegistryReader } from '@opentab/registry';
import type { CommandEnv, VerifyChainOptions } from './commands/env.js';
import type { SettleOutcome, SettleRequest, TabSettler } from './commands/tab.js';
import type { CliConfig } from './config.js';
import { CliError } from './errors.js';
import { HttpIndexer, type IndexerPort } from './indexer.js';
import type { CliIo } from './io.js';
import { GrpcVerifyChain } from './verify/grpc.js';
import type { VerifyChain } from './verify/chain.js';

class LiveTabSettler implements TabSettler {
  readonly #env: () => { config: CliConfig; io: CliIo; grpc: ReturnType<typeof createTestnetGrpcClient> };

  constructor(env: () => { config: CliConfig; io: CliIo; grpc: ReturnType<typeof createTestnetGrpcClient> }) {
    this.#env = env;
  }

  async settle(req: SettleRequest): Promise<SettleOutcome | null> {
    const { config, io, grpc } = this.#env();
    if (config.facilitatorUrl === null) throw new CliError('usage', 'set FACILITATOR_URL');
    const chain = new GrpcClientChain(grpc, { bureau: config.bureau });
    const facilitator = new HttpFacilitator({ baseUrl: config.facilitatorUrl, fetch: io.fetch });
    const now = (): number => io.now();
    const sender = new SponsoredSender({ chain, facilitator, bureau: config.bureau, now });
    const view = await chain.tabOf(req.tabId);
    if (view === null) throw new CliError('not_found', `tab ${req.tabId} does not exist`);
    const keyd = new KeydClient({ socketPath: config.keydSocket });
    const wallet = await KeyFileAccountSigner.fromFile(req.walletKeyFile);
    try {
      const genesis = fromHex(TESTNET_GENESIS_HEX, 32);
      const tab = new Tab({
        tabId: req.tabId,
        view,
        genesis,
        bureau: config.bureau,
        network: caip2FromGenesis(genesis),
        origin: new URL(req.origin).origin,
        signer: keyd.buyer(req.keyName),
        wallet,
        chain,
        sender,
        fetch: io.fetch,
        now,
        maxPricePerCall: req.maxPricePerCall,
      });
      await tab.resync();
      const s = await tab.settle({ through: req.through });
      return s === null ? null : { cycle: s.cycle, total: s.total, amount: s.amount, acked: s.acked, txHash: s.txHash };
    } finally {
      wallet.destroy();
      keyd.close();
    }
  }
}

/** Builds the real adapters lazily; `close()` releases them. */
export function liveEnv(io: CliIo, config: CliConfig): CommandEnv {
  let grpc: ReturnType<typeof createTestnetGrpcClient> | undefined;
  let hosted: HostedRegistry | undefined;
  const client = (): ReturnType<typeof createTestnetGrpcClient> => {
    grpc ??= createTestnetGrpcClient({ host: config.grpcHost, port: config.grpcPort, timeoutMs: 30_000 });
    return grpc;
  };
  const settler = new LiveTabSettler(() => ({ config, io, grpc: client() }));
  return {
    io,
    config,
    verifyChain: async (opts?: VerifyChainOptions): Promise<VerifyChain> =>
      new GrpcVerifyChain(client(), config.bureau, { retry: { now: () => io.now(), ...(opts?.deadlineAt === undefined ? {} : { deadlineAt: opts.deadlineAt }) } }),
    indexer: (): IndexerPort | null => (config.indexerUrl === null ? null : new HttpIndexer(config.indexerUrl, io.fetch)),
    onboardChain: async (): Promise<OnboardChain> => new GrpcOnboardChain(client(), new RegistryReader(client())),
    mcp: async (): Promise<RegistryMcp | null> => {
      hosted ??= new HostedRegistry();
      return new HostedRegistryMcp(hosted);
    },
    settler: () => settler,
    cardFetcher: (): CardFetcher => new SafeCardFetcher(),
    close: async () => {
      await hosted?.close();
    },
  };
}
