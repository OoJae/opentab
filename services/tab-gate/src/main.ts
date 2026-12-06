/**
 * Process entry: `tsx src/main.ts`. Reads the environment, connects to testnet (read-only) and to
 * keyd (the seller session key never enters this process), releases the calls a previous process
 * left in flight in the receipt store, and serves the gate. Imported (by a test), it starts nothing;
 * `main()` takes its outside world as parameters, so a test runs it without a chain or a socket.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { accountAddressToBase58, type ContractAddress, type SellerView, TESTNET_CIS8, TESTNET_CIS8004, testnetGenesis } from '@opentab/codec';
import { type CardSource, HANDSHAKE_PATH, isUrlDeclared, registryAdapters } from '@opentab/handshake';
import { defaultSocketPath, KeydClient } from '@opentab/keyd';
import {
  assertTestnet,
  createTestnetGrpcClient,
  type ReadRetryInfo,
  type ReadRetryOptions,
  retryLogFields,
  startupRead,
} from '@opentab/registry';
import { type BureauPort, FinalizedBlockWatcher, GrpcBureauReader, HttpRelayClient, SqliteSellerStore, type WatcherGrpcClient } from '@opentab/seller';
import { z } from 'zod';
import { createTabGate, type TabGate } from './app.js';
import { loadEnv, type TabGateEnv } from './config.js';
import { ExactPaymentLog, exactFloorMicroCcd } from './exact.js';
import { SqliteExactDeliveryStore } from './exactStore.js';
import { SqliteOwnerBudgetStore } from './ownerBudgetStore.js';
import { handshakeChecks, handshakeLimits } from './handshake.js';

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

/** The chain read {@link checkExactFloor} makes (web-sdk's `getBlockChainParameters`). */
export interface ChainRatesReader {
  getBlockChainParameters(): Promise<{ readonly microGTUPerEuro: { readonly numerator: bigint; readonly denominator: bigint } }>;
}

/**
 * Logs whether the exact price meets the €0.05 floor at the chain's current CCD/EUR rate. The rate
 * moves while a price is fixed, so a price under the floor is a warning, never a refusal to start;
 * so is a rate that cannot be read.
 */
export async function checkExactFloor(chain: ChainRatesReader, priceMicroCcd: bigint, log: GateLog): Promise<void> {
  let floor: bigint;
  try {
    floor = exactFloorMicroCcd((await chain.getBlockChainParameters()).microGTUPerEuro);
  } catch (e) {
    log('warn', 'exact price not checked against the EUR 0.05 floor: the chain rate could not be read', { error: e instanceof Error ? e.message : String(e) });
    return;
  }
  const fields = { priceMicroCcd: priceMicroCcd.toString(), floorMicroCcd: floor.toString() };
  if (priceMicroCcd < floor) log('warn', 'exact price is under the EUR 0.05 floor at the chain rate; raise EXACT_PRICE_MICROCCD', fields);
  else log('info', 'exact price meets the EUR 0.05 floor at the chain rate', fields);
}

/**
 * Logs whether this seller's registered card hashes to its on-chain `metadata_hash` and declares the
 * handshake URL buyers dial. With the card check on, every handshake is refused while it does not,
 * so this says so at start (and fills the card cache) instead of at the first buyer. Never a
 * refusal to start: the gate still serves the tabs already open.
 */
