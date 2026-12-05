/**
 * Process entry (`tsx src/main.ts`): reads the environment, wires the registry reads, the
 * SSRF-safe card fetch, the hosted MCP builders, Claude and the x402 exact middleware, and serves
 * the public app on `PORT` and the tab-paid API on `API_PORT`. Logs are JSON lines without secrets.
 */
import { agentCards, createClaude, createLogger, startServer } from '@opentab/agent-kit';
import { HostedRegistryMcp, McpBuilders } from '@opentab/onboard';
import { createTestnetGrpcClient, fetchAgentCard, HostedRegistry, RegistryReader, retryLogFields, startupRead } from '@opentab/registry';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { createNotaryApi } from './api.js';
import { notaryCard } from './card.js';
import { loadNotaryEnv } from './config.js';
import { exactOnly } from './exact.js';
import { REPAIR_PRICE_MICROCCD } from './prices.js';
import { createNotaryPublic } from './public.js';
import type { CardFetcher, NotaryChain } from './subject.js';

async function main(): Promise<void> {
  const env = loadNotaryEnv();
  const log = createLogger({ name: 'notary', level: env.LOG_LEVEL });
  const reader = new RegistryReader(createTestnetGrpcClient({ host: env.GRPC_HOST, port: env.GRPC_PORT }));
  // The public node answers bursts with HTTP 429; startup reads wait that out (STARTUP_READ_RETRY).
  const retried = (r: Parameters<typeof retryLogFields>[0]): void => log('warn', 'node read retry', retryLogFields(r));
  await startupRead('testnet genesis check', () => reader.assertTestnet(), retried);
  const chain: NotaryChain = { agentOf: (token) => reader.agentOf(token), ownerOfKey: (key) => reader.ownerOfKey(key) };
  const fetchCard: CardFetcher = (uri) => fetchAgentCard(uri);
  const hosted = env.HOSTED_REGISTRY ? new HostedRegistryMcp(new HostedRegistry()) : null;
  const claude =
    env.ANTHROPIC_API_KEY === undefined ? null : createClaude({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 1, onUsage: (u) => log('info', 'claude usage', { ...u }) });
  if (claude === null) log('warn', 'ANTHROPIC_API_KEY is not set: repairs keep the prose and explain with templates');

  let repair = null;
  if (env.FACILITATOR_URL !== undefined && env.sellerToken !== null) {
    const sellerToken = env.sellerToken;
    const payTo = env.PAY_TO ?? (await startupRead(`agentWallet of SELLER_TOKEN ${sellerToken}`, () => reader.getAgentWallet(sellerToken), retried));
    if (payTo === null) throw new Error(`SELLER_TOKEN ${env.sellerToken} has no agentWallet; set it, or PAY_TO`);
    const pay = await exactOnly({
      facilitator: new HTTPFacilitatorClient({ url: env.FACILITATOR_URL, timeoutMs: 120_000 }),
      network: env.NETWORK,
      payTo,
      sellerToken: env.sellerToken,
      priceMicroCcd: REPAIR_PRICE_MICROCCD,
      route: 'POST /v1/repair',
      resourceUrl: `${env.PUBLIC_BASE_URL}/v1/repair`,
      description: 'Notary card repair: field diff, exact bytes, hosting steps and the setAgentURI parameter.',
    });
    repair = { pay, deps: { mcp: hosted === null ? null : new McpBuilders(hosted), claude, log } };
  } else log('warn', 'FACILITATOR_URL or SELLER_TOKEN is not set: POST /v1/repair answers 503');

  const cards = await agentCards({ cardsDir: env.CARDS_DIR, cardSha256: env.CARD_SHA256 }, () => notaryCard({ publicBaseUrl: env.PUBLIC_BASE_URL, bureau: env.bureau }));
  const publicApp = createNotaryPublic({
    card: cards.current,
    previousCards: cards.previous,
    publicBaseUrl: env.PUBLIC_BASE_URL,
    chain,
    fetchCard,
    repair,
    hosted: hosted === null ? null : (badge) => hosted.checkBadge(badge),
    freeConcurrency: env.FREE_CONCURRENCY,
    freePerClient: env.FREE_PER_CLIENT,
    freeCacheTtlMs: env.FREE_CACHE_TTL_MS,
    repairConcurrency: env.REPAIR_CONCURRENCY,
    proxyMode: env.proxyMode,
    ...(env.TAB_GATE_URL === undefined ? {} : { gate: { url: env.TAB_GATE_URL } }),
    log,
  });
  if (env.TAB_GATE_URL === undefined) log('warn', 'TAB_GATE_URL is not set: the tab-paid bulk lint is not reachable on the public origin');
  const api = createNotaryApi({ chain, fetchCard, log });

  const pub = await startServer(publicApp, env.PORT, { log });
  const priv = await startServer(api, env.API_PORT, { log });
  const shutdown = (): void => {
    void Promise.allSettled([pub.close(), priv.close()]).then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((e: unknown) => {
  process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'notary failed to start', error: e instanceof Error ? e.message : String(e) })}\n`);
  process.exit(1);
});
