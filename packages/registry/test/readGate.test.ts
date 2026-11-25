import { describe, expect, it } from 'vitest';
import { gatedRegistryClient, isRateLimitedReadError, ReadGate, ReadRetryExhaustedError, type RegistryGrpcClient } from '../src/index.js';

/** What the web-sdk's gRPC transport throws for HTTP 429 from the public node. */
const tooMany = (): Error => Object.assign(new Error('Received HTTP status code 429'), { name: 'RpcError', code: 'UNAVAILABLE' });

/** Injected clock and sleep: sleeping advances the clock (waits of concurrent callers interleave). */
function clock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      await Promise.resolve();
      t += ms;
    },
  };
}

/**
 * A node that rate-limits like the public one: more than `limit` reads within `windowMs`, or more
 * than `maxInFlight` at once, answer HTTP 429. Each read takes `latencyMs` of the shared clock.
 */
function rateLimitingNode(c: ReturnType<typeof clock>, opts: { limit: number; windowMs: number; maxInFlight: number; latencyMs?: number }) {
  const starts: number[] = [];
  let inFlight = 0;
  let peak = 0;
  let refused = 0;
  const read = async <T>(answer: T): Promise<T> => {
    const t = c.now();
    const recent = starts.filter((s) => s > t - opts.windowMs).length;
    starts.push(t);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      if (recent >= opts.limit || inFlight > opts.maxInFlight) {
        refused += 1;
        throw tooMany();
      }
      await c.sleep(opts.latencyMs ?? 50);
      return answer;
    } finally {
      inFlight -= 1;
    }
  };
  return { read, stats: () => ({ calls: starts.length, peak, refused }), starts };
}

describe('isRateLimitedReadError', () => {
  it('knows a 429 and RESOURCE_EXHAUSTED from other transient errors', () => {
    expect(isRateLimitedReadError(tooMany())).toBe(true);
    expect(isRateLimitedReadError(Object.assign(new Error('too many'), { code: 'RESOURCE_EXHAUSTED' }))).toBe(true);
    expect(isRateLimitedReadError(Object.assign(new Error('Deadline exceeded'), { code: 'DEADLINE_EXCEEDED' }))).toBe(false);
    expect(isRateLimitedReadError(null)).toBe(false);
  });
});

