/**
 * Lapse's entry point (bin/lapse.mjs, `pnpm start`):
 *
 * ```
 * lapse serve   card, A2A status and GET /v1/status (and, with RUN_ON_START=run|cure|probe, that
 *               command once at start: what a hosted service without a shell can run)
 * lapse run     open or attach the tab, buy until the switch trips, never settle
 * lapse cure    one settleTab on the Defaulted tab
 * lapse probe   try to open a tab (Lapse-3, the defaulted owner's second agent: expect 403 owner_defaulted)
 * ```
 *
 * Every report printed is labelled STAGED. Signing keys stay in keyd (`KEYD_SOCKET`); the wallet
 * key file is loaded by path at runtime (`WALLET_KEY_FILE`).
 */
import { agentCards, createClaude, createLogger, EnvError, type Logger, startServer } from '@opentab/agent-kit';
import { GrpcClientChain, HttpFacilitator, OpenTabClient } from '@opentab/client';
import { testnetGenesis } from '@opentab/codec';
import { registryAdapters } from '@opentab/handshake';
import { KeydClient, KeyFileAccountSigner } from '@opentab/keyd';
import { createTestnetGrpcClient } from '@opentab/registry';
import { clientTabs } from './adapters/client.js';
import { createLapseApp } from './app.js';
import { lapseCard } from './card.js';
import { type DrillConfig, loadDrillConfig, loadServeConfig } from './config.js';
import { cureLapse } from './cure.js';
import { runLapse } from './loop.js';
import { probeLapse } from './probe.js';
import { queryUrl } from './queries.js';
import { stagedLogger } from './staged.js';
import { FileStateStore } from './state.js';

async function drillDeps(config: DrillConfig, log: Logger) {
  const grpc = createTestnetGrpcClient({ host: config.grpc.host, port: config.grpc.port });
  const keyd = new KeydClient({ socketPath: config.keydSocket });
  const handshake = registryAdapters({ client: grpc, bureau: config.bureau });
  const client = new OpenTabClient({
    genesis: testnetGenesis(),
    bureau: config.bureau,
    buyerToken: config.agentToken,
    lineId: config.lineId,
    signer: keyd.buyer(config.keydBuyerKey),
    wallet: await KeyFileAccountSigner.fromFile(config.walletKeyFile),
    chain: new GrpcClientChain(grpc, { bureau: config.bureau }),
    facilitator: new HttpFacilitator({ baseUrl: config.facilitatorUrl }),
    handshakeChain: handshake.chain,
    // Meter's badge and card are checked before every handshake (HANDSHAKE_SELLER_CHECKS).
    ...(config.sellerChecks ? { cards: handshake.cards, badges: handshake.badges } : {}),
  });
  const first = config.meterQueries[0];
  if (first === undefined) throw new Error('METER_QUERIES is empty');
  const tabs = clientTabs({
    client,
    offerUrl: queryUrl(config.meterUrl, first, config.agentToken),
    sellerToken: config.meterSellerToken,
    limit: config.tabLimit,
    cycleMs: config.drill.cycleMs,
    maxLanes: config.maxLanes,
  });
  const model = config.anthropicApiKey === null ? undefined : createClaude({ apiKey: config.anthropicApiKey, onUsage: (u) => log('info', 'claude usage', { ...u }) });
  return { tabs, model, store: new FileStateStore(config.stateFile) };
}

async function run(config: DrillConfig, log: Logger, signal?: AbortSignal) {
  const { tabs, model, store } = await drillDeps(config, log);
  return runLapse({
    agent: config.agent,
    agentToken: config.agentToken,
    meterOrigin: config.meterUrl,
    menu: config.meterQueries,
    tabs,
    store,
    switchAfterCalls: config.switchAfterCalls,
    drill: config.drill,
    intervalMs: config.callIntervalMs,
    log,
    ...(model === undefined ? {} : { model }),
    ...(signal === undefined ? {} : { signal }),
  });
}

const command = process.argv[2] ?? 'serve';
const serve = loadServeConfig();
const base = createLogger({ name: serve.agent.toLowerCase(), level: serve.logLevel });
const log = stagedLogger(base, serve.agent);

/** Prints a (STAGED) report as JSON and exits; open gRPC and keyd connections would keep the process alive. */
async function finish(report: unknown): Promise<never> {
  await new Promise<void>((resolve) => process.stdout.write(`${JSON.stringify(report, null, 2)}\n`, () => resolve()));
  process.exit(0);
}

async function command_(name: string): Promise<void> {
  if (name === 'run') return finish(await run(loadDrillConfig(), base));
  if (name === 'cure') {
    const config = loadDrillConfig();
    const { tabs, store } = await drillDeps(config, log);
    return finish(await cureLapse({ agent: config.agent, tabs, store, log: base }));
  }
  if (name === 'probe') {
    const config = loadDrillConfig();
    const { tabs } = await drillDeps(config, log);
    return finish(await probeLapse({ agent: config.agent, tabs, log: base }));
  }
  if (name !== 'serve') {
    process.stderr.write('usage: lapse [serve|run|cure|probe]\n');
    process.exit(2);
  }
  const store = new FileStateStore(serve.stateFile);
  const drill = serve.onStart === 'off' ? null : loadDrillConfig();
  const cards = await agentCards({ cardsDir: serve.cards?.dir, cardSha256: serve.cards?.sha256 }, () =>
    lapseCard({ agent: serve.agent, publicBaseUrl: serve.publicBaseUrl, bureau: serve.bureau, ...(serve.badge === null ? {} : { badge: serve.badge }) }),
  );
  const app = createLapseApp({
    agent: serve.agent,
    card: cards.current,
    previousCards: cards.previous,
    publicBaseUrl: serve.publicBaseUrl,
    store,
    log,
    ...(drill === null ? {} : { switchAfterCalls: drill.switchAfterCalls }),
  });
  const server = await startServer(app, serve.port, { log });
  const stop = new AbortController();
  if (drill !== null) {
    const what = serve.onStart;
    const job: Promise<unknown> =
      what === 'cure'
        ? drillDeps(drill, log).then(({ tabs, store: drillStore }) => cureLapse({ agent: drill.agent, tabs, store: drillStore, log: base }))
        : what === 'probe'
          ? drillDeps(drill, log).then(({ tabs }) => probeLapse({ agent: drill.agent, tabs, log: base }))
          : run(drill, base, stop.signal);
    void job.then(
      (report) => log('info', `${what} finished`, { report }),
      (e: unknown) => log('error', `${what} failed`, { error: errorCode(e) }),
    );
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      stop.abort();
      void server.close().finally(() => process.exit(0));
    });
  }
}

/** A loggable code for an error: its snake_case `code` when it has one, else its name. */
function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : e instanceof Error ? e.name : 'error';
}

try {
  await command_(command);
} catch (e) {
  log('error', 'command failed', { command, error: errorCode(e), ...(e instanceof EnvError ? { variables: e.variables } : {}) });
  process.exit(1);
}
