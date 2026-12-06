/**
 * Live runs (src/liveRun.ts) over a fake paid side whose calls answer with real ed25519-signed
 * ReceiptV1s: the event stream's shape (and that each receipt verifies under the seller's key),
 * the run lock shared with the scheduled report, the rate limits, the headroom refusal, CORS and
 * the switched-off state.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { silentLogger } from '@opentab/agent-kit';
import { contractAddress, decodeReceiptV1, ed25519PublicKey, ed25519Sign, ed25519Verify, encodeReceiptV1, fromHex, sha256, testnetGenesis, toHex } from '@opentab/codec';
import { SseParser } from '@opentab/indexer-client';
import { describe, expect, it } from 'vitest';
import { scoutCard } from '../src/card.js';
import type { SellerConfig } from '../src/config.js';
import { CHECK_RUNNING, defaultReserve, type LiveRunConfig, type LiveRunPaidSide, LiveRuns, RunLock } from '../src/liveRun.js';
import type { PaidResult } from '../src/money/payments.js';
import type { HeldTab } from '../src/money/policy.js';
import { FileReportStore } from '../src/report/store.js';
import { createScoutApp, liveRunConfig } from '../src/service.js';
import { loadServiceEnv } from '../src/config.js';
import { addr, T0 } from './support/fixtures.js';
import { METER, NOTARY } from './support/session.js';

const BASE = 'https://scout.opentab.example';
const APP_ORIGIN = 'https://app.opentab.example';
const card = scoutCard({ publicBaseUrl: BASE, token: 1492n, owner: addr('scout owner'), wallet: addr('scout wallet'), bureau: contractAddress(13064n, 0n) });
const SELLER_SEED = new Uint8Array(32).fill(9);
const SELLER_KEY = ed25519PublicKey(SELLER_SEED);
const PRICE = 5_000n;
const TAB: HeldTab = { tabId: 33n, maxPricePerCall: PRICE, limit: 20_000_000n, outstanding: 1_000_000n };

/** A deferred promise. */
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * The paid side of a live run over fakes: Meter's tab is held, each tab call answers 200 with a
 * ReceiptV1 signed by the seller's key on the lane the call took (lanes 0..3, seq counting up).
 */
class FakePaidSide implements LiveRunPaidSide {
  readonly sellers: readonly SellerConfig[] = [METER, NOTARY];
  reportMaxCalls = 600;
  readonly subject = 1492n;
  readonly paths: string[] = [];
  held: HeldTab | null = TAB;
  busy: string | null = null;
  /** When set, every call waits for it. */
  gate: Promise<void> | null = null;
  /** Calls that throw this error code instead of answering. */
  failWith: string | null = null;
  #seq = new Map<number, bigint>();
  #cumulative = new Map<number, bigint>();
  #calls = 0;

