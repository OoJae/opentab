/**
 * Lapse's entry point (bin/lapse.mjs, `pnpm start`):
 *
 * ```
 * lapse serve   card, A2A status and GET /v1/status (and, with RUN_ON_START=run|cure|probe, that
 *               command once at start: what a hosted service without a shell can run)
 * lapse run     open (or re-attach to) the drill's tab, buy until the switch trips, never settle;
 *               a new DRILL_ID retires a finished drill and opens a fresh tab
 * lapse cure    one settleTab on the Defaulted tab
 * lapse probe   try to open a tab while the owner is flagged (Lapse-3, the defaulted owner's second
 *               agent: expect 403 owner_defaulted)
 * ```
 *
 * Every report printed is labelled STAGED. Signing keys stay in keyd (`KEYD_SOCKET`); the wallet
 * key file is loaded by path at runtime (`WALLET_KEY_FILE`). The read-only drill preflight is
 * `scripts/preflight.ts`.
 */
import { agentCards, createClaude, createLogger, EnvError, type Logger, startServer } from '@opentab/agent-kit';
import { GrpcClientChain, HttpFacilitator, OpenTabClient } from '@opentab/client';
import { testnetGenesis } from '@opentab/codec';
import { fetchTransport, linkedStandingKey, registryAdapters } from '@opentab/handshake';
import { KeydClient, KeyFileAccountSigner } from '@opentab/keyd';
import { createTestnetGrpcClient } from '@opentab/registry';
import { clientTabs } from './adapters/client.js';
import { createLapseApp } from './app.js';
import { lapseCard } from './card.js';
import { type DrillCommand, type DrillConfig, drillSettingsProblems, loadDrillConfig, loadServeConfig } from './config.js';
import { cureLapse } from './cure.js';
import { type HandshakeExchange, recordingTransport } from './exchange.js';
import { runLapse } from './loop.js';
import type { LapseChain } from './ports.js';
import { probeLapse } from './probe.js';
import { queryUrl } from './queries.js';
import { stagedLogger } from './staged.js';
import { FileStateStore } from './state.js';
import { waitForOwnCard } from './ready.js';

async function drillDeps(config: DrillConfig, log: Logger) {
  const grpc = createTestnetGrpcClient({ host: config.grpc.host, port: config.grpc.port });
  // At least 60 s: keyd's worst case is about 45 s, and a request given up on early may still commit.
  const keyd = new KeydClient({ socketPath: config.keydSocket, timeoutMs: config.keydTimeoutMs });
  const handshake = registryAdapters({ client: grpc, bureau: config.bureau });
  const clientChain = new GrpcClientChain(grpc, { bureau: config.bureau });
  // Every hello over the HTTP binding and its answer, for the probe's report (exchange.ts).
  const exchanges: HandshakeExchange[] = [];
  const client = new OpenTabClient({
    genesis: testnetGenesis(),
    bureau: config.bureau,
    buyerToken: config.agentToken,
    lineId: config.lineId,
    signer: keyd.buyer(config.keydBuyerKey),
    wallet: await KeyFileAccountSigner.fromFile(config.walletKeyFile),
    chain: clientChain,
    facilitator: new HttpFacilitator({ baseUrl: config.facilitatorUrl }),
    handshakeChain: handshake.chain,
    handshakeTransport: recordingTransport(fetchTransport(), exchanges),
    // Meter's badge and card are checked before every handshake (HANDSHAKE_SELLER_CHECKS).
    ...(config.sellerChecks ? { cards: handshake.cards, badges: handshake.badges } : {}),
  });
  const first = config.meterQueries[0];
  if (first === undefined) throw new Error('METER_QUERIES is empty');
  const tabs = clientTabs({
    client,
    offerUrl: queryUrl(config.meterUrl, first, config.agentToken),
    ...(first.method === undefined ? {} : { offerMethod: first.method }),
    sellerToken: config.meterSellerToken,
    limit: config.tabLimit,
    cycleMs: config.drill.cycleMs,
    maxLanes: config.maxLanes,
  });
  // The same reads a seller's handshake makes for the line (lineSpendDecision's OwnerDefaulted).
  const chain: LapseChain = {
    tabOf: (tabId) => clientChain.tabOf(tabId),
    async lineStanding() {
      const line = await handshake.chain.lineOf(config.lineId);
      if (line === null) throw Object.assign(new Error(`line ${config.lineId} does not exist`), { code: 'line_not_found' });
      const linked = linkedStandingKey(line);
      const [own, linkedStanding] = await Promise.all([handshake.chain.standingOf(line.standingKey), linked === null ? null : handshake.chain.standingOf(linked)]);
      return { own, linked: linkedStanding };
    },
  };
  const model = config.anthropicApiKey === null ? undefined : createClaude({ apiKey: config.anthropicApiKey, onUsage: (u) => log('info', 'claude usage', { ...u }) });
  return { tabs, chain, model, exchanges, store: new FileStateStore(config.stateFile) };
}

