/**
 * Runs the indexer against testnet (read-only) with an in-memory PGlite database instead of
 * Postgres, for local development of the web app and agents. State is lost on exit.
 *
 * Usage (from services/indexer): pnpm dev:memory   (the rest of the environment as in .env.example)
 */
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { PGlite } from '@electric-sql/pglite';
import { assertTestnet, retryLogFields, startupRead } from '@opentab/registry';
import { loadConfig } from '../src/config.js';
import { migrate, pgliteSql } from '../src/db/sql.js';
import { jsonLogger } from '../src/log.js';
import { startIndexer } from '../src/server.js';
import { shutdown } from '../src/shutdown.js';

const config = loadConfig({ DATABASE_URL: 'pglite:memory', ...process.env });
const log = jsonLogger(config.logLevel);
const grpc = new ConcordiumGRPCNodeClient(
  config.grpc.host,
  config.grpc.port,
  config.grpc.tls ? credentials.createSsl() : credentials.createInsecure(),
  { timeout: config.grpc.timeoutMs },
);
await startupRead('testnet genesis check', () => assertTestnet(grpc), (r) => log('warn', 'node read retry', retryLogFields(r)));
const db = new PGlite();
const sql = pgliteSql(db);
await migrate(sql);
const running = await startIndexer({ config, sql, grpc, log });
const stop = (): void => {
  void shutdown(
    [
      { name: 'indexer', run: () => running.stop() },
      { name: 'pglite', run: () => db.close() },
    ],
    { log },
  );
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
