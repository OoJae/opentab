/**
 * Live runs: a visitor presses a button and watches Scout pay a seller call by call. A live run
 * makes `LIVE_RUN_CALLS` paid calls (each Scout's own decoded agent record, the seller's cheapest
 * data call) on the tab Scout already holds with `LIVE_RUN_SELLER`, through the same payments port
 * the report runs use: the same buyer client, keyd (which signs every voucher under its own policy,
 * the tab's limit and the cycle budget) and lanes. It never opens, reprices or settles a tab, so it
 * sends no chain transaction; the settlement checks settle its calls with the rest of the cycle.
 *
 * Each call is published as a server-sent event with the seller's receipt (its bytes, hash and
 * signature), so a browser can check the seller's signature itself; a final event sums the run up.
 *
 * Safety, all in code:
 * - at most one run at a time, never while a scheduled report run (or the report anchor) holds the
 *   {@link RunLock}, and never while a settlement check runs, a settlement is in flight or a held tab
 *   is due (the wallet may send then): 409 with Retry-After;
 * - a least interval between run starts and a cap per UTC day: 429 with Retry-After;
 * - the tab must be held, Active, and keep `reserve` of credit (its limit less what is outstanding
 *   on it) after the run's worst case (every call at the tab's per-call maximum), so the scheduled
 *   report keeps its room ({@link defaultReserve}): 409 otherwise;
 * - answers carry no secret and no internal URL: run ids, the seller's id and token, the tab id,
 *   the paid path, receipts and error codes.
 */
import { randomBytes } from 'node:crypto';
import type { AgentApp, Logger } from '@opentab/agent-kit';
import { decodeReceiptV1, sha256, toHex } from '@opentab/codec';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { type SellerConfig, sellerApi } from './config.js';
import type { PaidResult, PaymentsPort } from './money/payments.js';
import { type HeldTab, tabCredit } from './money/policy.js';
import { makeRunId } from './run.js';
import { meterPath } from './sellers/meter.js';

/** Who holds the {@link RunLock}. */
export type LockHolder = 'report' | 'live' | 'anchor';

/**
 * One holder at a time, shared by the scheduled report runs, the report anchor's later attempts and
 * the live runs. A report run waits its turn ({@link acquire}); a live run or an anchor attempt
 * takes the lock only when it is free ({@link tryAcquire}). Waiters get it in turn, handed over
 * as the holder releases, so a free moment is never claimed ahead of them.
 */
export class RunLock {
  #holder: LockHolder | null = null;
  readonly #waiters: { readonly holder: LockHolder; readonly grant: () => void }[] = [];

  get holder(): LockHolder | null {
    return this.#holder;
  }

  /** The lock for `holder`, or null when it is held or someone waits for it. Release it exactly once. */
  tryAcquire(holder: LockHolder): (() => void) | null {
    if (this.#holder !== null || this.#waiters.length > 0) return null;
    this.#holder = holder;
    return this.#releaser();
  }

  /** Waits for the lock. */
  acquire(holder: LockHolder): Promise<() => void> {
    const now = this.tryAcquire(holder);
    if (now !== null) return Promise.resolve(now);
    return new Promise((resolve) => {
      this.#waiters.push({ holder, grant: () => resolve(this.#releaser()) });
    });
  }

  #releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiters.shift();
      this.#holder = next?.holder ?? null;
      next?.grant();
    };
  }
}

/**
 * The credit a live run leaves on the tab for Scout's scheduled report unless
 * `LIVE_RUN_RESERVE_MICROCCD` sets it: the report's worst case on the tab (`MAX_PAID_CALLS` calls at
 * the tab's per-call maximum), but at most three quarters of the tab's limit. A report sized to
 * fill the whole tab (Scout's deployment: 4000 calls at 0.005 CCD on a 20 CCD tab) would otherwise
 * leave live runs nothing; with the cap they may use the first quarter of a cycle's credit, and a
 * report then still has the other three quarters (a full report is about 2,650 calls, 13.25 CCD).
 */
