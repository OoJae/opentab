/**
 * Process entry: `tsx src/main.ts`. Reads the environment (.env.example), checks the node is on
 * testnet, migrates Postgres and starts the indexer (src/server.ts). On SIGTERM/SIGINT it stops the
 * indexer, closes the pool and exits within a few seconds (src/shutdown.ts).
 */
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { assertTestnet, retryLogFields, startupRead, TESTNET_CHANNEL_OPTIONS } from '@opentab/registry';
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { assertSearchPath, migrate, pgSql, SCHEMA, SEARCH_PATH_OPTION } from './db/sql.js';
import { jsonLogger, messageOf } from './log.js';
import { startIndexer } from './server.js';
import { shutdown } from './shutdown.js';

async function main(): Promise<void> {
  const cfg = loadConfig(process.env);
  const log = jsonLogger(cfg.logLevel);
  const grpc = new ConcordiumGRPCNodeClient(
    cfg.grpc.host,
    cfg.grpc.port,
    cfg.grpc.tls ? credentials.createSsl() : credentials.createInsecure(),
    // Keepalive: the public node's load balancer drops idle connections silently (TESTNET_CHANNEL_OPTIONS).
    { timeout: cfg.grpc.timeoutMs, clientOptions: { ...TESTNET_CHANNEL_OPTIONS } },
  );
  // The public node answers bursts with HTTP 429; the genesis check waits that out (STARTUP_READ_RETRY).
  await startupRead('testnet genesis check', () => assertTestnet(grpc), (r) => log('warn', 'node read retry', retryLogFields(r)));
  // Every connection selects the indexer's own schema, so the database can be shared with the facilitator.
  const pool = new Pool({ connectionString: cfg.databaseUrl, options: SEARCH_PATH_OPTION, max: 10, statement_timeout: 30_000 });
  pool.on('error', (err) => log('error', 'postgres pool error', { error: err.message }));
  const sql = pgSql(pool);
  await assertSearchPath(sql);
  const applied = await migrate(sql);
  if (applied.length > 0) log('info', 'database migrated', { schema: SCHEMA, versions: applied.join(',') });
  const running = await startIndexer({ config: cfg, sql, grpc, log });
  let stopping = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    log('info', 'shutdown requested', { signal });
    void shutdown(
      [
        { name: 'indexer', run: () => running.stop() },
        // Waits for a block write still holding a connection, then closes the rest.
        { name: 'postgres pool', run: () => pool.end() },
      ],
      { log },
    );
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
}

main().catch((e: unknown) => {
  jsonLogger()('error', 'indexer failed to start', { error: messageOf(e) });
  process.exit(1);
});