export async function checkOwnCard(cards: CardSource, sellerToken: bigint, handshakeUrl: string, log: GateLog): Promise<void> {
  let card: Awaited<ReturnType<CardSource['verifiedCard']>>;
  try {
    card = await cards.verifiedCard(sellerToken);
  } catch (e) {
    log('warn', 'own card not checked at start: it could not be fetched; each handshake fetches it again', { error: e instanceof Error ? e.message : String(e) });
    return;
  }
  if (card === null) {
    log('error', 'own card is missing or does not hash to its on-chain metadata_hash: handshakes are refused (card_unavailable) until the card is served or pinned again', { sellerToken: sellerToken.toString() });
  } else if (!isUrlDeclared(handshakeUrl, card.json)) {
    log('error', 'own card does not declare the handshake URL: handshakes are refused (url_not_in_card) until a card that does is pinned', { handshakeUrl });
  } else if (card.signature?.status === 'invalid') {
    log('error', 'own card carries a signature that does not verify: handshakes are refused (card_signature_invalid) until a card signed by a key the owner bound is pinned', {
      reason: card.signature.reason,
    });
  } else {
    log('info', 'own card declares the handshake URL', { handshakeUrl });
  }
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

/** The process log: one JSON line per event on stdout. */
export type GateLog = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;

/**
 * The finalized-block watcher of the check_spend cache, its stream errors logged: each is followed
 * by a reconnect, and while it reconnects the cache relies on its 30 s TTL alone. Its counters reach
 * `/metrics` (`tabgate_watcher_*`).
 */
export function finalizedWatcher(client: WatcherGrpcClient, bureau: ContractAddress, log: GateLog): FinalizedBlockWatcher {
  const watcher: FinalizedBlockWatcher = new FinalizedBlockWatcher(
    client,
    { bureau, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 },
    {
      onError: (e) =>
        log('warn', 'finalized-block stream failed; reconnecting (check_spend answers live up to 30 s meanwhile)', {
          error: e instanceof Error ? e.message.slice(0, 256) : String(e).slice(0, 256),
          errors: watcher.stats.errors,
          lastBlockHeight: watcher.stats.lastBlockHeight?.toString() ?? null,
        }),
    },
  );
  return watcher;
}

const stdoutLog: GateLog = (level, msg, fields = {}) => {
  process.stdout.write(`${JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields })}\n`);
};

/** A gate built from the environment, with what has to be closed when it stops. */
export interface BuiltGate {
  readonly gate: Pick<TabGate, 'app' | 'engine' | 'start' | 'stop'>;
  /** Closes the stores and the keyd connection (after the server closed). */
  close(): void;
}

/** The HTTP server main() starts; `close` stops accepting and calls back once open requests ended. */
export interface GateServer {
  close(done?: (err?: Error) => void): unknown;
}

/** What main() takes from the outside world. The defaults are the live ones; tests replace them. */
export interface MainDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: GateLog;
  /** Connects to the chain and keyd, checks the seller and builds the gate (default {@link buildLiveGate}). */
  readonly build: (env: TabGateEnv, log: GateLog) => Promise<BuiltGate>;
  /** Starts serving (default: @hono/node-server's `serve`). */
  readonly serve: (
    options: { readonly fetch: (request: Request) => Response | Promise<Response>; readonly hostname: string; readonly port: number },
    listening: (info: { port: number }) => void,
  ) => GateServer;
  readonly onSignal: (signal: 'SIGTERM' | 'SIGINT', handler: () => void) => void;
  readonly exit: (code: number) => void;
}

/**
 * The live gate: testnet reads (genesis and seller registration checked first), keyd for the
 * seller key, the SQLite receipt store, and the exact payments' delivery state in a table of the
 * same SQLite file, so a payment settled before a restart is served or refused as it should be.
 */