export function defaultReserve(held: Pick<HeldTab, 'limit' | 'maxPricePerCall'>, reportMaxCalls: number): bigint {
  const worst = BigInt(reportMaxCalls) * held.maxPricePerCall;
  const cap = held.limit - held.limit / 4n;
  return worst < cap ? worst : cap;
}

/** The live-run limits (`LIVE_RUN_*`). */
export interface LiveRunConfig {
  /** Paid calls per run. */
  readonly calls: number;
  /** Least time from one run's start to the next, ms. */
  readonly minIntervalMs: number;
  /** Most runs per UTC day. */
  readonly dailyCap: number;
  /**
   * Credit to leave on the tab after the run's worst case (microCCD); null: {@link defaultReserve}.
   */
  readonly reserve: bigint | null;
  /** The `SELLERS` id of the seller the runs pay. */
  readonly sellerId: string;
  /** Calls in flight at once, each on a free lane of the tab. Default 2. */
  readonly concurrency?: number;
}

/** What a live run uses of the paid side (the service passes the built runner's). */
export interface LiveRunPaidSide {
  readonly sellers: readonly SellerConfig[];
  readonly payments: Pick<PaymentsPort, 'held' | 'pay'>;
  /** Most paid calls one report run makes (`MAX_PAID_CALLS`): the default reserve is that many calls (see {@link defaultReserve}). */
  readonly reportMaxCalls: number;
  /** The agent whose decoded record each call buys (Scout's own token). */
  readonly subject: bigint;
  /** Why Scout's wallet may send a transaction soon (a settlement check runs, one is in flight, a tab is due), or null. */
  walletBusy(): string | null;
}

/** What {@link LiveRunPaidSide.walletBusy} answers while only a settlement check runs. */
export const CHECK_RUNNING = 'a settlement check is running';
/** How long `POST /v1/live-run` waits for a settlement or anchor check before it refuses, and how often it looks. */
export const CHECK_WAIT_MS = 8_000;
const CHECK_POLL_MS = 250;

/** The first event of a run. */
export interface LiveStart {
  readonly runId: string;
  readonly seller: string;
  readonly sellerToken: string;
  readonly tabId: string;
  readonly calls: number;
  /** Each voucher's `max_price`: the tab's per-call maximum. */
  readonly maxPricePerCallMicroCcd: string;
  /** The paid request, e.g. `GET /v1/agents/1492`. */
  readonly request: string;
  readonly startedAt: string;
}

/** One paid call: its receipt, or why there is none. */
export type LiveCall =
  | {
      readonly n: number;
      readonly ok: true;
      readonly status: number;
      readonly tabId: string;
      readonly lane: number;
      readonly seq: string;
      readonly maxPriceMicroCcd: string;
      readonly chargedMicroCcd: string;
      /** The lane's total after this call, as the receipt states it. */
      readonly chargedCumulativeMicroCcd: string;
      /** H(VoucherV1) of the voucher the receipt answers. */
      readonly voucherHash: string;
      /** The ReceiptV1 bytes (domain tag ‖ body), hex: what the seller signed. */
      readonly receipt: string;
      /** H(ReceiptV1): sha256 of {@link receipt}, the next voucher's `prev_receipt_hash` on the lane. */
      readonly receiptHash: string;
      /** The seller's ed25519 signature over {@link receipt}, hex. */
      readonly sellerSig: string;
      readonly ms: number;
    }
  | { readonly n: number; readonly ok: false; readonly status: number | null; readonly error: string; readonly chargedMicroCcd: '0'; readonly ms: number };

/** The last event of a run. */
export interface LiveSummary {
  readonly runId: string;
  /** `done`: every call was made; `stopped`: calls kept failing and the rest were not made. */
  readonly outcome: 'done' | 'stopped';
  readonly tabId: string;
  readonly calls: number;
  readonly receipted: number;
  readonly failed: number;
  readonly chargedMicroCcd: string;
  readonly durationMs: number;
  readonly finishedAt: string;
}

