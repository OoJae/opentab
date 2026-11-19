/**
 * Starts the Bureau agent (`pnpm start`): reads the configuration, wires the indexer client, the
 * DRP-1 handler over testnet gRPC (read-only; no anchor signer is wired, so packs carry the anchor
 * payload for the claimant), the optional draft model, and serves on `PORT`.
 */
import { agentCards, createClaude, createLogger, startServer } from '@opentab/agent-kit';
import { createDrpHandler, GrpcDrpChain } from '@opentab/drp';
import { IndexerClient } from '@opentab/indexer-client';
import { createTestnetGrpcClient, RegistryReader, WrongNetworkError } from '@opentab/registry';
import { createBureauApp } from './app.js';
import { bureauCard } from './card.js';
import { loadBureauConfig } from './config.js';
import { BureauService } from './service.js';

const config = loadBureauConfig();
const log = createLogger({ name: 'bureau', level: config.logLevel });
const grpc = createTestnetGrpcClient({ host: config.grpc.host, port: config.grpc.port });
try {
  await new RegistryReader(grpc).assertTestnet();
} catch (e) {
  if (e instanceof WrongNetworkError) throw e;
  log('warn', 'testnet node unreachable at start; DRP-1 answers 503 until it is', { error: e instanceof Error ? e.name : 'error' });
}

const service = new BureauService({
  standing: new IndexerClient({ baseUrl: config.indexerUrl }),
  drp: createDrpHandler({ chain: new GrpcDrpChain(grpc, { bureau: config.bureau }), bureau: config.bureau, patternMinAccounts: config.patternMinAccounts, log }),
  draftsPerHour: config.draftsPerHour,
  reviewsPerHour: config.reviewsPerHour,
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
  log,
});
const server = await startServer(app, config.port, { log });
log('info', 'bureau started', { drafts: config.anthropicApiKey !== null, memo: config.operatorToken !== null });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void server.close().finally(() => process.exit(0));
  });
}
