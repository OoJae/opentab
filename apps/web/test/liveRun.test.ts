import { contractAddress, encodeReceiptV1, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { httpLiveRunClient, type LiveEvent, LiveRunError } from '../src/api/liveRun.js';
import type { TabRecord } from '../src/api/indexer.js';
import { checkLiveReceipt, latestSettlement, nonceVerdict } from '../src/lib/liveRun.js';
import { aboutWait, refusalText } from '../src/components/WatchLive.js';
import { SESSION_SEED } from './fakes.js';
import { latestOn, liveCall, liveReceipt, liveStart, liveSummary, RUN_ID, SELLER_KEY } from './liveCalls.js';
import { tabAndLine } from './tabAndLine.js';

const BASE = 'https://scout.opentab.example';
const expected = { tabId: '3', sellerKey: SELLER_KEY };

interface Seen {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A client whose fetch answers with `answer` and records each request. */
function client(answer: (url: string) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const c = httpLiveRunClient(BASE, async (url, init) => {
    seen.push({ url, init });
    return answer(url);
  });
  return { c, seen };
}

/** A response streaming `chunks` (strings), as fetch streaming delivers them. */
function streamed(chunks: readonly string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const sse = (id: number, event: string, data: unknown): string => `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

describe('the live-run client', () => {
  it('reads latest and starts a run with a simple POST (no body, so no preflight)', async () => {
    const { c, seen } = client((url) =>
      url.endsWith('/latest') ? json(200, latestOn) : json(202, { ...liveStart(20), id: RUN_ID, events: `/v1/live-run/${RUN_ID}/events` }),
    );
    expect(await c.latest()).toEqual(latestOn);
    const started = await c.start();
    expect(started.id).toBe(RUN_ID);
    expect(started.tabId).toBe('3');
    expect(seen.map((s) => `${s.init?.method ?? 'GET'} ${s.url}`)).toEqual([`GET ${BASE}/v1/live-run/latest`, `POST ${BASE}/v1/live-run`]);
    expect(seen[1]?.init?.body).toBeUndefined();
    expect(seen[1]?.init?.credentials).toBe('omit');
    expect(Object.keys(seen[1]?.init?.headers ?? {})).toEqual(['Accept']);
  });

  it('turns a refusal into its code, message and wait', async () => {
    const tooSoon = client(() => json(429, { error: 'too_soon', message: 'wait', retryAfterSeconds: 120 }, { 'retry-after': '120' }));
    const e = await tooSoon.c.start().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LiveRunError);
    expect(e).toMatchObject({ status: 429, code: 'too_soon', message: 'wait', retryAfterSeconds: 120 });

    // A proxy's page without Scout's body: the status and the Retry-After header still count.
    const proxy = client(() => new Response('<html>busy</html>', { status: 503, headers: { 'retry-after': '30' } }));
    expect(await proxy.c.start().catch((x: unknown) => x)).toMatchObject({ status: 503, code: 'http_503', retryAfterSeconds: 30 });

    const down = httpLiveRunClient(BASE, async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await down.start().catch((x: unknown) => x)).toMatchObject({ status: 0, code: 'network_error' });
  });

  it('refuses an answer in another shape', async () => {
    const { c } = client(() => json(200, { ...latestOn, enabled: false }));
    expect(await c.latest().catch((x: unknown) => x)).toMatchObject({ code: 'bad_response' });
  });

  it('reads the event stream however it is split, skipping heartbeats, until the summary', async () => {
    const calls = [liveCall(1), liveCall(2)];
    const text = [': connected\n\n', sse(0, 'start', liveStart(2)), sse(1, 'call', calls[0]), ': heartbeat\n\n', sse(2, 'call', calls[1]), sse(3, 'summary', liveSummary(calls))].join('');
    // Cut into 7-character pieces: lines and JSON split across reads.
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += 7) chunks.push(text.slice(i, i + 7));
    const { c, seen } = client(() => streamed([...chunks, sse(4, 'call', liveCall(3))]));
    const got: LiveEvent[] = [];
    await c.events(RUN_ID, (e) => got.push(e));
    expect(got.map((e) => e.type)).toEqual(['start', 'call', 'call', 'summary']);
    expect(got[1]).toEqual({ type: 'call', data: calls[0] });
    expect(seen[0]?.url).toBe(`${BASE}/v1/live-run/${RUN_ID}/events`);
  });

  it('fails a stream that ends before its summary, or that carries a malformed event', async () => {
    const short = client(() => streamed([sse(0, 'start', liveStart(2)), sse(1, 'call', liveCall(1))]));
    const got: LiveEvent[] = [];
    expect(await short.c.events(RUN_ID, (e) => got.push(e)).catch((x: unknown) => x)).toMatchObject({ code: 'stream_ended' });
    expect(got).toHaveLength(2);

    const bad = client(() => streamed([sse(0, 'call', { ...liveCall(1), receipt: 'zz' })]));
    expect(await bad.c.events(RUN_ID, () => undefined).catch((x: unknown) => x)).toMatchObject({ code: 'bad_response' });

    const gone = client(() => json(404, { error: 'no_run' }));
    expect(await gone.c.events(RUN_ID, () => undefined).catch((x: unknown) => x)).toMatchObject({ status: 404 });

    const { c, seen } = client(() => streamed([]));
    expect(await c.events('../secrets', () => undefined).catch((x: unknown) => x)).toMatchObject({ code: 'bad_response' });
    expect(seen).toHaveLength(0);
  });
});

describe('checking a live receipt in the browser', () => {
  it('accepts a receipt signed by the tab’s seller key whose fields are the ones Scout reported', () => {
    expect(checkLiveReceipt(liveCall(1), expected).status).toBe('valid');
  });

  it('refuses a signature by another key, or a tampered one', () => {
    expect(checkLiveReceipt(liveCall(1, liveReceipt(1), SESSION_SEED), expected).status).toBe('invalid');
    const call = liveCall(1);
    const sig = call.sellerSig.slice(0, -2) + (call.sellerSig.endsWith('00') ? '01' : '00');
    expect(checkLiveReceipt({ ...call, sellerSig: sig }, expected).status).toBe('invalid');
    expect(checkLiveReceipt(call, { ...expected, sellerKey: toHex(new Uint8Array(32).fill(1)) }).status).not.toBe('valid');
  });

  it('refuses a receipt for another bureau, even when properly signed', () => {
    expect(checkLiveReceipt(liveCall(1, liveReceipt(1, { bureau: contractAddress(99n, 0n) })), expected).status).toBe('wrong_domain');
  });

  it('flags a signed receipt whose fields are not what Scout reported', () => {
    const call = liveCall(1);
    expect(checkLiveReceipt({ ...call, chargedMicroCcd: '1' }, expected)).toMatchObject({ status: 'mismatch', reason: expect.stringContaining('charge') });
    expect(checkLiveReceipt({ ...call, seq: '99' }, expected).status).toBe('mismatch');
    expect(checkLiveReceipt({ ...call, receiptHash: '00'.repeat(32) }, expected).status).toBe('mismatch');
    expect(checkLiveReceipt(call, { ...expected, tabId: '4' })).toMatchObject({ status: 'mismatch', reason: expect.stringContaining('not 4') });
  });

  it('calls bytes that are no receipt malformed', () => {
    const call = liveCall(1);
    const cut = toHex(encodeReceiptV1(liveReceipt(1)).subarray(0, 40));
    expect(checkLiveReceipt({ ...call, receipt: cut }, expected).status).toBe('malformed');
  });
});

describe('the settlement and nonce the page shows', () => {
  it('finds the tab’s latest settleTab', () => {
    const { tab } = tabAndLine('aa'.repeat(32), SELLER_KEY);
    expect(latestSettlement(tab)).toBeNull();
    const ev = (kind: TabRecord['events'][number]['kind'], height: string, hash: string): TabRecord['events'][number] => ({
      kind,
      txHash: hash.repeat(32),
      blockHeight: height,
      at: `2026-11-19T1${height.length}:00:00Z`,
      data: { tabId: '3' },
    });
    const withEvents: TabRecord = { ...tab, events: [ev('TabSettled', '90', 'a1'), ev('TabSettled', '120', 'b2'), ev('TabOpened', '200', 'c3'), ev('TabSettled', '100', 'd4')] };
    expect(latestSettlement(withEvents)).toEqual({ txHash: 'b2'.repeat(32), at: '2026-11-19T13:00:00Z' });
  });

  it('claims zero transactions only from two equal nonce reads', () => {
    expect(nonceVerdict(7n, 7n)).toBe('unchanged');
    expect(nonceVerdict(7n, 8n)).toBe('moved');
    expect(nonceVerdict(null, 7n)).toBe('unknown');
    expect(nonceVerdict(7n, null)).toBe('unknown');
  });

  it('words each refusal plainly, with the wait', () => {
    expect(aboutWait(40)).toBe('about 40 seconds');
    expect(aboutWait(170)).toBe('about 3 minutes');
    expect(aboutWait(5 * 3600)).toBe('about 5 hours');
    expect(refusalText(new LiveRunError(429, 'too_soon', 'x', 120))).toBe(
      'A live run started a moment ago, and Scout makes at most one every few minutes. Try again in about 2 minutes.',
    );
    expect(refusalText(new LiveRunError(429, 'daily_cap', 'x', 7200))).toContain('midnight UTC). Try again in about 2 hours.');
    expect(refusalText(new LiveRunError(409, 'low_headroom', 'x'))).toContain('too little credit left');
    expect(refusalText(new LiveRunError(503, 'live_run_off', 'x'))).toBe('Live runs are switched off on this deployment right now.');
    expect(refusalText(new LiveRunError(500, 'http_500', 'x'))).toBe('Scout did not start a run (http_500).');
  });
});