  readonly payments: LiveRunPaidSide['payments'] = {
    held: (seller) => (seller.id === 'meter' ? this.held : null),
    pay: async (seller, method, pathAndQuery): Promise<PaidResult> => {
      this.paths.push(`${seller.id} ${method} ${pathAndQuery}`);
      if (this.gate !== null) await this.gate;
      if (this.failWith !== null) throw Object.assign(new Error('refused'), { code: this.failWith });
      const lane = this.#calls++ % 4;
      const seq = (this.#seq.get(lane) ?? 0n) + 1n;
      const cumulative = (this.#cumulative.get(lane) ?? 0n) + PRICE;
      this.#seq.set(lane, seq);
      this.#cumulative.set(lane, cumulative);
      const body = new TextEncoder().encode('{"source":"indexer"}');
      const receipt = encodeReceiptV1({
        genesis: testnetGenesis(),
        bureau: contractAddress(13064n, 0n),
        tabId: TAB.tabId,
        lane,
        seq,
        voucherHash: sha256(new TextEncoder().encode(`voucher ${lane} ${seq}`)),
        responseHash: sha256(body),
        charged: PRICE,
        chargedCumulative: cumulative,
        issuedAt: BigInt(T0),
      });
      const sig = ed25519Sign(receipt, SELLER_SEED);
      return { method, status: 200, body, charged: PRICE, receipt: { receipt, sig, commitmentId: sha256(new TextEncoder().encode(`voucher ${lane} ${seq}`)) } };
    },
  };

  walletBusy(): string | null {
    return this.busy;
  }
}

const CONFIG: LiveRunConfig = { calls: 20, minIntervalMs: 180_000, dailyCap: 30, reserve: null, sellerId: 'meter' };

async function world(opts: { readonly config?: Partial<LiveRunConfig>; readonly ready?: boolean; readonly off?: boolean; readonly checkWaitMs?: number } = {}) {
  const clock = { ms: T0 };
  const paid = new FakePaidSide();
  const lock = new RunLock();
  const runs = new LiveRuns({ config: { ...CONFIG, ...opts.config }, lock, paid: () => (opts.ready === false ? null : paid), log: silentLogger, now: () => clock.ms });
  const store = new FileReportStore(await mkdtemp(path.join(tmpdir(), 'scout-live-')));
  const app = createScoutApp({ card, store, publicBaseUrl: BASE, log: silentLogger, liveRun: { runs: opts.off === true ? null : runs, corsOrigins: [APP_ORIGIN], checkWaitMs: opts.checkWaitMs ?? 0 } });
  const post = () => app.request('/v1/live-run', { method: 'POST', headers: { origin: APP_ORIGIN } });
  return { clock, paid, lock, runs, app, post };
}

interface StreamEvent {
  readonly id: string | null;
  readonly event: string;
  readonly data: Record<string, unknown>;
}

/** Reads a whole event stream (it ends after the summary). */
async function readEvents(res: Response): Promise<StreamEvent[]> {
  const parser = new SseParser();
  return parser.push(await res.text()).map((e) => ({ id: e.id, event: e.event, data: JSON.parse(e.data) as Record<string, unknown> }));
}

describe('RunLock', () => {
  it('has one holder; a waiter gets the lock handed over, and tryAcquire never jumps the queue', async () => {
    const lock = new RunLock();
    const live = lock.tryAcquire('live');
    expect(live).not.toBeNull();
    expect(lock.tryAcquire('anchor')).toBeNull();
    let reportHeld = false;
    const report = lock.acquire('report').then((release) => {
      reportHeld = true;
      return release;
    });
    await Promise.resolve();
    expect(reportHeld).toBe(false);
    live?.();
    live?.(); // a second release does nothing
    const releaseReport = await report;
    expect(lock.holder).toBe('report');
    expect(lock.tryAcquire('live')).toBeNull();
    releaseReport();
    expect(lock.holder).toBeNull();
  });
});

describe('live runs', () => {
  it('streams a start event, one event per paid call with its receipt, and a summary', async () => {
    const w = await world();
    const res = await w.post();
    expect(res.status).toBe(202);
    const started = (await res.json()) as Record<string, unknown>;
    expect(started).toMatchObject({ seller: 'meter', sellerToken: '201', tabId: '33', calls: 20, maxPricePerCallMicroCcd: '5000', request: 'GET /v1/agents/1492' });
    expect(started['events']).toBe(`/v1/live-run/${String(started['id'])}/events`);

    const stream = await w.app.request(String(started['events']), { headers: { origin: APP_ORIGIN } });
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(stream.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
    const events = await readEvents(stream);
    expect(events.map((e) => e.event)).toEqual(['start', ...Array<string>(20).fill('call'), 'summary']);
    expect(events.map((e) => e.id)).toEqual(events.map((_, i) => String(i)));

    const calls = events.filter((e) => e.event === 'call').map((e) => e.data);
    expect(calls.map((c) => c['n']).sort((a, b) => Number(a) - Number(b))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    for (const c of calls) {
      expect(c).toMatchObject({ ok: true, status: 200, tabId: '33', maxPriceMicroCcd: '5000', chargedMicroCcd: '5000' });
      const bytes = fromHex(c['receipt'] as string);
      // What a browser checks: the hash, the seller's signature over these exact bytes, the fields.
      expect(c['receiptHash']).toBe(toHex(sha256(bytes)));
      expect(ed25519Verify(fromHex(c['sellerSig'] as string, 64), bytes, SELLER_KEY)).toBe(true);
      const r = decodeReceiptV1(bytes);
      expect([r.lane, r.seq.toString(), r.chargedCumulative.toString(), toHex(r.voucherHash)]).toEqual([c['lane'], c['seq'], c['chargedCumulativeMicroCcd'], c['voucherHash']]);
    }
    expect(events.at(-1)?.data).toMatchObject({ runId: started['id'], outcome: 'done', tabId: '33', calls: 20, receipted: 20, failed: 0, chargedMicroCcd: '100000' });
    // Every call bought Scout's own record from the configured seller, on the tab.
    expect(new Set(w.paid.paths)).toEqual(new Set(['meter tab /v1/agents/1492']));
    expect(w.paid.paths).toHaveLength(20);
    // The run released the lock.
    expect(w.lock.holder).toBeNull();
  });

  it('replays after Last-Event-ID and serves the latest run with the tab the next run pays on', async () => {
    const w = await world();
    const { id } = (await (await w.post()).json()) as { id: string };
    await readEvents(await w.app.request(`/v1/live-run/${id}/events`));
    const after = await readEvents(await w.app.request(`/v1/live-run/${id}/events`, { headers: { 'last-event-id': '20' } }));
    expect(after.map((e) => [e.id, e.event])).toEqual([['21', 'summary']]);
    const latest = (await (await w.app.request('/v1/live-run/latest')).json()) as Record<string, unknown>;
    expect(latest).toMatchObject({ enabled: true, tab: { seller: 'meter', sellerToken: '201', tabId: '33' }, calls: 20, dailyCap: 30, startedToday: 1, run: { id, state: 'done', summary: { receipted: 20 } } });
    expect((await w.app.request('/v1/live-run/20261119T120000Z-000000/events')).status).toBe(404);
    expect((await w.app.request('/v1/live-run/..%2Fhealthz/events')).status).toBe(404);
  });

  it('refuses a second run while one is in progress, and a live run while the report holds the lock', async () => {
    const w = await world({ config: { minIntervalMs: 10_000 } });
    const gate = deferred();
    w.paid.gate = gate.promise;
    const first = await w.post();
    expect(first.status).toBe(202);
    w.clock.ms += 60_000;
    const second = await w.post();
    expect(second.status).toBe(409);
    expect(second.headers.get('retry-after')).toBe('30');
    expect(second.headers.get('access-control-expose-headers')).toMatch(/retry-after/i);
    expect(await second.json()).toMatchObject({ error: 'busy', retryAfterSeconds: 30 });

    // The scheduled report waits for the live run, then holds the lock; a live run is refused meanwhile.
    let reportStarted = false;
    const report = w.lock.acquire('report').then((release) => {
      reportStarted = true;
      return release;
    });
    await Promise.resolve();
    expect(reportStarted).toBe(false);
    gate.resolve();
    const { id } = (await first.json()) as { id: string };
    await readEvents(await w.app.request(`/v1/live-run/${id}/events`));
    const release = await report;
    expect(reportStarted).toBe(true);
    w.clock.ms += 60_000;
    const during = await w.post();
    expect(during.status).toBe(409);
    expect(await during.json()).toMatchObject({ error: 'busy', message: 'Scout is running its scheduled report' });
    release();
    expect((await w.post()).status).toBe(202);
  });

  it('refuses while the wallet may send (a settlement), and before the paid side is ready', async () => {
    const w = await world();
    w.paid.busy = 'a tab has a finished cycle to settle';
    const res = await w.post();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'settling', retryAfterSeconds: 60 });
    expect(w.paid.paths).toEqual([]);

    const notReady = await world({ ready: false });
    const r = await notReady.post();
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: 'not_ready' });
  });

  it('waits for a running settlement check rather than refuse, then refuses with a short Retry-After', async () => {
    const w = await world({ checkWaitMs: 2_000 });
    w.paid.busy = CHECK_RUNNING;
    setTimeout(() => {
      w.paid.busy = null;
    }, 300);
    const waited = await w.post();
    expect(waited.status).toBe(202);
    const { id } = (await waited.json()) as { id: string };
    await readEvents(await w.app.request(`/v1/live-run/${id}/events`));

    const short = await world({ checkWaitMs: 300 });
    short.paid.busy = CHECK_RUNNING;
    const res = await short.post();
    expect(res.status).toBe(409);
    expect(res.headers.get('retry-after')).toBe('5');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ error: 'settling', retryAfterSeconds: 5 });
    expect(body).not.toHaveProperty('routine');
    expect(short.paid.paths).toEqual([]);
  });

  it('waits for the anchor check that follows a settlement check', async () => {
    const w = await world({ checkWaitMs: 2_000 });
    const release = w.lock.tryAcquire('anchor');
    expect(release).not.toBeNull();
    setTimeout(() => release?.(), 300);
    const res = await w.post();
    expect(res.status).toBe(202);
    const { id } = (await res.json()) as { id: string };
    await readEvents(await w.app.request(`/v1/live-run/${id}/events`));
  });

  it('keeps a least interval between runs and a cap per UTC day, with Retry-After', async () => {
    const w = await world({ config: { minIntervalMs: 180_000, dailyCap: 2 } });
    const first = (await (await w.post()).json()) as { id: string };
    await readEvents(await w.app.request(`/v1/live-run/${first.id}/events`));
    w.clock.ms += 60_000;
    const soon = await w.post();
    expect(soon.status).toBe(429);
    expect(soon.headers.get('retry-after')).toBe('120');
    expect(await soon.json()).toMatchObject({ error: 'too_soon', retryAfterSeconds: 120 });

    w.clock.ms += 120_000;
    const second = (await (await w.post()).json()) as { id: string };
    await readEvents(await w.app.request(`/v1/live-run/${second.id}/events`));
    w.clock.ms += 600_000;
    const capped = await w.post();
    expect(capped.status).toBe(429);
    // T0 is 12:00 UTC; this is 12:13: the cap resets at midnight.
    const body = (await capped.json()) as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe('daily_cap');
    expect(body.retryAfterSeconds).toBe((86_400_000 - ((w.clock.ms % 86_400_000) as number)) / 1000);

    w.clock.ms = Date.UTC(2026, 10, 20, 0, 0, 1);
    expect((await w.post()).status).toBe(202);
    expect(w.paid.paths.length).toBeGreaterThan(40);
  });

  it('refuses when the tab would keep less than the reserve for the scheduled report, or is not held', async () => {
    // 20 calls at 0.005 CCD cost 0.1 CCD; the report may put 600 calls (3 CCD) on the 20 CCD tab.
    const w = await world();
    w.paid.held = { ...TAB, outstanding: 16_950_000n };
    const res = await w.post();
    expect(res.status).toBe(409);
    expect(res.headers.get('retry-after')).toBeNull();
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('low_headroom');
    expect(body.message).toContain('3050000 microCCD of credit');
    expect(body.message).toContain('needs 100000 and leaves 3000000');

    w.paid.held = { ...TAB, outstanding: 16_900_000n };
    expect((await w.post()).status).toBe(202);

    // A report sized to fill the tab (4000 calls, 20 CCD) reserves three quarters of it (15 CCD).
    expect(defaultReserve(TAB, 600)).toBe(3_000_000n);
    expect(defaultReserve(TAB, 4000)).toBe(15_000_000n);
    const big = await world();
    big.paid.reportMaxCalls = 4000;
    big.paid.held = { ...TAB, outstanding: 4_900_001n };
    expect(await (await big.post()).json()).toMatchObject({ error: 'low_headroom', message: expect.stringContaining('leaves 15000000') });
    big.paid.held = { ...TAB, outstanding: 4_900_000n };
    expect((await big.post()).status).toBe(202);

    const reserved = await world({ config: { reserve: 50_000n } });
    reserved.paid.held = { ...TAB, limit: 200_000n, outstanding: 60_000n };
    expect(await (await reserved.post()).json()).toMatchObject({ error: 'low_headroom' });
    reserved.paid.held = { ...TAB, limit: 200_000n, outstanding: 50_000n };
    expect((await reserved.post()).status).toBe(202);

    const none = await world();
    none.paid.held = null;
    expect(await (await none.post()).json()).toMatchObject({ error: 'no_tab' });
    none.paid.held = { ...TAB, defaulted: true };
    expect(await (await none.post()).json()).toMatchObject({ error: 'tab_defaulted' });
    expect(none.paid.paths).toEqual([]);
  });

  it('stops after a few failed calls and says so in the summary', async () => {
    const w = await world();
    w.paid.failWith = 'over_cycle_budget';
    const { id } = (await (await w.post()).json()) as { id: string };
    const events = await readEvents(await w.app.request(`/v1/live-run/${id}/events`));
    const calls = events.filter((e) => e.event === 'call').map((e) => e.data);
    expect(calls.length).toBeLessThan(20);
    expect(calls[0]).toMatchObject({ ok: false, status: null, error: 'over_cycle_budget', chargedMicroCcd: '0' });
    expect(events.at(-1)?.data).toMatchObject({ outcome: 'stopped', receipted: 0, failed: calls.length });
    expect(w.lock.holder).toBeNull();
  });

  it('answers CORS only for the web app, and leaks no seller origin', async () => {
    const w = await world();
    const pre = await w.app.request('/v1/live-run', { method: 'OPTIONS', headers: { origin: APP_ORIGIN, 'access-control-request-method': 'POST' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
    const other = await w.app.request('/v1/live-run', { method: 'POST', headers: { origin: 'https://evil.example' } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    const { id } = (await other.json()) as { id: string };
    const text = await (await w.app.request(`/v1/live-run/${id}/events`)).text();
    const latest = await (await w.app.request('/v1/live-run/latest')).text();
    for (const body of [text, latest]) {
      expect(body).not.toContain(METER.origin);
      expect(body).not.toContain('opentab.example');
    }
  });

  it('answers 503 live_run_off when switched off, and the variables default to off', async () => {
    const w = await world({ off: true });
    const res = await w.post();
    expect(res.status).toBe(503);
    expect(res.headers.get('access-control-allow-origin')).toBe(APP_ORIGIN);
    expect(await res.json()).toMatchObject({ error: 'live_run_off' });
    expect((await w.app.request('/v1/live-run/latest')).status).toBe(503);

    const env = loadServiceEnv({ PUBLIC_BASE_URL: BASE, SCOUT_TOKEN: '1', SCOUT_OWNER: addr('o'), SCOUT_WALLET: addr('w') });
    expect(env.LIVE_RUN).toBe('off');
    expect(env.LIVE_RUN_CORS_ORIGINS).toEqual(['https://app.useopentab.com']);
    expect(liveRunConfig(env)).toEqual({ calls: 20, minIntervalMs: 180_000, dailyCap: 30, reserve: null, sellerId: 'meter' });
    const set = loadServiceEnv({
      PUBLIC_BASE_URL: BASE,
      SCOUT_TOKEN: '1',
      SCOUT_OWNER: addr('o'),
      SCOUT_WALLET: addr('w'),
      LIVE_RUN: 'on',
      LIVE_RUN_RESERVE_MICROCCD: '5000000',
      LIVE_RUN_CORS_ORIGINS: 'https://a.example, http://localhost:5173',
    });
    expect(set.LIVE_RUN_RESERVE_MICROCCD).toBe(5_000_000n);
    expect(set.LIVE_RUN_CORS_ORIGINS).toEqual(['https://a.example', 'http://localhost:5173']);
    expect(() => loadServiceEnv({ PUBLIC_BASE_URL: BASE, SCOUT_TOKEN: '1', SCOUT_OWNER: addr('o'), SCOUT_WALLET: addr('w'), LIVE_RUN_CORS_ORIGINS: 'https://a.example/path' })).toThrow(/LIVE_RUN_CORS_ORIGINS/);
  });
});