/** Runs drill command `name` once and returns its (STAGED) report. */
async function drillCommand(name: DrillCommand, config: DrillConfig, log: Logger, signal?: AbortSignal): Promise<unknown> {
  const { tabs, chain, model, exchanges, store } = await drillDeps(config, log);
  if (name === 'cure') return cureLapse({ agent: config.agent, tabs, store, log });
  if (name === 'probe') {
    return probeLapse({
      agent: config.agent,
      tabs,
      chain,
      store,
      log,
      exchanges,
      waitMs: config.probeWaitMs,
      pollMs: config.probePollMs,
      ...(signal === undefined ? {} : { signal }),
    });
  }
  return runLapse({
    agent: config.agent,
    agentToken: config.agentToken,
    meterOrigin: config.meterUrl,
    menu: config.meterQueries,
    tabs,
    store,
    chain,
    drillId: config.drillId,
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

const isDrillCommand = (name: string): name is DrillCommand => name === 'run' || name === 'cure' || name === 'probe';

async function command_(name: string): Promise<void> {
  if (isDrillCommand(name)) return finish(await drillCommand(name, loadDrillConfig(process.env, name), base));
  if (name !== 'serve') {
    process.stderr.write('usage: lapse [serve|run|cure|probe]\n');
    process.exit(2);
  }
  const store = new FileStateStore(serve.stateFile);
  const what = serve.onStart;
  const drill = what === 'off' ? null : loadDrillConfig(process.env, what);
  if (what === 'off') {
    // Lapse-3 only probes; the others run. A missing variable shows now, not mid-drill.
    const next: DrillCommand = serve.agent === 'Lapse-3' ? 'probe' : 'run';
    const missing = drillSettingsProblems(process.env, next);
    if (missing.length === 0) log('info', `drill settings ready for ${next}`);
    else log('warn', `drill settings incomplete for ${next}`, { variables: missing });
  }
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
  if (drill !== null && what !== 'off') {
    void (async () => {
      // The handshake's badge check fetches this card from the public domain: wait until it routes here.
      if (serve.cards !== null) {
        const wait = await waitForOwnCard({ url: `${serve.publicBaseUrl}/cards/${serve.cards.sha256}.json`, signal: stop.signal });
        if (wait.ok) log('info', 'own card served at its public URL', { waitedMs: wait.waitedMs, attempts: wait.attempts });
        else log('warn', 'own card not reachable at its public URL; running anyway', { waitedMs: wait.waitedMs, last: wait.last });
      }
      return drillCommand(what, drill, base, stop.signal);
    })().then(
      (report) => log('info', `${what} finished`, { report }),
      (e: unknown) => log('error', `${what} failed`, { error: errorCode(e), ...errorMessage(e) }),
    );
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      stop.abort();
      void server.close().finally(() => process.exit(0));
    });
  }
}

/** An error's message, for the log: what a seller's refusal said (no key material is ever in one). */
function errorMessage(e: unknown): { message?: string } {
  return e instanceof Error && e.message !== '' ? { message: e.message.slice(0, 500) } : {};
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