export async function buildLiveGate(env: TabGateEnv, log: GateLog): Promise<BuiltGate> {
  const grpc = createTestnetGrpcClient(env.grpc);
  const bureau = new GrpcBureauReader(grpc, env.bureau);
  const seller = await startupChecks(grpc, bureau, env.sellerToken, (r) => log('warn', 'node read retry', retryLogFields(r)));
  if (env.exactPriceMicroCcd !== null) await checkExactFloor(grpc, env.exactPriceMicroCcd, log);
  // The handshake's chain reads and its P1 checks over one client; badges, cards and credentials
  // are cached per token or account for HANDSHAKE_CACHE_TTL_MS.
  const adapters = registryAdapters({ client: grpc, bureau: env.bureau, cache: { ttlMs: env.handshake.cacheTtlMs } });
  const checks = handshakeChecks(env.handshake, adapters);
  log('info', 'handshake checks', {
    badge: checks.badges !== undefined,
    credentials: checks.credentials !== undefined,
    card: checks.cards !== undefined,
    perBadgeLimit: env.handshake.perBadgeLimit,
    perSourceLimit: env.handshake.perSourceLimit,
    proxy: env.handshake.proxy,
    minTabLimitMicroCcd: env.localPolicy.minTabLimit?.toString() ?? null,
    newTabsPerOwnerPerDay: env.localPolicy.maxNewTabsPerOwnerPerDay ?? null,
  });
  log('info', 'call limits', {
    upstreamTimeoutMs: env.upstreamTimeoutMs,
    pendingTimeoutMs: env.pendingTimeoutMs,
    maxUnprovenMicroCcd: env.maxUnprovenMicroCcd?.toString() ?? null,
    paidRefusalLimit: env.paidRefusalLimit,
    maxTabIdAhead: env.maxTabIdAhead.toString(),
  });
  if (checks.cards !== undefined) {
    await checkOwnCard(checks.cards, env.sellerToken, `${env.publicUrl}${HANDSHAKE_PATH}`, log);
    // Cached by now: the A2A binding's URL costs no second fetch.
    if (env.handshakeA2aUrl !== null) await checkOwnCard(checks.cards, env.sellerToken, env.handshakeA2aUrl, log);
  }
  if (env.handshakeA2aUrl !== null) log('info', 'handshake A2A binding relayed from the agent', { handshakeA2aUrl: env.handshakeA2aUrl });
  if (env.aauth !== null) log('info', 'AAuth agent tokens verified when presented', { issuers: env.aauth.issuers, authority: env.aauth.authority });
  const exact =
    env.exactPriceMicroCcd === null
      ? null
      : {
          priceMicroCcd: env.exactPriceMicroCcd,
          feePayer: await feePayer(env.facilitatorUrl),
          facilitatorUrl: env.facilitatorUrl,
          fetch,
          // Every settlement, and any settled call that was not delivered, is logged.
          log: (level: 'info' | 'warn' | 'error', msg: string, fields: Record<string, unknown>) => log(level, msg, fields),
        };
  const keyd = new KeydClient({ socketPath: env.keydSocket ?? defaultSocketPath() });
  const store = new SqliteSellerStore(env.storePath);
  const deliveries = exact === null ? null : new SqliteExactDeliveryStore(env.storePath);
  const ownerTabs = new SqliteOwnerBudgetStore(env.storePath);
  const close = (): void => {
    ownerTabs.close();
    deliveries?.close();
    store.close();
    keyd.close();
  };
  try {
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
        pendingTimeoutMs: env.pendingTimeoutMs,
        maxUnprovenMicroCcd: env.maxUnprovenMicroCcd,
        maxTabIdAhead: env.maxTabIdAhead,
        maxRequestBytes: env.maxRequestBytes,
        handshake: handshakeLimits(env.handshake),
        ...(env.paidRefusalLimit === null ? {} : { paidRefusalLimit: env.paidRefusalLimit }),
        ...(env.handshakeA2aUrl === null ? {} : { handshakeA2aUrl: env.handshakeA2aUrl }),
        ...(env.mcpTools === null ? {} : { mcp: { tools: env.mcpTools } }),
        ...(env.aauth === null ? {} : { aauth: env.aauth }),
        ...(env.passthroughSecretFile === null ? {} : { passthroughSecret: readSecret(env.passthroughSecretFile) }),
      },
      signer: keyd.seller(env.keydSellerKey),
      bureau,
      store,
      relay: new HttpRelayClient({ baseUrl: env.facilitatorUrl }),
      handshakeChain: adapters.chain,
      handshakeChecks: checks,
      // No tab under the floor, and a cap on one line owner's new tabs a day (SEC-5), counted in
      // the store file so a restart does not reset it.
      localPolicy: env.localPolicy,
      ownerBudgetStore: ownerTabs,
      // Its own client: a stream on `grpc` would be cut at every GRPC_TIMEOUT_MS deadline.
      events: finalizedWatcher(createTestnetGrpcClient(env.grpcStream), env.bureau, log),
      ...(exact === null || deliveries === null ? {} : { exact, exactPayments: new ExactPaymentLog({ store: deliveries }) }),
      ...(env.aauth === null ? {} : { aauthLog: (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => log(level, msg, fields) }),
    });
    return { gate, close };
  } catch (e) {
    close();
    throw e;
  }
}

const LIVE: MainDeps = {
  env: process.env,
  log: stdoutLog,
  build: buildLiveGate,
  serve: (options, listening) => serve({ fetch: options.fetch, hostname: options.hostname, port: options.port }, listening),
  onSignal: (signal, handler) => void process.once(signal, handler),
  exit: (code) => process.exit(code),
};

/**
 * Starts the gate: reads the environment, builds the gate, releases the calls a previous process
 * left in flight in the receipt store (`engine.recover()`), and only then starts the reporter and
 * the server. SIGTERM / SIGINT stop the gate, close the server, then the stores, and exit.
 */
export async function main(over: Partial<MainDeps> = {}): Promise<{ readonly server: GateServer; readonly shutdown: () => void }> {
  const d: MainDeps = { ...LIVE, ...over };
  const env = loadEnv(d.env);
  const { gate, close } = await d.build(env, d.log);
  // Calls a previous process claimed and never answered are released before anything is served, so
  // the buyers' resent vouchers are served here at once (not refused 409 until pendingTimeoutMs).
  const recovered = await gate.engine.recover();
  if (recovered.released > 0) d.log('warn', 'released calls a previous process left in flight', { released: recovered.released, epoch: recovered.epoch.toString() });
  gate.start(env.reportIntervalMs, (e) => d.log('error', 'reporter', { error: e instanceof Error ? e.message : String(e) }));
  const server = d.serve({ fetch: gate.app.fetch, hostname: env.host, port: env.port }, (info) =>
    d.log('info', 'tab-gate listening', { port: info.port, mode: env.mode, sellerToken: env.sellerToken.toString(), mcpTools: env.mcpTools?.length ?? 0 }),
  );
  const shutdown = (): void => {
    gate.stop();
    server.close(() => {
      close();
      d.exit(0);
    });
  };
  d.onSignal('SIGTERM', shutdown);
  d.onSignal('SIGINT', shutdown);
  return { server, shutdown };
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
