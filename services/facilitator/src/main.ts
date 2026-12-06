/**
 * Process entry: `tsx src/main.ts`. Reads the environment (.env.example lists it), loads the
 * sponsor and relay key files, migrates the ledger and serves HTTP.
 */
import { serve } from '@hono/node-server';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { assertTestnet, RegistryReader, retryLogFields, startupRead, TESTNET_CHANNEL_OPTIONS } from '@opentab/registry';
import { Pool } from 'pg';
import { GrpcChain } from './chain/grpc.js';
import { loadConfig } from './config.js';
import { createFacilitator } from './facilitator.js';
import { loadKeyFileSigner } from './keyFileSigner.js';
import { Ledger } from './ledger/ledger.js';
import { assertSearchPath, migrate, pgSqlClient, SCHEMA, SEARCH_PATH_OPTION } from './ledger/sql.js';
import { jsonLogger } from './metrics.js';

/** Recovery passes at start: the first, then one per grace period while rows stay pending. */
const MAX_RECOVERY_PASSES = 4;

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const grpc = new ConcordiumGRPCNodeClient(
    config.grpc.host,
    config.grpc.port,
    config.grpc.tls ? credentials.createSsl() : credentials.createInsecure(),
    // Keepalive: the public node's load balancer drops idle connections silently, so the first
    // sponsor or settle request after a quiet spell would hang to its deadline (TESTNET_CHANNEL_OPTIONS).
    { timeout: config.grpc.timeoutMs, clientOptions: { ...TESTNET_CHANNEL_OPTIONS } },
  );
  // The public node answers bursts with HTTP 429; the genesis check waits that out (STARTUP_READ_RETRY).
  await startupRead('testnet genesis check', () => assertTestnet(grpc), (r) => jsonLogger('warn', 'node read retry', retryLogFields(r)));
  const chain = new GrpcChain(grpc, { bureau: config.policy.bureau, registry: new RegistryReader(grpc) });

  // Every connection selects the facilitator's own schema, so the database can be shared with the indexer.
  const pool = new Pool({ connectionString: config.databaseUrl, options: SEARCH_PATH_OPTION, max: 10, statement_timeout: 10_000 });
  pool.on('error', (err) => jsonLogger('error', 'postgres pool error', { error: err.message }));
  const sql = pgSqlClient(pool);
  await assertSearchPath(sql);
  const applied = await migrate(sql);
  if (applied.length > 0) jsonLogger('info', 'ledger migrated', { schema: SCHEMA, versions: applied.join(',') });

  if (config.commit === null && (process.env['OPENTAB_COMMIT'] ?? '').trim() !== '') {
    jsonLogger('warn', 'commit not reported: OPENTAB_COMMIT must be 7 to 64 hex characters');
  }

  const sponsor = await loadKeyFileSigner(config.sponsorKeyFile);
  const relay = await loadKeyFileSigner(config.relayKeyFile);
  const { app, metricsApp, recover } = createFacilitator({
    chain,
    ledger: new Ledger(sql),
    sponsor,
    relay,
    policy: config.policy,
    log: jsonLogger,
    bodyLimitBytes: config.bodyLimitBytes,
    corsOrigins: config.corsOrigins,
    clientLimits: config.clientLimits,
    commit: config.commit,
    // /metrics never on the public domain: its own listener, or private-network callers only.
    metrics: config.metricsPort !== null ? 'none' : config.clientLimits.proxyMode === 'railway' ? 'private-network' : 'public',
  });

  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) =>
    jsonLogger('info', 'facilitator listening', {
      port: info.port,
      sponsor: sponsor.address,
      relay: relay.address,
      bureau: `<${config.policy.bureau.index},${config.policy.bureau.subindex}>`,
      commit: config.commit,
    }),
  );
  const metricsServer =
    config.metricsPort === null
      ? null
      : serve({ fetch: metricsApp.fetch, hostname: config.host, port: config.metricsPort }, (info) =>
          jsonLogger('info', 'facilitator metrics listening', { port: info.port }),
        );

  // Transactions a previous process submitted (or reserved) without recording their outcome. A
  // reservation the previous deployment may still be sending is left until it is older than the
  // grace period, so recovery runs again while anything stays pending.
  let passes = 0;
  const recovery = (): void => {
    passes += 1;
    recover()
      .then((report) => {
        if (report.pending > 0 && passes < MAX_RECOVERY_PASSES) setTimeout(recovery, config.policy.recoveryGraceMs).unref();
      })
      .catch((e: unknown) => jsonLogger('error', 'ledger recovery failed', { error: e instanceof Error ? e.message : String(e) }));
  };
  recovery();
  const shutdown = (): void => {
    server.close();
    metricsServer?.close();
    void pool.end();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((e: unknown) => {
  jsonLogger('error', 'facilitator failed to start', { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