export type LiveEvent = { readonly type: 'start'; readonly data: LiveStart } | { readonly type: 'call'; readonly data: LiveCall } | { readonly type: 'summary'; readonly data: LiveSummary };

/** A run's events, kept for replay, and whoever waits for the next one. */
export class LiveRun {
  readonly id: string;
  readonly events: LiveEvent[] = [];
  readonly #listeners = new Set<() => void>();

  constructor(id: string) {
    this.id = id;
  }

  get done(): boolean {
    return this.events.at(-1)?.type === 'summary';
  }

  push(event: LiveEvent): void {
    this.events.push(event);
    for (const wake of [...this.#listeners]) wake();
  }

  /** Calls `wake` after each new event; returns the unsubscribe. */
  listen(wake: () => void): () => void {
    this.#listeners.add(wake);
    return () => this.#listeners.delete(wake);
  }
}

/** Why a run was not started. */
export interface LiveRefusal {
  readonly status: 409 | 429 | 503;
  readonly error: string;
  readonly message: string;
  /** Seconds until asking again may succeed; null when waiting does not help by itself. */
  readonly retryAfterSeconds: number | null;
  /** Only Scout's routine 15 s tick (a settlement check, then an anchor check) stood in the way:
   * `POST /v1/live-run` waits for it. Not sent. */
  readonly routine?: true;
}

export type LiveStartResult = { readonly ok: true; readonly run: LiveRun; readonly start: LiveStart } | { readonly ok: false; readonly refusal: LiveRefusal };

/** Runs kept for replay. */
const KEPT_RUNS = 20;
/** A run stops making calls after this many failed ones. */
const MAX_FAILED_CALLS = 3;
const DAY_MS = 86_400_000;

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'call_failed';
}

const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

export interface LiveRunsOptions {
  readonly config: LiveRunConfig;
  readonly lock: RunLock;
  /** The paid side, or null while it is not ready. */
  readonly paid: () => LiveRunPaidSide | null;
  readonly log: Logger;
  readonly now?: () => number;
}

/** Starts live runs within their limits and keeps the recent ones for replay. */
export class LiveRuns {
  readonly #o: LiveRunsOptions;
  readonly #now: () => number;
  readonly #runs = new Map<string, LiveRun>();
  #lastStartAt: number | null = null;
  #day = -1;
  #today = 0;

  constructor(opts: LiveRunsOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
  }

  get config(): LiveRunConfig {
    return this.#o.config;
  }

  get(id: string): LiveRun | undefined {
    return this.#runs.get(id);
  }

