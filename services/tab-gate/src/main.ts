/**
 * Process entry: `tsx src/main.ts`. Reads the environment, connects to testnet (read-only) and to
 * keyd (the seller session key never enters this process), releases the calls a previous process
 * left in flight in the receipt store, and serves the gate. Imported (by a test), it starts nothing.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { accountAddressToBase58, type SellerView, TESTNET_CIS8, TESTNET_CIS8004, testnetGenesis } from '@opentab/codec';
import { registryChain } from '@opentab/handshake';
import { defaultSocketPath, KeydClient } from '@opentab/keyd';
import {
  assertTestnet,
  createTestnetGrpcClient,
  type ReadRetryInfo,
  type ReadRetryOptions,
  retryLogFields,
  startupRead,
} from '@opentab/registry';
import { type BureauPort, FinalizedBlockWatcher, GrpcBureauReader, HttpRelayClient, SqliteSellerStore } from '@opentab/seller';
import { z } from 'zod';
import { createTabGate } from './app.js';
import { loadEnv } from './config.js';

/**
 * The chain reads made before serving: the node's genesis must be testnet's, and the seller token
 * must be registered in the bureau. The public node answers bursts with HTTP 429 and has slow
 * spells, so each read is retried through transient errors (`startupRead`: STARTUP_READ_RETRY, up
 * to 10 attempts within 2 minutes); another network or an unregistered seller fails at once.
 * `retry` adjusts the preset (a clock in tests).
 */
export async function startupChecks(
  grpc: Parameters<typeof assertTestnet>[0],
  bureau: Pick<BureauPort, 'sellerOf'>,
  sellerToken: bigint,
  onRetry?: (info: ReadRetryInfo) => void,
  retry: Omit<ReadRetryOptions, 'label' | 'onRetry'> = {},
): Promise<SellerView> {
  await startupRead('testnet genesis check', () => assertTestnet(grpc), onRetry, retry);
  const seller = await startupRead(`sellerOf ${sellerToken}`, () => bureau.sellerOf(sellerToken), onRetry, retry);
  if (seller === null) throw new Error(`seller token ${sellerToken} is not registered in the bureau (registerSeller first)`);
  return seller;
}

/** Reads an owner-only secret file (passthrough mode). */
function readSecret(path: string): string {
  const st = statSync(path);
  if (!st.isFile() || (st.mode & 0o077) !== 0) throw new Error(`${path} must be a regular file with mode 600`);
  const secret = readFileSync(path, 'utf8').trim();
  if (secret.length < 32) throw new Error(`${path} must hold at least 32 characters`);
  return secret;
}

/** The facilitator's sponsor, which pays the fee of exact payments (`extra.feePayer`). */
async function feePayer(facilitatorUrl: string): Promise<string> {
  const res = await fetch(`${facilitatorUrl.replace(/\/+$/, '')}/supported`, { signal: AbortSignal.timeout(15_000) });
  const parsed = z
    .object({ kinds: z.array(z.object({ extra: z.object({ feePayer: z.string().max(64) }).loose() }).loose()).min(1) })
    .loose()
    .safeParse(await res.json());
  const kind = parsed.success ? parsed.data.kinds[0] : undefined;
  if (kind === undefined) throw new Error('the facilitator /supported answer has no feePayer');
  return kind.extra.feePayer;
}

async function main(): Promise<void> {
  const env = loadEnv(process.env);
  const log = (level: string, msg: string, fields: Record<string, unknown> = {}): void => {
    process.stdout.write(`${JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields })}\n`);
  };
  const grpc = createTestnetGrpcClient(env.grpc);
  const bureau = new GrpcBureauReader(grpc, env.bureau);
  const seller = await startupChecks(grpc, bureau, env.sellerToken, (r) => log('warn', 'node read retry', retryLogFields(r)));
  const keyd = new KeydClient({ socketPath: env.keydSocket ?? defaultSocketPath() });
  const store = new SqliteSellerStore(env.storePath);
  const gate = createTabGate({
    config: {
      genesis: testnetGenesis(),
      bureau: env.bureau,
      sellerToken: env.sellerToken,
      publicUrl: env.publicUrl,
      payTo: env.payTo ?? accountAddressToBase58(seller.wallet),
      upstream: env.upstream,
      prices: env.prices,
      mode: env.mode,
      upstreamTimeoutMs: env.upstreamTimeoutMs,
      maxRequestBytes: env.maxRequestBytes,
      ...(env.passthroughSecretFile === null ? {} : { passthroughSecret: readSecret(env.passthroughSecretFile) }),
    },
    signer: keyd.seller(env.keydSellerKey),
    bureau,
    store,
    relay: new HttpRelayClient({ baseUrl: env.facilitatorUrl }),
    handshakeChain: registryChain({ client: grpc, bureau: env.bureau }),
    // Its own client: a stream on `grpc` would be cut at every GRPC_TIMEOUT_MS deadline.
    events: new FinalizedBlockWatcher(createTestnetGrpcClient(env.grpcStream), { bureau: env.bureau, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 }),
    ...(env.exactPriceMicroCcd === null
      ? {}
      : {
          exact: {
            priceMicroCcd: env.exactPriceMicroCcd,
            feePayer: await feePayer(env.facilitatorUrl),
            facilitatorUrl: env.facilitatorUrl,
            fetch,
            // Every settlement, and any settled call that was not delivered, is logged.
            log,
          },
        }),
  });
  // Calls a previous process claimed and never answered are released before anything is served, so
  // the buyers' resent vouchers are served here at once (not refused 409 until pendingTimeoutMs).
  const recovered = await gate.engine.recover();
  if (recovered.released > 0) log('warn', 'released calls a previous process left in flight', { released: recovered.released, epoch: recovered.epoch.toString() });
  gate.start(env.reportIntervalMs, (e) => log('error', 'reporter', { error: e instanceof Error ? e.message : String(e) }));
  const server = serve({ fetch: gate.app.fetch, hostname: env.host, port: env.port }, (info) =>
    log('info', 'tab-gate listening', { port: info.port, mode: env.mode, sellerToken: env.sellerToken.toString() }),
  );
  const shutdown = (): void => {
    gate.stop();
    server.close(() => {
      store.close();
      keyd.close();
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

/** Whether this module is the process entry (`tsx src/main.ts`) rather than imported. */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().catch((e: unknown) => {
    process.stderr.write(`tab-gate failed to start: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
