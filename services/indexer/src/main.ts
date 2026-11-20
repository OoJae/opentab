/**
 * Process entry: `tsx src/main.ts`. Reads the environment (.env.example), checks the node is on
 * testnet, migrates Postgres and starts the indexer (src/server.ts).
 */
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { assertTestnet } from '@opentab/registry';
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { assertSearchPath, migrate, pgSql, SCHEMA, SEARCH_PATH_OPTION } from './db/sql.js';
import { jsonLogger, messageOf } from './log.js';
import { startIndexer } from './server.js';

async function main(): Promise<void> {
  const cfg = loadConfig(process.env);
  const log = jsonLogger(cfg.logLevel);
  const grpc = new ConcordiumGRPCNodeClient(
    cfg.grpc.host,
    cfg.grpc.port,
    cfg.grpc.tls ? credentials.createSsl() : credentials.createInsecure(),
    { timeout: cfg.grpc.timeoutMs },
  );
  await assertTestnet(grpc);
  // Every connection selects the indexer's own schema, so the database can be shared with the facilitator.
  const pool = new Pool({ connectionString: cfg.databaseUrl, options: SEARCH_PATH_OPTION, max: 10, statement_timeout: 30_000 });
  pool.on('error', (err) => log('error', 'postgres pool error', { error: err.message }));
  const sql = pgSql(pool);
  await assertSearchPath(sql);
  const applied = await migrate(sql);
  if (applied.length > 0) log('info', 'database migrated', { schema: SCHEMA, versions: applied.join(',') });
  const running = await startIndexer({ config: cfg, sql, grpc, log });
  const shutdown = (): void => {
    void running.stop().then(() => pool.end());
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((e: unknown) => {
  jsonLogger()('error', 'indexer failed to start', { error: messageOf(e) });
  process.exit(1);
});
