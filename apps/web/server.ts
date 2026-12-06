/**
 * Production entry: `tsx server.ts` (after `vite build`). Reads the environment, serves the build and
 * `/config.json`, and stops cleanly on SIGTERM/SIGINT.
 */
import { serve } from '@hono/node-server';
import { liveAgentReads } from './server/agentsLive.js';
import { createWebServer } from './server/app.js';
import { liveSellerCatalogs } from './server/catalogsLive.js';
import { ConfigError, loadServerConfig } from './server/config.js';
import { jsonLogger } from './server/log.js';

const logger = jsonLogger();

function start(): void {
  let config;
  try {
    config = loadServerConfig(process.env);
  } catch (e) {
    logger.error('config_invalid', { message: e instanceof ConfigError ? e.message : 'unreadable configuration' });
    process.exit(1);
  }
  const app = createWebServer({
    runtime: config.runtime,
    distDir: config.distDir,
    evidenceDir: config.evidenceDir,
    ciCardsDir: config.ciCardsDir,
    // Read on the first request for /agents.json, then cached (server/agents.ts).
    agentReads: liveAgentReads(config.runtime.nodeUrl, logger),
    // The registered sellers' terms documents, read on the first request, then cached (server/catalogs.ts).
    sellerCatalogs: liveSellerCatalogs(config.runtime.indexerUrl, logger),
    logger,
  });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    logger.info('listening', { port: info.port, network: config.runtime.network, bureauIndex: config.runtime.bureauIndex, evidenceDir: config.evidenceDir });
  });
  const stop = (signal: string): void => {
    logger.info('stopping', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

start();
