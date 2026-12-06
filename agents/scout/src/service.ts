/**
 * Scout's HTTP service: the agent-kit app (card, A2A JSON-RPC at /a2a/v1, /healthz) with the
 * `readiness-report` skill, plus the published reports: the latest at `GET /v1/report` (JSON) and
 * `GET /v1/report.md`, and each one by run id at `GET /v1/reports/<runId>.json|.md` (the latest,
 * and every earlier report whose hash was anchored, so an anchor always points at bytes anyone can
 * fetch). Serving a report costs nothing: no model call, no payment. Private per-owner files are
 * never served. With `LIVE_RUN=on`, visitors may start live runs (src/liveRun.ts): a few paid calls on
 * a held tab, streamed as server-sent events, never while a scheduled report run holds the run lock.
 *
 * The HTTP server starts first; the paid side (keyd, the wallet signer, the saved tabs) is built
 * after it, in the background, and tried again while it fails, so a slow seller or a key problem
 * never takes the free report and card down. `/healthz` reports the paid side and every held tab's
 * next settlement deadline, and says `degraded` (with `alarms`) when settlement needs attention.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { agentCards, createAgentApp, createLogger, type AgentApp, type Logger, startServer } from '@opentab/agent-kit';
import { READINESS_SKILL_ID, scoutCard } from './card.js';
import { DEFAULT_SETTLE_DEADLINE_MS, loadRunEnv, loadServiceEnv, type RunEnv, type ServiceEnv } from './config.js';
import { type LiveRunConfig, type LiveRunPaidSide, type LiveRunRoutesOptions, LiveRuns, mountLiveRun, RunLock } from './liveRun.js';
import type { SettlementGate } from './money/settlement.js';
import { FileReportStore } from './report/store.js';
import { retryAnchor, runReport, settleTabs } from './run.js';
import { buildLiveScout, type LiveScout, ScoutConfigError, type TabsStatus } from './wiring.js';

export interface ScoutAppOptions {
  readonly card: Uint8Array;
  /** Earlier cards, still served at their own hash paths. */
  readonly previousCards?: readonly Uint8Array[];
  readonly store: Pick<FileReportStore, 'latest' | 'published' | 'publishedRuns'>;
  readonly publicBaseUrl: string;
  readonly log: Logger;
  /** The live-run routes (`/v1/live-run…`); absent: not mounted. */
  readonly liveRun?: LiveRunRoutesOptions;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });
/** `<runId>`, `<runId>.json` or `<runId>.md`. */
const REPORT_NAME_RE = /^([0-9]{8}T[0-9]{6}Z-[0-9a-f]{6})(\.json|\.md)?$/;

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
  app.get('/v1/reports', async (c) => {
    const runs = await opts.store.publishedRuns();
    return c.json({ reports: runs.map((r) => ({ runId: r.runId, hash: r.hash, anchorTx: r.anchorTx, json: `/v1/reports/${r.runId}.json`, markdown: `/v1/reports/${r.runId}.md` })) }, 200, { 'cache-control': 'no-cache' });
  });
  app.get('/v1/reports/:name', async (c) => {
    const m = REPORT_NAME_RE.exec(c.req.param('name'));
    const report = m === null ? null : await opts.store.published(m[1] as string);
    if (m === null || report === null) {
      return c.json({ error: 'no_report', message: 'no published report has this run id (the latest report and anchored ones are served)' }, 404);
    }
    const headers = { 'x-report-hash': report.hash, 'cache-control': 'no-cache', ...(report.anchor === null ? {} : { 'x-report-anchor-tx': report.anchor.txHash }) };
    if (m[2] === '.md') return c.body(report.markdown, 200, { ...headers, 'content-type': 'text/markdown; charset=utf-8' });
    return c.body(UTF8.decode(report.json), 200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
  });
  if (opts.liveRun !== undefined) mountLiveRun(app, opts.liveRun);
  return app;
}

