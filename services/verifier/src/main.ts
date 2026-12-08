/**
 * Process entry point: reads the configuration and key files, connects to testnet, and serves the
 * attestor API. Run with `pnpm --dir services/verifier start`.
 */
import { serve } from '@hono/node-server';
import { bytesEqual, testnetGenesis, toHex } from '@opentab/codec';
import { assertTestnet, createTestnetGrpcClient, RegistryReader, retryLogFields, startupRead } from '@opentab/registry';
import { ANCHOR_FINALITY_WAIT, chainFailureFields, GrpcChain } from './adapters/grpcChain.js';
import { HttpVerificationService } from './adapters/verificationService.js';
import { createApp } from './app.js';
import { AuditCipher, AuditLog } from './audit.js';
import { loadConfig, type VerifierConfig } from './config.js';
import type { VerifierDeps } from './deps.js';
import { anchorsLeftToday } from './flows/common.js';
import { jsonLogger } from './logger.js';
import { Metrics } from './metrics.js';
import { FixedWindowLimiter } from './rateLimit.js';
import { keydProbe, Readiness } from './readiness.js';
import { readSecretFile } from './secrets.js';
import { KeydClient } from '@opentab/keyd';
import { type AttestorSigner, SeedAttestorSigner } from './signer.js';
import { VerifierStore } from './store.js';
import { SubjectKeyer } from './subjectKey.js';

const PURGE_INTERVAL_MS = 3_600_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

async function main(): Promise<void> {
  const logger = jsonLogger();
  const config = loadConfig(process.env);
  const now = Date.now;

  const { production, ci, keyd } = attestorSigners(config);
  if (ci !== null && bytesEqual(await ci.publicKey(), await production.publicKey())) {
    throw new Error('the CI attestor key must differ from the production attestor key');
  }
  if (ci === null && (config.ciTokenSha256 !== null || config.ciOwners.length > 0)) {
    logger.warn('ci_attestation_disabled', { reason: 'no CI attestor key is configured' });
  }
  if (config.commit === null && (process.env['OPENTAB_COMMIT'] ?? '').trim() !== '') {
    logger.warn('commit_not_reported', { reason: 'OPENTAB_COMMIT is not 7 to 64 hex characters' });
  }
  // Every secret is read and checked before the first network call.
  const auditCipher = new AuditCipher(readSecretFile(config.keyFiles.audit, 'AUDIT_KEY_FILE'));
  const subjectKeys = new SubjectKeyer(readSecretFile(config.keyFiles.subjectHmac, 'SUBJECT_HMAC_KEY_FILE'));

  const grpc = createTestnetGrpcClient({ host: config.grpcHost, port: config.grpcPort, timeoutMs: config.grpcTimeoutMs });
  // The public node answers bursts with HTTP 429; the genesis check waits that out (STARTUP_READ_RETRY).
  await startupRead('testnet genesis check', () => assertTestnet(grpc), (r) => logger.warn('node_read_retry', retryLogFields(r)));
  const store = VerifierStore.open(config.dbPath);
  const audit = new AuditLog(store, auditCipher, now, config.auditRetentionMs);

  const chain = new GrpcChain(grpc, new RegistryReader(grpc), config.anchorAccount, ANCHOR_FINALITY_WAIT, (read, e) =>
    logger.warn('chain_read_failed', chainFailureFields(read, e)),
  );
  const cvs = new HttpVerificationService({ baseUrl: config.cvsUrl, timeoutMs: config.cvsTimeoutMs, healthUrl: config.cvsHealthUrl });
  const deps: VerifierDeps = {
    settings: {
      genesis: testnetGenesis(),
      bureau: config.bureau,
      anchorAccount: config.anchorAccount,
      policy: config.policy,
      offeredTiers: config.offeredTiers,
      requestTtlMs: config.requestTtlMs,
      attestationTtlMs: config.attestationTtlMs,
      maxVerifyAttempts: config.maxVerifyAttempts,
      ci: { tokenSha256: config.ciTokenSha256, owners: new Set(config.ciOwners) },
    },
    chain,
    cvs,
    store,
    audit,
    signers: { production, ci },
    subjectKeys,
    now,
    logger,
    metrics: new Metrics(),
    inFlight: new Set(),
    anchorBudget: new FixedWindowLimiter(config.anchorsPerDay, DAY_MS, now),
    newOwnerAnchors: { reserved: config.anchorsReservedForNewOwners, owners: new FixedWindowLimiter(1, DAY_MS, now) },
    createQuotas: {
      perOwner: new FixedWindowLimiter(config.createPerOwnerPerHour, HOUR_MS, now),
      perTerms: new FixedWindowLimiter(config.createPerTermsPerHour, HOUR_MS, now),
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };

  const readiness = new Readiness(
    {
      cvs: () => cvs.health(),
      keyd: keyd === null || config.keyd === null ? null : keydProbe(keyd, config.keyd.attestorKey),
      anchorBalance: () => chain.accountBalance(config.anchorAccount),
      anchorsLeftToday: () => anchorsLeftToday(deps),
    },
    { anchorAccount: config.anchorAccount, lowFloatMicroCcd: config.anchorLowFloatMicroCcd, now },
  );

  const app = createApp(deps, {
    corsOrigins: config.corsOrigins,
    proxyMode: config.proxyMode,
    createPerClientPerHour: config.createPerClientPerHour,
    createPerClientPerDay: config.createPerClientPerDay,
    callsPerClientPerHour: config.callsPerClientPerHour,
    readiness,
    metricsTokenSha256: config.metricsTokenSha256,
    commit: config.commit,
  });

  const purge = (): void => logger.info('audit_purged', { deleted: audit.purge() });
  purge();
  const timer = setInterval(purge, PURGE_INTERVAL_MS);
  timer.unref();

  const attestorKey = toHex(await production.publicKey());
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) =>
    logger.info('listening', {
      port: info.port,
      attestorKey,
      ci: ci !== null,
      proxyMode: config.proxyMode,
      offeredTiers: config.offeredTiers.join(','),
      commit: config.commit,
    }),
  );
  const shutdown = (): void => {
    clearInterval(timer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

/** keyd's attestor keys over its socket (production), or seed files read now (dev and CI). */
function attestorSigners(config: VerifierConfig): { production: AttestorSigner; ci: AttestorSigner | null; keyd: KeydClient | null } {
  if (config.keyd !== null) {
    const keyd = new KeydClient({ socketPath: config.keyd.socketPath });
    return {
      production: keyd.attestor(config.keyd.attestorKey),
      ci: config.keyd.ciAttestorKey === null ? null : keyd.attestor(config.keyd.ciAttestorKey),
      keyd,
    };
  }
  if (config.keyFiles.attestor === null) throw new Error('no attestor key is configured');
  return {
    production: new SeedAttestorSigner(readSecretFile(config.keyFiles.attestor, 'ATTESTOR_SEED_FILE')),
    ci: config.keyFiles.ciAttestor === null ? null : new SeedAttestorSigner(readSecretFile(config.keyFiles.ciAttestor, 'CI_ATTESTOR_SEED_FILE')),
    keyd: null,
  };
}

main().catch((e: unknown) => {
  process.stderr.write(`verifier failed to start: ${e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error'}\n`);
  process.exit(1);
});
