/**
 * Scout's HTTP service: the agent-kit app (card, A2A JSON-RPC at /a2a/v1, /healthz) with the
 * `readiness-report` skill, plus the latest public report at `GET /v1/report` (JSON) and
 * `GET /v1/report.md`. Serving a report costs nothing: no model call, no payment. Private
 * per-owner files are never served.
 */
import { agentCards, createAgentApp, createLogger, type AgentApp, type Logger, startServer } from '@opentab/agent-kit';
import { READINESS_SKILL_ID, scoutCard } from './card.js';
import { loadRunEnv, loadServiceEnv } from './config.js';
import { FileReportStore } from './report/store.js';
import { runReport, settleTabs } from './run.js';
import { buildLiveScout, type LiveScout } from './wiring.js';

export interface ScoutAppOptions {
  readonly card: Uint8Array;
  /** Earlier cards, still served at their own hash paths. */
  readonly previousCards?: readonly Uint8Array[];
  readonly store: Pick<FileReportStore, 'latest'>;
  readonly publicBaseUrl: string;
  readonly log: Logger;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

export function createScoutApp(opts: ScoutAppOptions): AgentApp {
  const app = createAgentApp({
    name: 'scout',
    card: opts.card,
    ...(opts.previousCards === undefined ? {} : { previousCards: opts.previousCards }),
    publicBaseUrl: opts.publicBaseUrl,
    log: opts.log,
    skills: [
      {
        id: READINESS_SKILL_ID,
        outputModes: ['text/markdown', 'application/json'],
        async handle() {
          const latest = await opts.store.latest();
          if (latest === null) return { parts: [{ text: 'No readiness report has been published yet.' }] };
          return {
            parts: [
              { text: latest.markdown, mediaType: 'text/markdown' },
              { data: JSON.parse(UTF8.decode(latest.json)) as object, mediaType: 'application/json' },
            ],
            metadata: { runId: latest.runId, reportHash: latest.hash },
          };
        },
      },
    ],
  });
  app.get('/v1/report', async (c) => {
    const latest = await opts.store.latest();
    if (latest === null) return c.json({ error: 'no_report', message: 'no report has been published yet' }, 404);
    return c.body(UTF8.decode(latest.json), 200, { 'content-type': 'application/json; charset=utf-8', 'x-report-hash': latest.hash, 'cache-control': 'no-cache' });
  });
  app.get('/v1/report.md', async (c) => {
    const latest = await opts.store.latest();
    if (latest === null) return c.json({ error: 'no_report', message: 'no report has been published yet' }, 404);
    return c.body(latest.markdown, 200, { 'content-type': 'text/markdown; charset=utf-8', 'x-report-hash': latest.hash, 'cache-control': 'no-cache' });
  });
  return app;
}

export interface Schedules {
  stop(): void;
}

export interface ScheduleOptions {
  /** Run a report this often (ms); null: never. */
  readonly runEveryMs: number | null;
  /** Start one report run right away (it shares the no-overlap guard with the scheduled runs). */
  readonly runOnStart?: boolean;
  readonly settleEveryMs: number;
  readonly run: () => Promise<unknown>;
  readonly settle: () => Promise<unknown>;
  readonly log: Logger;
  readonly setInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}

/**
 * Periodic report runs and settlement checks. A job never overlaps itself; failures are logged and
 * the next tick tries again.
 */
export function startSchedules(o: ScheduleOptions): Schedules {
  const every = o.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms).unref());
  const clear = o.clearInterval ?? ((h: unknown) => clearInterval(h as NodeJS.Timeout));
  const guarded = (name: string, job: () => Promise<unknown>): (() => void) => {
    let busy = false;
    return () => {
      if (busy) return;
      busy = true;
      job()
        .catch((e: unknown) => o.log('error', `${name} failed`, { error: e instanceof Error ? e.name : 'Error' }))
        .finally(() => {
          busy = false;
        });
    };
  };
  const handles = [every(guarded('settlement check', o.settle), o.settleEveryMs)];
  const run = guarded('report run', o.run);
  if (o.runEveryMs !== null) handles.push(every(run, o.runEveryMs));
  if (o.runOnStart === true) run();
  return { stop: () => handles.forEach(clear) };
}

/**
 * Starts the service from the environment: the card, A2A and report routes, and, when
 * `RUN_EVERY_MS` is set or `RUN_ON_START=run`, paid report runs (scheduled, and/or one at start)
 * plus a settlement check every `SETTLE_EVERY_MS` (finished cycles only).
 */
export async function startService(vars: Readonly<Record<string, string | undefined>> = process.env): Promise<{ readonly port: number; close(): Promise<void> }> {
  const env = loadServiceEnv(vars);
  const log = createLogger({ name: 'scout', level: env.LOG_LEVEL });
  const cards = await agentCards({ cardsDir: env.CARDS_DIR, cardSha256: env.CARD_SHA256 }, () =>
    scoutCard({ publicBaseUrl: env.PUBLIC_BASE_URL, token: env.SCOUT_TOKEN, owner: env.SCOUT_OWNER, wallet: env.SCOUT_WALLET, bureau: env.BUREAU }),
  );
  const app = createScoutApp({ card: cards.current, previousCards: cards.previous, store: new FileReportStore(env.OUTPUT_DIR), publicBaseUrl: env.PUBLIC_BASE_URL, log });
  let live: LiveScout | null = null;
  let schedules: Schedules | null = null;
  if (env.RUN_EVERY_MS !== undefined || env.RUN_ON_START === 'run') {
    const runner = await buildLiveScout(loadRunEnv(vars), { dryRun: false, log });
    live = runner;
    schedules = startSchedules({
      runEveryMs: env.RUN_EVERY_MS ?? null,
      runOnStart: env.RUN_ON_START === 'run',
      settleEveryMs: env.SETTLE_EVERY_MS,
      run: () => runReport(runner.deps, { dryRun: false }),
      settle: () => settleTabs(runner.deps, 'previous'),
      log,
    });
  }
  const server = await startServer(app, env.PORT, { log });
  log('info', 'scout listening', { port: server.port, scheduledRuns: env.RUN_EVERY_MS ?? null, runOnStart: env.RUN_ON_START === 'run' });
  return {
    port: server.port,
    async close() {
      schedules?.stop();
      await server.close();
      await live?.close();
    },
  };
}