/** The live-run limits the service variables describe. */
export function liveRunConfig(env: Pick<ServiceEnv, 'LIVE_RUN_CALLS' | 'LIVE_RUN_MIN_INTERVAL_MS' | 'LIVE_RUN_DAILY_CAP' | 'LIVE_RUN_RESERVE_MICROCCD' | 'LIVE_RUN_SELLER'>): LiveRunConfig {
  return {
    calls: env.LIVE_RUN_CALLS,
    minIntervalMs: env.LIVE_RUN_MIN_INTERVAL_MS,
    dailyCap: env.LIVE_RUN_DAILY_CAP,
    reserve: env.LIVE_RUN_RESERVE_MICROCCD ?? null,
    sellerId: env.LIVE_RUN_SELLER,
  };
}

/**
 * What a live run uses of the built runner. The wallet counts as busy while a settlement check runs,
 * a settlement is in flight or a held tab has a finished cycle to settle: a settleTab may then be
 * sent during the run, and the run would no longer show the wallet's nonce unchanged.
 */
export function livePaidSide(live: LiveScout, subject: bigint, now: () => number): LiveRunPaidSide {
  return {
    sellers: live.deps.config.sellers,
    payments: live.deps.payments,
    reportMaxCalls: live.deps.config.policy.maxCalls,
    subject,
    walletBusy: () => {
      const gate = live.deps.settlement;
      if (gate?.settling === true) return 'a settlement check is running';
      if ((gate?.inFlight ?? 0) > 0) return 'a settlement is in flight';
      if (live.tabs?.deadlines(now()).some((d) => d.due === true) === true) return 'a tab has a finished cycle to settle';
      return null;
    },
  };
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
  /** Run one settlement check right away too (it shares the no-overlap guard with the scheduled ones). */
  readonly settleOnStart?: boolean;
  readonly run: () => Promise<unknown>;
  readonly settle: () => Promise<unknown>;
  readonly log: Logger;
  readonly setInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}

/**
 * Periodic report runs and settlement checks. A job never overlaps itself; failures are logged and
 * the next tick tries again. The settlement checks run whether or not runs are scheduled.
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
  const settle = guarded('settlement check', o.settle);
  const handles = [every(settle, o.settleEveryMs)];
  const run = guarded('report run', o.run);
  if (o.runEveryMs !== null) handles.push(every(run, o.runEveryMs));
  if (o.settleOnStart === true) settle();
  if (o.runOnStart === true) run();
  return { stop: () => handles.forEach(clear) };
}

/** The file on the volume that records which deployment ran its `RUN_ON_START` run. */
export const START_RUN_MARKER = 'run-on-start.json';

/**
 * Whether this start may run the `RUN_ON_START` report: once per deployment. Railway restarts a
 * crashed or restarted deployment with the variables it was deployed with, so a restart must not
 * start a paid run again. The deployment id is recorded on the volume before the run starts (at
 * most once, even if the run then crashes). Without a deployment id, every start may run.
 */
