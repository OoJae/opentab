/**
 * Process entry (`tsx src/main.ts`): reads the environment, wires the indexer, the registry
 * fallback, the badge cache and Claude, and serves the public app on `PORT` and the paid API on
 * `API_PORT`. Logs are JSON lines without secrets.
 */
import { agentCards, createClaude, createLogger, startServer } from '@opentab/agent-kit';
import { IndexerClient } from '@opentab/indexer-client';
import { createTestnetGrpcClient, HostedRegistry, RegistryReader, retryLogFields, startupRead } from '@opentab/registry';
import { createMeterApi } from './api.js';
import { AskService } from './ask/ask.js';
import { BuyerRateLimit } from './askLimit.js';
import { BadgeCache } from './badges.js';
import { chainAgentView, hostedBadgeCheck, localBadgeCheck } from './badgeSources.js';
import { meterCard } from './card.js';
import { loadMeterEnv } from './config.js';
import { IndexerData } from './data/indexer.js';
import { withFallback } from './data/port.js';
import { RegistryData } from './data/registry.js';
import { createMeterPublic } from './public.js';
import { MeterService } from './service.js';

async function main(): Promise<void> {
  const env = loadMeterEnv();
  const log = createLogger({ name: 'meter', level: env.LOG_LEVEL });
  const indexer = new IndexerData(new IndexerClient({ baseUrl: env.INDEXER_URL }));
  const reader = env.REGISTRY_READS ? new RegistryReader(createTestnetGrpcClient({ host: env.GRPC_HOST, port: env.GRPC_PORT })) : null;
  // The public node answers bursts with HTTP 429; the genesis check waits that out (STARTUP_READ_RETRY).
  if (reader !== null) await startupRead('testnet genesis check', () => reader.assertTestnet(), (r) => log('warn', 'node read retry', retryLogFields(r)));
  const data = withFallback(indexer, reader === null ? null : new RegistryData(reader));
  const hosted = env.HOSTED_BADGE_REFRESH ? new HostedRegistry() : null;
  const badges = new BadgeCache({
    data,
    ttlMs: env.BADGE_TTL_MS,
    ...(reader === null ? {} : { local: localBadgeCheck(reader) }),
    ...(hosted === null ? {} : { hosted: hostedBadgeCheck(hosted) }),
    onHostedError: (token, e) => log('warn', 'hosted check-badge refresh failed', { token: token.toString(), error: e instanceof Error ? e.name : 'error' }),
  });
  // Before an ok from a cached badge, the payment check re-reads the agent's record on chain and decides on it.
  const service = new MeterService({ data, badges, ...(reader === null ? {} : { agentOnChain: chainAgentView(reader) }) });
  const claude =
    env.ANTHROPIC_API_KEY === undefined
      ? null
      : createClaude({
          apiKey: env.ANTHROPIC_API_KEY,
          // One retry: an ask must answer inside tab-gate's upstream timeout (UPSTREAM_TIMEOUT_MS >= 60 s).
          maxRetries: 1,
          onUsage: (u) => log('info', 'claude usage', { ...u }),
        });
  if (claude === null) log('warn', 'ANTHROPIC_API_KEY is not set: POST /v1/ask answers 503');
  const ask = claude === null ? null : new AskService(claude, service);

  const cards = await agentCards({ cardsDir: env.CARDS_DIR, cardSha256: env.CARD_SHA256 }, () => meterCard({ publicBaseUrl: env.PUBLIC_BASE_URL, bureau: env.bureau }));
  const publicApp = createMeterPublic({
    card: cards.current,
    previousCards: cards.previous,
    publicBaseUrl: env.PUBLIC_BASE_URL,
    ...(env.TAB_GATE_URL === undefined ? {} : { gate: { url: env.TAB_GATE_URL } }),
    askLimit: new BuyerRateLimit({ perMinute: env.ASK_LIMIT_PER_MINUTE, burst: env.ASK_BURST }),
    log,
  });
  if (env.TAB_GATE_URL === undefined) log('warn', 'TAB_GATE_URL is not set: paid routes are not reachable on the public origin');
  const api = createMeterApi({ service, ask, log });

  const pub = await startServer(publicApp, env.PORT, { log });
  const priv = await startServer(api, env.API_PORT, { log });
  const shutdown = (): void => {
    void Promise.allSettled([pub.close(), priv.close(), badges.idle(), hosted?.close()]).then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((e: unknown) => {
  process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'meter failed to start', error: e instanceof Error ? e.message : String(e) })}\n`);
  process.exit(1);
});
