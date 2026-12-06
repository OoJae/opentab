/**
 * Starts the Bureau agent (`pnpm start`): reads the configuration, wires the indexer client, the
 * DRP-1 handler over testnet gRPC with its nonce store on `DRP_NONCE_DB` (default
 * `/data/drp-nonces.sqlite`, so a restart does not forget them) and, when `DRP_ANCHOR_KEY_FILE` is
 * set, its RegisterData anchor from the anchor account (otherwise packs carry the anchor payload
 * for the claimant), the optional draft model, and serves on `PORT`.
 */
import { agentCards, createClaude, createLogger, startServer } from '@opentab/agent-kit';
import { GrpcDrpChain } from '@opentab/drp';
import { IndexerClient } from '@opentab/indexer-client';
import { createTestnetGrpcClient, RegistryReader, retryLogFields, startupRead, WrongNetworkError } from '@opentab/registry';
import { createBureauApp } from './app.js';
import { bureauCard } from './card.js';
import { loadBureauConfig } from './config.js';
import { createBureauDrp, type DrpAnchor, loadDrpAnchor } from './drp.js';
import { BureauService } from './service.js';

const config = loadBureauConfig();
const log = createLogger({ name: 'bureau', level: config.logLevel });
const grpc = createTestnetGrpcClient({ host: config.grpc.host, port: config.grpc.port });
try {
  // The public node answers bursts with HTTP 429: ask again for up to 30 s, then start without it.
  const reader = new RegistryReader(grpc);
  await startupRead('testnet genesis check', () => reader.assertTestnet(), (r) => log('warn', 'node read retry', retryLogFields(r)), { budgetMs: 30_000 });
} catch (e) {
  if (e instanceof WrongNetworkError) throw e;
  log('warn', 'testnet node unreachable at start; DRP-1 answers 503 until it is', { error: e instanceof Error ? e.name : 'error' });
}

const anchor: DrpAnchor | null = config.drpAnchor === null ? null : await loadDrpAnchor(grpc, config.drpAnchor);
const drp = createBureauDrp({
  chain: new GrpcDrpChain(grpc, { bureau: config.bureau }),
  bureau: config.bureau,
  nonceDb: config.drpNonceDb,
  patternMinAccounts: config.patternMinAccounts,
  log,
  ...(anchor === null ? {} : { anchor: anchor.signer }),
});
const service = new BureauService({
  standing: new IndexerClient({ baseUrl: config.indexerUrl }),
  drp: drp.handler,
  draftsPerHour: config.draftsPerHour,
  draftsPerClientPerHour: config.draftsPerClientPerHour,
  reviewsPerHour: config.reviewsPerHour,
  reviewsPerClientPerHour: config.reviewsPerClientPerHour,
  log,
  ...(config.anthropicApiKey === null
    ? {}
    : { model: createClaude({ apiKey: config.anthropicApiKey, onUsage: (u) => log('info', 'claude usage', { ...u }) }) }),
});

const cards = await agentCards({ cardsDir: config.cards?.dir, cardSha256: config.cards?.sha256 }, () =>
  bureauCard({ publicBaseUrl: config.publicBaseUrl, bureau: config.bureau, ...(config.badge === null ? {} : { badge: config.badge }) }),
);
const app = createBureauApp({
  service,
  card: cards.current,
  previousCards: cards.previous,
  publicBaseUrl: config.publicBaseUrl,
  operatorToken: config.operatorToken,
  proxyMode: config.proxyMode,
  log,
});
const server = await startServer(app, config.port, { log });
log('info', 'bureau started', {
  drafts: config.anthropicApiKey !== null,
  memo: config.operatorToken !== null,
  drpNoncesDurable: drp.durable,
  drpAnchor: anchor === null ? null : anchor.address,
  clients: config.proxyMode,
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void server.close().finally(() => {
      drp.close();
      anchor?.close();
      process.exit(0);
    });
  });
}