  latest(): LiveRun | null {
    return [...this.#runs.values()].at(-1) ?? null;
  }

  /** Runs started today (UTC). */
  startedToday(): number {
    return Math.floor(this.#now() / DAY_MS) === this.#day ? this.#today : 0;
  }

  /** The seller the runs pay and the tab Scout holds with it, or null. */
  tab(): { readonly seller: SellerConfig; readonly tabId: bigint } | null {
    const paid = this.#o.paid();
    const seller = paid?.sellers.find((s) => s.id === this.#o.config.sellerId && sellerApi(s) === 'meter');
    const held = paid === null || seller === undefined ? null : paid.payments.held(seller);
    return seller === undefined || held === null ? null : { seller, tabId: held.tabId };
  }

  /**
   * Starts a run when every limit allows it: the run then holds the lock until its last call ends.
   * Synchronous up to the start, so two requests can never both pass the checks.
   */
  start(): LiveStartResult {
    const c = this.#o.config;
    const refuse = (status: LiveRefusal['status'], error: string, message: string, retryAfterSeconds: number | null): LiveStartResult => ({
      ok: false,
      refusal: { status, error, message, retryAfterSeconds },
    });
    const paid = this.#o.paid();
    if (paid === null) return refuse(503, 'not_ready', 'Scout’s paid side is not ready yet', 60);
    const holder = this.#o.lock.holder;
    if (holder === 'live') return refuse(409, 'busy', 'a live run is in progress', 30);
    if (holder === 'report') return refuse(409, 'busy', 'Scout is running its scheduled report', 300);
    if (holder === 'anchor') return { ok: false, refusal: { status: 409, error: 'busy', message: 'Scout is anchoring its report', retryAfterSeconds: 10, routine: true } };
    const walletBusy = paid.walletBusy();
    if (walletBusy !== null) {
      // A settlement check alone takes seconds (the route waits for it); a settlement or a due tab
      // can take a minute.
      if (walletBusy === CHECK_RUNNING) return { ok: false, refusal: { status: 409, error: 'settling', message: `Scout is settling a tab (${walletBusy})`, retryAfterSeconds: 5, routine: true } };
      return refuse(409, 'settling', `Scout is settling a tab (${walletBusy})`, 60);
    }

    const now = this.#now();
    const day = Math.floor(now / DAY_MS);
    if (day === this.#day && this.#today >= c.dailyCap) return refuse(429, 'daily_cap', `at most ${c.dailyCap} live runs a day (UTC)`, seconds((day + 1) * DAY_MS - now));
    if (this.#lastStartAt !== null && now - this.#lastStartAt < c.minIntervalMs) {
      return refuse(429, 'too_soon', `at most one live run every ${seconds(c.minIntervalMs)} s`, seconds(this.#lastStartAt + c.minIntervalMs - now));
    }

    const seller = paid.sellers.find((s) => s.id === c.sellerId);
    if (seller === undefined || sellerApi(seller) !== 'meter') return refuse(503, 'no_seller', 'the live run’s seller is not configured', null);
    const held = paid.payments.held(seller);
    if (held === null) return refuse(409, 'no_tab', `Scout holds no tab with ${seller.id} right now`, null);
    if (held.defaulted === true) return refuse(409, 'tab_defaulted', `tab ${held.tabId} is Defaulted; it takes no calls until it is settled`, null);
    const cost = BigInt(c.calls) * held.maxPricePerCall;
    const reserve = c.reserve ?? defaultReserve(held, paid.reportMaxCalls);
    const credit = tabCredit(held);
    if (credit < cost + reserve) {
      return refuse(
        409,
        'low_headroom',
        `tab ${held.tabId} has ${credit} microCCD of credit left this cycle; a live run needs ${cost} and leaves ${reserve} for Scout’s scheduled report`,
        null,
      );
    }

    const release = this.#o.lock.tryAcquire('live');
    if (release === null) return refuse(409, 'busy', 'Scout is busy', 30);
    if (day !== this.#day) {
      this.#day = day;
      this.#today = 0;
    }
    this.#today += 1;
    this.#lastStartAt = now;

    const run = new LiveRun(makeRunId(now, randomBytes(3)));
    this.#runs.set(run.id, run);
    for (const old of [...this.#runs.keys()].slice(0, Math.max(0, this.#runs.size - KEPT_RUNS))) this.#runs.delete(old);
    const path = meterPath('agent_detail', paid.subject, '');
    const start: LiveStart = {
      runId: run.id,
      seller: seller.id,
      sellerToken: seller.token.toString(),
      tabId: held.tabId.toString(),
      calls: c.calls,
      maxPricePerCallMicroCcd: held.maxPricePerCall.toString(),
      request: `GET ${path}`,
      startedAt: new Date(now).toISOString(),
    };
    run.push({ type: 'start', data: start });
    this.#o.log('info', 'live run started', { runId: run.id, seller: seller.id, tabId: held.tabId, calls: c.calls, creditMicroCcd: credit, reserveMicroCcd: reserve });
    void this.#execute(run, paid, seller, held.tabId, held.maxPricePerCall, path, now).finally(release);
    return { ok: true, run, start };
  }

  async #execute(run: LiveRun, paid: LiveRunPaidSide, seller: SellerConfig, tabId: bigint, maxPrice: bigint, path: string, startedAt: number): Promise<void> {
    const c = this.#o.config;
    let next = 0;
    let failed = 0;
    let receipted = 0;
    let charged = 0n;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (failed >= MAX_FAILED_CALLS) return;
        const n = ++next;
        if (n > c.calls) return;
        const call = await this.#call(paid, seller, path, n, maxPrice);
        if (call.ok) {
          receipted += 1;
          charged += BigInt(call.chargedMicroCcd);
        } else failed += 1;
        run.push({ type: 'call', data: call });
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.max(1, Math.min(c.concurrency ?? 2, c.calls)) }, worker));
    } catch (e) {
      // #call never throws; this only guards the summary.
      this.#o.log('error', 'live run failed', { runId: run.id, error: errorCode(e) });
    }
    const finishedAt = this.#now();
    const summary: LiveSummary = {
      runId: run.id,
      outcome: receipted + failed >= c.calls ? 'done' : 'stopped',
      tabId: tabId.toString(),
      calls: receipted + failed,
      receipted,
      failed,
      chargedMicroCcd: charged.toString(),
      durationMs: Math.max(0, finishedAt - startedAt),
      finishedAt: new Date(finishedAt).toISOString(),
    };
    run.push({ type: 'summary', data: summary });
    this.#o.log('info', 'live run finished', { ...summary });
  }

  /** One paid call; never throws. */
  async #call(paid: LiveRunPaidSide, seller: SellerConfig, path: string, n: number, maxPrice: bigint): Promise<LiveCall> {
    const t0 = this.#now();
    let result: PaidResult;
    try {
      result = await paid.payments.pay(seller, 'tab', path);
    } catch (e) {
      return { n, ok: false, status: null, error: errorCode(e), chargedMicroCcd: '0', ms: this.#now() - t0 };
    }
    const ms = this.#now() - t0;
    const r = result.receipt;
    if (r === undefined) return { n, ok: false, status: result.status, error: `http_${result.status}`, chargedMicroCcd: '0', ms };
    let receipt;
    try {
      receipt = decodeReceiptV1(r.receipt);
    } catch {
      return { n, ok: false, status: result.status, error: 'bad_receipt', chargedMicroCcd: '0', ms };
    }
    return {
      n,
      ok: true,
      status: result.status,
      tabId: receipt.tabId.toString(),
      lane: receipt.lane,
      seq: receipt.seq.toString(),
      maxPriceMicroCcd: maxPrice.toString(),
      chargedMicroCcd: receipt.charged.toString(),
      chargedCumulativeMicroCcd: receipt.chargedCumulative.toString(),
      voucherHash: toHex(receipt.voucherHash),
      receipt: toHex(r.receipt),
      receiptHash: toHex(sha256(r.receipt)),
      sellerSig: toHex(r.sig),
      ms,
    };
  }
}

/** Most event streams open at once. */
const MAX_STREAMS = 64;
/** A comment line this often keeps proxies from closing a quiet stream. */
const HEARTBEAT_MS = 15_000;
const RUN_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const encoder = new TextEncoder();

function sse(event: LiveEvent, id: number): Uint8Array {
  return encoder.encode(`id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
}

/** The run's events after `afterId` (none: from the first), then each new one; the stream ends after the summary. */
function eventStream(run: LiveRun, afterId: number, onClose: () => void): Response {
  let unlisten = (): void => undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let sent = afterId + 1;
  const finish = (): void => {
    if (closed) return;
    closed = true;
    unlisten();
    clearInterval(heartbeat);
    onClose();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const flush = (): void => {
        if (closed) return;
        try {
          while (sent < run.events.length) {
            controller.enqueue(sse(run.events[sent] as LiveEvent, sent));
            sent += 1;
          }
          if (run.done) {
            finish();
            controller.close();
          }
        } catch {
          finish();
        }
      };
      unlisten = run.listen(flush);
      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(': heartbeat\n\n'));
        } catch {
          finish();
        }
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      flush();
    },
    cancel() {
      finish();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
  });
}

export interface LiveRunRoutesOptions {
  /** Null: live runs are off (`LIVE_RUN` unset); the routes answer 503 `live_run_off`. */
  readonly runs: LiveRuns | null;
  /** Web origins allowed to call the routes from a browser. */
  readonly corsOrigins: readonly string[];
  /** How long the POST waits for Scout's routine tick (default {@link CHECK_WAIT_MS}). */
  readonly checkWaitMs?: number;
}

function refusalBody(c: Context, r: LiveRefusal): Response {
  if (r.retryAfterSeconds !== null) c.header('Retry-After', String(r.retryAfterSeconds));
  return c.json({ error: r.error, message: r.message, retryAfterSeconds: r.retryAfterSeconds }, r.status);
}

/**
 * Mounts the live-run routes: `POST /v1/live-run` starts a run (202 with its id), `GET
 * /v1/live-run/:id/events` streams its events (server-sent events, replayed from the first or after
 * `Last-Event-ID`), `GET /v1/live-run/latest` says whether runs are on, the tab the next run pays on
 * and the latest run. CORS answers only `corsOrigins`.
 */
export function mountLiveRun(app: AgentApp, opts: LiveRunRoutesOptions): void {
  const allowed = new Set(opts.corsOrigins);
  const corsMw = cors({
    origin: (origin) => (allowed.has(origin) ? origin : null),
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['content-type', 'last-event-id'],
    exposeHeaders: ['Retry-After'],
    maxAge: 600,
  });
  app.use('/v1/live-run', corsMw);
  app.use('/v1/live-run/*', corsMw);
  let streams = 0;
  const off = (c: Context): Response => c.json({ error: 'live_run_off', message: 'live runs are switched off on this deployment' }, 503);

  app.post('/v1/live-run', async (c) => {
    const runs = opts.runs;
    if (runs === null) return off(c);
    // Every 15 s Scout checks its tabs for a settlement, then whether its report is anchored, each
    // for a moment: wait for that rather than refuse the visitor. Each attempt is synchronous, as
    // start() is.
    const waitUntil = Date.now() + (opts.checkWaitMs ?? CHECK_WAIT_MS);
    let r = runs.start();
    while (!r.ok && r.refusal.routine === true && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, CHECK_POLL_MS));
      r = runs.start();
    }
    if (!r.ok) return refusalBody(c, r.refusal);
    return c.json({ id: r.run.id, events: `/v1/live-run/${r.run.id}/events`, ...r.start }, 202, { 'cache-control': 'no-store' });
  });

  app.get('/v1/live-run/latest', (c) => {
    const runs = opts.runs;
    if (runs === null) return off(c);
    const latest = runs.latest();
    const tab = runs.tab();
    const start = latest?.events.find((e) => e.type === 'start')?.data as LiveStart | undefined;
    const summary = latest?.events.find((e) => e.type === 'summary')?.data as LiveSummary | undefined;
    return c.json(
      {
        enabled: true,
        tab: tab === null ? null : { seller: tab.seller.id, sellerToken: tab.seller.token.toString(), tabId: tab.tabId.toString() },
        calls: runs.config.calls,
        dailyCap: runs.config.dailyCap,
        startedToday: runs.startedToday(),
        minIntervalSeconds: seconds(runs.config.minIntervalMs),
        run:
          latest === null || start === undefined
            ? null
            : { id: latest.id, events: `/v1/live-run/${latest.id}/events`, state: latest.done ? 'done' : 'running', start, summary: summary ?? null },
      },
      200,
      { 'cache-control': 'no-store' },
    );
  });

  app.get('/v1/live-run/:id/events', (c) => {
    const runs = opts.runs;
    if (runs === null) return off(c);
    const id = c.req.param('id');
    const run = RUN_ID_RE.test(id) ? runs.get(id) : undefined;
    if (run === undefined) return c.json({ error: 'no_run', message: 'no recent live run has this id' }, 404);
    const last = c.req.header('last-event-id');
    const afterId = last !== undefined && /^[0-9]{1,4}$/.test(last.trim()) ? Number(last.trim()) : -1;
    if (streams >= MAX_STREAMS) return refusalBody(c, { status: 503, error: 'busy', message: 'too many viewers right now', retryAfterSeconds: 10 });
    streams += 1;
    return eventStream(run, afterId, () => {
      streams -= 1;
    });
  });
}
