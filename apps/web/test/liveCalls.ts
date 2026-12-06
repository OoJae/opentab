/**
 * Scout's live-run events for the web tests: receipts on tab 3 signed with the test seller key
 * (bundles.ts), as Scout streams them, and a scripted LiveRunClient whose stream a test releases
 * event by event.
 */
import { contractAddress, ed25519PublicKey, ed25519Sign, encodeReceiptV1, type ReceiptV1, sha256, testnetGenesis, toHex, utf8 } from '@opentab/codec';
import type { LiveCall, LiveEvent, LiveLatest, LiveRunClient, LiveStart, LiveStarted, LiveSummary } from '../src/api/liveRun.js';
import { LiveRunError } from '../src/api/liveRun.js';
import { SELLER_SEED } from './bundles.js';
import { BUREAU_INDEX, NOW } from './fakes.js';

export const SELLER_KEY = toHex(ed25519PublicKey(SELLER_SEED));
export const RUN_ID = '20261119T120000Z-abc123';
export const PRICE = 5_000n;

/** Receipt `n` (1-based) of a run on tab 3: lanes 0 and 1 in turn, 0.005 CCD each. */
export function liveReceipt(n: number, patch: Partial<ReceiptV1> = {}): ReceiptV1 {
  const lane = (n - 1) % 2;
  const seq = BigInt(Math.floor((n - 1) / 2) + 2);
  return {
    genesis: testnetGenesis(),
    bureau: contractAddress(BUREAU_INDEX, 0n),
    tabId: 3n,
    lane,
    seq,
    voucherHash: sha256(utf8(`voucher ${n}`)),
    responseHash: sha256(utf8(`response ${n}`)),
    charged: PRICE,
    chargedCumulative: 40_000n * BigInt(1 - lane) + PRICE * (seq - 1n),
    issuedAt: BigInt(NOW + n),
    ...patch,
  };
}

export type ReceiptedCall = Extract<LiveCall, { ok: true }>;

/** The `call` event Scout streams for receipt `r`, signed with `seed`. */
export function liveCall(n: number, r: ReceiptV1 = liveReceipt(n), seed: Uint8Array = SELLER_SEED): ReceiptedCall {
  const bytes = encodeReceiptV1(r);
  return {
    n,
    ok: true,
    status: 200,
    tabId: r.tabId.toString(),
    lane: r.lane,
    seq: r.seq.toString(),
    maxPriceMicroCcd: PRICE.toString(),
    chargedMicroCcd: r.charged.toString(),
    chargedCumulativeMicroCcd: r.chargedCumulative.toString(),
    voucherHash: toHex(r.voucherHash),
    receipt: toHex(bytes),
    receiptHash: toHex(sha256(bytes)),
    sellerSig: toHex(ed25519Sign(bytes, seed)),
    ms: 40,
  };
}

export function liveStart(calls: number): LiveStart {
  return {
    runId: RUN_ID,
    seller: 'meter',
    sellerToken: '7',
    tabId: '3',
    calls,
    maxPricePerCallMicroCcd: PRICE.toString(),
    request: 'GET /v1/agents/1492',
    startedAt: '2026-11-19T12:00:00.000Z',
  };
}

export function liveSummary(calls: readonly LiveCall[]): LiveSummary {
  const receipted = calls.filter((c) => c.ok).length;
  return {
    runId: RUN_ID,
    outcome: 'done',
    tabId: '3',
    calls: calls.length,
    receipted,
    failed: calls.length - receipted,
    chargedMicroCcd: calls.reduce((s, c) => s + BigInt(c.chargedMicroCcd), 0n).toString(),
    durationMs: 1_234,
    finishedAt: '2026-11-19T12:00:01.234Z',
  };
}

/** A whole run's events: start, `calls`, summary. */
export function runEvents(calls: readonly LiveCall[]): LiveEvent[] {
  return [{ type: 'start', data: liveStart(calls.length) }, ...calls.map((c): LiveEvent => ({ type: 'call', data: c })), { type: 'summary', data: liveSummary(calls) }];
}

export const latestOn: LiveLatest = { enabled: true, tab: { seller: 'meter', sellerToken: '7', tabId: '3' }, calls: 20, dailyCap: 30, startedToday: 0, minIntervalSeconds: 180, run: null };

/**
 * A LiveRunClient that plays `events` once a run starts. With `gated`, each event waits for a
 * {@link FakeLiveRun.release} call, so a test sees the page between events.
 */
export class FakeLiveRun implements LiveRunClient {
  readonly requests: string[] = [];
  latestAnswer: LiveLatest = latestOn;
  /** Thrown by `latest` when set (runs off, Scout unreachable). */
  latestError: LiveRunError | null = null;
  /** Thrown by `start` when set (a refusal). */
  refuse: LiveRunError | null = null;
  script: LiveEvent[];
  readonly #gated: boolean;
  #waiting: (() => void)[] = [];
  #credits = 0;

  constructor(events: LiveEvent[], options: { readonly gated?: boolean } = {}) {
    this.script = events;
    this.#gated = options.gated ?? false;
  }

  async latest(): Promise<LiveLatest> {
    this.requests.push('latest');
    if (this.latestError !== null) throw this.latestError;
    return this.latestAnswer;
  }

  async start(): Promise<LiveStarted> {
    this.requests.push('start');
    if (this.refuse !== null) throw this.refuse;
    return { ...liveStart(20), id: RUN_ID, events: `/v1/live-run/${RUN_ID}/events` };
  }

  async events(id: string, onEvent: (event: LiveEvent) => void): Promise<void> {
    this.requests.push(`events ${id}`);
    for (const e of this.script) {
      if (this.#gated) await this.#next();
      onEvent(e);
      if (e.type === 'summary') return;
    }
    throw new LiveRunError(200, 'stream_ended', 'The run’s event stream ended before its summary.');
  }

  /** Lets `count` more events through. */
  release(count = 1): void {
    this.#credits += count;
    while (this.#credits > 0 && this.#waiting.length > 0) {
      this.#credits -= 1;
      this.#waiting.shift()?.();
    }
  }

  #next(): Promise<void> {
    if (this.#credits > 0) {
      this.#credits -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#waiting.push(resolve));
  }
}