describe('ReadGate', () => {
  it('without a gate, 20 concurrent reads against a node allowing 2 per second mostly fail with 429', async () => {
    const c = clock();
    const node = rateLimitingNode(c, { limit: 2, windowMs: 1_000, maxInFlight: 2 });
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => node.read(i)));
    expect(results.filter((r) => r.status === 'rejected').length).toBeGreaterThanOrEqual(18);
  });

  it('bounds concurrency and rate so the same 20 reads all succeed, with no 429', async () => {
    // Real time, scaled down: the node allows 2 reads per 100 ms and 2 in flight; answers take 80 ms.
    const c = { now: Date.now, sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
    const node = rateLimitingNode(c as ReturnType<typeof clock>, { limit: 2, windowMs: 100, maxInFlight: 2, latencyMs: 80 });
    const gate = new ReadGate({ concurrency: 2, ratePerSecond: 18 });
    const t0 = Date.now();
    const out = await Promise.all(Array.from({ length: 20 }, (_, i) => gate.run(`read ${i}`, () => node.read(i))));
    expect(out).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(node.stats()).toMatchObject({ calls: 20, refused: 0 });
    expect(node.stats().peak).toBeLessThanOrEqual(2);
    // 18 per second: 20 reads take about a second.
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1_000);
    expect(gate.stats()).toMatchObject({ attempts: 20, rateLimited: 0, inFlight: 0, waiting: 0 });
  });

  it('holds at most `concurrency` reads in flight even when the rate and burst would start more', async () => {
    // Slow answers (50 ms) and a rate that allows 10 starts at once: only the slots hold reads back.
    const c = clock();
    const node = rateLimitingNode(c, { limit: 100, windowMs: 1_000, maxInFlight: 100, latencyMs: 50 });
    const gate = new ReadGate({ concurrency: 3, ratePerSecond: 1_000, burst: 10, now: c.now, sleep: c.sleep });
    const out = await Promise.all(Array.from({ length: 12 }, (_, i) => gate.run(`read ${i}`, () => node.read(i))));
    expect(out).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(node.stats()).toEqual({ calls: 12, peak: 3, refused: 0 });
    expect(gate.stats()).toMatchObject({ attempts: 12, inFlight: 0, waiting: 0 });
  });

  it('after a 429 every caller waits, then the reads are retried and succeed', async () => {
    const c = clock();
    // A stricter node than the gate assumes: one read per 2 s.
    const node = rateLimitingNode(c, { limit: 1, windowMs: 2_000, maxInFlight: 1 });
    const retries: string[] = [];
    const gate = new ReadGate({ concurrency: 1, ratePerSecond: 2, burst: 1, now: c.now, sleep: c.sleep, random: () => 0, onRetry: (r) => retries.push(r.label) });
    const out = await Promise.all(Array.from({ length: 6 }, (_, i) => gate.run(`read ${i}`, () => node.read(i))));
    expect(out).toEqual([0, 1, 2, 3, 4, 5]);
    const s = gate.stats();
    expect(s.rateLimited).toBeGreaterThan(0);
    expect(s.rateLimited).toBeLessThan(6);
    expect(retries.length).toBe(s.rateLimited);
    // Never more than one read in flight, even while retrying.
    expect(node.stats().peak).toBe(1);
  });

  it('honours an outside pause (another component backing off from the same node)', async () => {
    const c = clock();
    let outsideUntil = c.now() + 5_000;
    const gate = new ReadGate({ now: c.now, sleep: c.sleep, pausedFor: () => Math.max(0, outsideUntil - c.now()) });
    const node = rateLimitingNode(c, { limit: 100, windowMs: 1_000, maxInFlight: 10 });
    await gate.run('read', () => node.read(1));
    expect(node.starts[0]).toBeGreaterThanOrEqual(1_005_000);
    outsideUntil = 0;
    expect(gate.pausedForMs).toBe(0);
  });

  it('does not send a read whose time ran out while it waited for the gate', async () => {
    const c = clock();
    const gate = new ReadGate({ now: c.now, sleep: c.sleep, pausedFor: () => 90_000, retry: { attempts: 3, baseDelayMs: 1_000, maxDelayMs: 4_000, budgetMs: 60_000 } });
    let calls = 0;
    const err = await gate
      .run('agentOf', async () => {
        calls += 1;
        return 1;
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReadRetryExhaustedError);
    expect((err as ReadRetryExhaustedError).outOfTime).toBe(true);
    expect(calls).toBe(0);
    expect(gate.stats()).toMatchObject({ attempts: 0, inFlight: 0, waiting: 0 });
  });

  it('gives up with ReadRetryExhaustedError when the node keeps refusing, and never retries an answer', async () => {
    const c = clock();
    const gate = new ReadGate({ now: c.now, sleep: c.sleep, random: () => 0, retry: { attempts: 3, baseDelayMs: 1_000, maxDelayMs: 4_000, budgetMs: 60_000 } });
    let calls = 0;
    const err = await gate
      .run('agentOf', async () => {
        calls += 1;
        throw tooMany();
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReadRetryExhaustedError);
    expect((err as Error).message).toMatch(/^agentOf: gave up after 3 attempts/);
    expect(calls).toBe(3);
    let answered = 0;
    await expect(
      gate.run('view', async () => {
        answered += 1;
        throw Object.assign(new Error('rejected'), { code: 'NOT_FOUND' });
      }),
    ).rejects.toThrow('rejected');
    expect(answered).toBe(1);
  });

  it('gatedRegistryClient sends every read of the client through the gate', async () => {
    const c = clock();
    const node = rateLimitingNode(c, { limit: 1, windowMs: 1_000, maxInFlight: 1 });
    const client = {
      invokeContract: () => node.read({ tag: 'success' }),
      getInstanceInfo: () => node.read({ sourceModule: 'm' }),
      getAccountInfo: () => node.read({}),
      getConsensusStatus: () => node.read({}),
    } as unknown as RegistryGrpcClient;
    const gated = gatedRegistryClient(client, new ReadGate({ ratePerSecond: 1, now: c.now, sleep: c.sleep }));
    await Promise.all([
      gated.invokeContract({} as never),
      gated.getInstanceInfo({} as never),
      gated.getAccountInfo({} as never),
      gated.getConsensusStatus(),
      gated.invokeContract({} as never),
    ]);
    expect(node.stats()).toEqual({ calls: 5, peak: 1, refused: 0 });
  });
});