export async function claimStartRun(dir: string, deploymentId: string | undefined, nowMs: number): Promise<boolean> {
  if (deploymentId === undefined) return true;
  const file = path.join(dir, START_RUN_MARKER);
  try {
    const prior = JSON.parse(await readFile(file, 'utf8')) as { deploymentId?: unknown } | null;
    if (prior?.deploymentId === deploymentId) return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ deploymentId, at: new Date(nowMs).toISOString() })}\n`, { mode: 0o600 });
  await rename(tmp, file);
  return true;
}

/** The paid side of the service: off (no `LINE_ID` and no runs), being built, ready, or failing to build. */
export interface RunnerState {
  readonly state: 'off' | 'starting' | 'ready' | 'failed';
  /** Why the last build failed (an error name or code). */
  readonly error: string | null;
  /** When it entered this state (ms). */
  readonly since: number;
}

export interface HealthInput {
  readonly runner: RunnerState;
  readonly settleEveryMs: number;
  /** The per-seller settlement deadline the checks run with (`SETTLE_DEADLINE_MS`); default {@link DEFAULT_SETTLE_DEADLINE_MS}. */
  readonly settleDeadlineMs?: number;
  readonly gate: SettlementGate | null;
  readonly tabs: TabsStatus | null;
}

/** The fields Scout adds to `/healthz`. */
export interface ScoutHealth {
  readonly status: 'ok' | 'degraded';
  /** Why it is degraded (empty when ok). */
  readonly alarms: readonly string[];
  readonly runner: { readonly state: RunnerState['state']; readonly error: string | null; readonly since: string | null };
  readonly settlement: Readonly<Record<string, unknown>> | null;
}

function iso(ms: number | null): string | null {
  return ms !== null && Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

/**
 * What `/healthz` says about the paid side. Alarms: the runner cannot be built (`runner_failed`), a
 * saved tab is not attached (`tab_not_attached`), a saved tab's seller is no longer configured the
 * same way, so nothing settles it (`tab_unmatched`), a tab is Defaulted (`tab_defaulted`), a
 * finished cycle holding unsettled receipts is past its grace period (`settlement_late`) or
 * reportable as unpaid (`settlement_overdue`), the last check had a failure or a timeout
 * (`settlement_failed`), or no check finished for a while (`settlement_stalled`). Receipts of the
 * current cycle raise nothing; a tab whose outstanding receipts Scout cannot date (after a
 * restart) shows `due: null` and raises nothing either.
 */
export function scoutHealth(i: HealthInput, nowMs: number): ScoutHealth {
  const alarms: string[] = [];
  const runner = { state: i.runner.state, error: i.runner.error, since: iso(i.runner.since) };
  if (i.runner.state === 'failed') alarms.push('runner_failed');
  if (i.runner.state !== 'ready' || i.gate === null) return { status: alarms.length === 0 ? 'ok' : 'degraded', alarms, runner, settlement: null };

  const deadlines = i.tabs?.deadlines(nowMs) ?? [];
  const pending = i.tabs?.pending() ?? [];
  const unmatched = i.tabs?.unmatched() ?? [];
  const last = i.gate.lastCheck;
  if (pending.length > 0) alarms.push('tab_not_attached');
  if (unmatched.length > 0) alarms.push('tab_unmatched');
  if (deadlines.some((d) => d.status === 'Defaulted')) alarms.push('tab_defaulted');
  if (deadlines.some((d) => d.due === true && nowMs > d.onTimeUntil && nowMs < d.reportableFrom)) alarms.push('settlement_late');
  if (deadlines.some((d) => d.due === true && nowMs >= d.reportableFrom)) alarms.push('settlement_overdue');
  if (last !== null && (last.failed > 0 || last.timedOut > 0)) alarms.push('settlement_failed');
  const lastAt = last === null ? i.runner.since : Date.parse(last.at);
  if (nowMs - lastAt > 3 * i.settleEveryMs + (i.settleDeadlineMs ?? DEFAULT_SETTLE_DEADLINE_MS)) alarms.push('settlement_stalled');
  return {
    status: alarms.length === 0 ? 'ok' : 'degraded',
    alarms,
    runner,
    settlement: {
      everyMs: i.settleEveryMs,
      lastCheck: last,
      inFlight: i.gate.inFlight,
      tabs: deadlines.map((d) => ({
        seller: d.sellerId,
        tabId: d.tabId.toString(),
        status: d.status,
        cycle: d.cycle,
        settledThrough: d.settledThrough,
        due: d.due,
        dueCycle: d.dueCycle,
        onTimeUntil: iso(d.onTimeUntil),
        reportableFrom: iso(d.reportableFrom),
      })),
      pending: pending.map((p) => ({ seller: p.sellerId, tabId: p.tabId.toString(), failures: p.failures, error: p.error })),
      unmatched: unmatched.map((u) => ({ seller: u.sellerId, tabId: u.tabId.toString() })),
    },
  };
}

/**
 * The app's fetch with Scout's fields added to agent-kit's `GET /healthz` answer (its status, name
 * and card hash stay; `status` becomes `degraded` when Scout raises an alarm). It still answers 200:
 * the platform's health check keeps the service up, and the uptime check reads `status`. Every
 * argument the server passes reaches the app (the Node server's `incoming` request, from which the
 * A2A endpoint keys its per-client limit when no `X-Real-IP` is set).
 */
export function withScoutHealth(app: Pick<AgentApp, 'fetch'>, health: () => ScoutHealth): (...args: Parameters<AgentApp['fetch']>) => Promise<Response> {
  return async (...args) => {
    const [req] = args;
    const res = await app.fetch(...args);
    if (req.method !== 'GET' || res.status !== 200 || new URL(req.url).pathname !== '/healthz') return res;
    let base: Record<string, unknown>;
    try {
      base = (await res.json()) as Record<string, unknown>;
    } catch {
      base = {};
    }
    let extra: ScoutHealth | { readonly status: 'degraded'; readonly alarms: readonly string[] };
    try {
      extra = health();
    } catch {
      extra = { status: 'degraded', alarms: ['health_unavailable'] };
    }
    const headers = new Headers(res.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify({ ...base, ...extra }), { status: 200, headers });
  };
}

/** Hooks for tests; production uses the defaults. */
export interface ServiceHooks {
  /** Builds the paid runner. Default {@link buildLiveScout}. */
  readonly build?: (env: RunEnv, opts: { readonly dryRun: false; readonly log: Logger }) => Promise<LiveScout>;
  /** Waits between failed builds: 30 s, doubling to 10 min. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly setInterval?: ScheduleOptions['setInterval'];
  readonly clearInterval?: ScheduleOptions['clearInterval'];
}

export interface RunningService {
  readonly port: number;
  /** Resolves once the paid side is built and its schedules run (at once when it is off, or after `close`). */
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 600_000;

function errorName(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : e instanceof Error ? e.name : 'Error';
}

/**
 * Starts the service from the environment. The card, A2A and report routes come up first. When
 * `LINE_ID` is set, or runs are configured (`RUN_EVERY_MS`, `RUN_ON_START=run`), the paid side is
 * then built in the background, and from then on held tabs are checked every `SETTLE_EVERY_MS`
 * (and once at once), whether or not report runs are scheduled; a failed report anchor is tried
 * again after the checks. `RUN_ON_START=run` runs at most once per deployment ({@link claimStartRun}).
 */
export async function startService(vars: Readonly<Record<string, string | undefined>> = process.env, hooks: ServiceHooks = {}): Promise<RunningService> {
  const env = loadServiceEnv(vars);
  const log = createLogger({ name: 'scout', level: env.LOG_LEVEL });
  const now = hooks.now ?? Date.now;
  const cards = await agentCards({ cardsDir: env.CARDS_DIR, cardSha256: env.CARD_SHA256 }, () =>
    scoutCard({ publicBaseUrl: env.PUBLIC_BASE_URL, token: env.SCOUT_TOKEN, owner: env.SCOUT_OWNER, wallet: env.SCOUT_WALLET, bureau: env.BUREAU }),
  );
  const paid = env.LINE_ID !== undefined || env.RUN_EVERY_MS !== undefined || env.RUN_ON_START === 'run';
  let runner: RunnerState = { state: paid ? 'starting' : 'off', error: null, since: now() };
  let live: LiveScout | null = null;
  // One holder at a time: a scheduled report run, the report anchor's later attempt or a live run.
  const lock = new RunLock();
  const liveRuns =
    env.LIVE_RUN === 'on'
      ? new LiveRuns({
          config: liveRunConfig(env),
          lock,
          paid: () => (live !== null && runner.state === 'ready' ? livePaidSide(live, env.SCOUT_TOKEN, now) : null),
          log,
          now,
        })
      : null;
  const app = createScoutApp({
    card: cards.current,
    previousCards: cards.previous,
    store: new FileReportStore(env.OUTPUT_DIR),
    publicBaseUrl: env.PUBLIC_BASE_URL,
    log,
    liveRun: { runs: liveRuns, corsOrigins: env.LIVE_RUN_CORS_ORIGINS },
  });
  let schedules: Schedules | null = null;
  let stopped = false;
  const health = (): ScoutHealth => {
    const settleDeadlineMs = live?.deps.config.settleDeadlineMs;
    return scoutHealth(
      { runner, settleEveryMs: env.SETTLE_EVERY_MS, ...(settleDeadlineMs === undefined ? {} : { settleDeadlineMs }), gate: live?.deps.settlement ?? null, tabs: live?.tabs ?? null },
      now(),
    );
  };

  const server = await startServer({ fetch: withScoutHealth(app, health) }, env.PORT, { log });
  log('info', 'scout listening', { port: server.port, paid, scheduledRuns: env.RUN_EVERY_MS ?? null, runOnStart: env.RUN_ON_START === 'run', settleEveryMs: paid ? env.SETTLE_EVERY_MS : null, liveRuns: liveRuns !== null });

  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref()));
  const build = hooks.build ?? buildLiveScout;

  async function startPaid(): Promise<void> {
    let runEnv: RunEnv;
    try {
      runEnv = loadRunEnv(vars);
    } catch (e) {
      // A configuration error does not fix itself: report it and keep serving.
      runner = { state: 'failed', error: errorName(e), since: now() };
      log('error', 'paid runner not started: configuration error', { error: e instanceof Error ? e.message : 'Error' });
      return;
    }
    let delay = FIRST_RETRY_MS;
    let built: LiveScout | null = null;
    while (built === null) {
      if (stopped) return;
      try {
        built = await build(runEnv, { dryRun: false, log });
      } catch (e) {
        runner = { state: 'failed', error: errorName(e), since: now() };
        if (e instanceof ScoutConfigError) {
          // Missing variables do not appear by themselves: report it and keep serving.
          log('error', 'paid runner not started: configuration error', { error: e.message });
          return;
        }
        log('error', 'paid runner failed to start; trying again', { error: errorName(e), retryInMs: delay });
        await sleep(delay);
        delay = Math.min(delay * 2, MAX_RETRY_MS);
      }
    }
    if (stopped) {
      await built.close();
      return;
    }
    const ready = built;
    live = ready;
    runner = { state: 'ready', error: null, since: now() };
    let runOnStart = false;
    if (env.RUN_ON_START === 'run') {
      try {
        runOnStart = await claimStartRun(env.OUTPUT_DIR, env.RAILWAY_DEPLOYMENT_ID, now());
        if (!runOnStart) log('info', 'start run skipped: this deployment already ran it', { deployment: env.RAILWAY_DEPLOYMENT_ID ?? null });
      } catch (e) {
        log('error', 'start run skipped: its marker could not be written', { error: errorName(e) });
      }
    }
    const anchorAttempts = new Map<string, number>();
    schedules = startSchedules({
      runEveryMs: env.RUN_EVERY_MS ?? null,
      runOnStart,
      settleEveryMs: env.SETTLE_EVERY_MS,
      settleOnStart: true,
      run: async () => {
        // A live run in progress ends within a minute; the report waits for it.
        const release = await lock.acquire('report');
        try {
          return await runReport(ready.deps, { dryRun: false });
        } finally {
          release();
        }
      },
      settle: async () => {
        await settleTabs(ready.deps, 'previous');
        // Only between runs (a run anchors its own report) and live runs, and only when no
        // settlement is still in flight, so the anchor never keeps this job busy while it waits for
        // the wallet.
        if ((ready.deps.settlement?.inFlight ?? 0) !== 0) return;
        const release = lock.tryAcquire('anchor');
        if (release === null) return;
        try {
          await retryAnchor(ready.deps, anchorAttempts);
        } finally {
          release();
        }
      },
      log,
      ...(hooks.setInterval === undefined ? {} : { setInterval: hooks.setInterval }),
      ...(hooks.clearInterval === undefined ? {} : { clearInterval: hooks.clearInterval }),
    });
  }

  const ready = paid
    ? startPaid().catch((e: unknown) => {
        runner = { state: 'failed', error: errorName(e), since: now() };
        log('error', 'paid runner stopped', { error: errorName(e) });
      })
    : Promise.resolve();
  return {
    port: server.port,
    ready,
    async close() {
      stopped = true;
      schedules?.stop();
      await server.close();
      await live?.close();
    },
  };
}
