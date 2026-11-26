import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlockHash } from '@concordium/web-sdk';
import { assertTestnet, isTransientReadError, ReadRetryExhaustedError, retryLogFields, retryRead, STARTUP_READ_RETRY, startupRead, TESTNET_GENESIS, WrongNetworkError } from '../src/index.js';

/** What the web-sdk's gRPC transport throws: an RpcError with the gRPC status name as `code`. */
const rpc = (code: string, message: string): Error => Object.assign(new Error(message), { name: 'RpcError', code });
const rateLimited = (): Error => rpc('UNAVAILABLE', 'Received HTTP status code 429');
const lbPick = (): Error => rpc('DEADLINE_EXCEEDED', 'Deadline exceeded after 15.001s,Waiting for LB pick');

/** A read that fails with the given errors in turn, then answers. */
function flaky<T>(errors: readonly (() => Error)[], answer: T): { read: () => Promise<T>; calls: () => number } {
  let n = 0;
  return {
    read: async () => {
      const e = errors[n++];
      if (e !== undefined) throw e();
      return answer;
    },
    calls: () => n,
  };
}

/** Injected clock and sleep: sleeping advances the clock. */
function clock(start = 1_000_000) {
  let t = start;
  const sleeps: number[] = [];
  return { now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)), sleeps, advance: (ms: number) => void (t += ms) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('isTransientReadError', () => {
  it('retries rate limits, deadlines, dropped connections and network errors', () => {
    expect(isTransientReadError(rateLimited())).toBe(true);
    expect(isTransientReadError(lbPick())).toBe(true);
    expect(isTransientReadError(rpc('RESOURCE_EXHAUSTED', 'too many requests'))).toBe(true);
    expect(isTransientReadError(Object.assign(new Error('14 UNAVAILABLE: No connection established'), { code: 14 }))).toBe(true);
    expect(isTransientReadError(rpc('INTERNAL', 'Received RST_STREAM with code 2'))).toBe(true);
    expect(isTransientReadError(rpc('UNKNOWN', 'Received HTTP status code 502'))).toBe(true);
    expect(isTransientReadError(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientReadError(new Error('socket hang up'))).toBe(true);
  });

  it('never retries an answer', () => {
    expect(isTransientReadError(rpc('NOT_FOUND', 'transaction not found'))).toBe(false);
    expect(isTransientReadError(rpc('INVALID_ARGUMENT', 'bad hash'))).toBe(false);
    expect(isTransientReadError(rpc('INTERNAL', 'invalid block hash'))).toBe(false);
    // A gRPC status that is an answer, whatever its message says.
    expect(isTransientReadError(rpc('NOT_FOUND', 'Received HTTP status code 429'))).toBe(false);
    expect(isTransientReadError(new WrongNetworkError('aa', 'bb'))).toBe(false);
    expect(isTransientReadError(Object.assign(new Error('view failed'), { code: 'chain_unreadable' }))).toBe(false);
    expect(isTransientReadError(new Error('genesis differs'))).toBe(false);
    expect(isTransientReadError('a string')).toBe(false);
    expect(isTransientReadError(null)).toBe(false);
    // Running out of retries is final: an outer retry must not start over.
    expect(isTransientReadError(new ReadRetryExhaustedError({ label: 'x', attempts: 3, elapsedMs: 10, budgetMs: 100, outOfTime: false, last: rateLimited() }))).toBe(false);
  });
});

describe('retryRead', () => {
  it('asks again after transient failures, with growing jittered delays', async () => {
    const c = clock();
    const f = flaky([rateLimited, lbPick, rateLimited], 'answer');
    const retries: { attempt: number; delayMs: number; label: string }[] = [];
    const out = await retryRead(f.read, {
      label: 'getConsensusStatus',
      now: c.now,
      sleep: c.sleep,
      random: () => 0.5,
      baseDelayMs: 400,
      onRetry: (r) => retries.push({ attempt: r.attempt, delayMs: r.delayMs, label: r.label }),
    });
    expect(out).toBe('answer');
    expect(f.calls()).toBe(4);
    // Equal jitter: half the ceiling plus a random share of the other half; the ceiling doubles.
    expect(c.sleeps).toEqual([300, 600, 1_200]);
    expect(retries).toEqual([
      { attempt: 1, delayMs: 300, label: 'getConsensusStatus' },
      { attempt: 2, delayMs: 600, label: 'getConsensusStatus' },
      { attempt: 3, delayMs: 1_200, label: 'getConsensusStatus' },
    ]);
  });

  it('spreads concurrent callers apart (jitter) and caps the delay', async () => {
    const low = clock();
    const high = clock();
    const errors = Array.from({ length: 6 }, () => rateLimited);
    await retryRead(flaky(errors, 1).read, { now: low.now, sleep: low.sleep, random: () => 0, baseDelayMs: 1_000, maxDelayMs: 4_000, attempts: 7, budgetMs: 600_000 });
    await retryRead(flaky(errors, 1).read, { now: high.now, sleep: high.sleep, random: () => 0.999, baseDelayMs: 1_000, maxDelayMs: 4_000, attempts: 7, budgetMs: 600_000 });
    expect(low.sleeps).toEqual([500, 1_000, 2_000, 2_000, 2_000, 2_000]);
    expect(high.sleeps).toEqual([999, 1_999, 3_998, 3_998, 3_998, 3_998]);
  });

  it('never retries a definite answer', async () => {
    const c = clock();
    const notFound = flaky([() => rpc('NOT_FOUND', 'no such transaction')], 'never');
    await expect(retryRead(notFound.read, { now: c.now, sleep: c.sleep })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(notFound.calls()).toBe(1);
    const wrong = flaky([() => new WrongNetworkError('aa', 'bb')], 'never');
    await expect(retryRead(wrong.read, { now: c.now, sleep: c.sleep })).rejects.toBeInstanceOf(WrongNetworkError);
    expect(wrong.calls()).toBe(1);
    expect(c.sleeps).toEqual([]);
  });

  it('gives up after the attempt limit with a clear final error', async () => {
    const c = clock();
    const f = flaky(Array.from({ length: 10 }, () => rateLimited), 'never');
    const err = await retryRead(f.read, { label: 'getBlockItemStatus', attempts: 3, now: c.now, sleep: c.sleep, random: () => 0 }).catch((e: unknown) => e);
    expect(f.calls()).toBe(3);
    expect(err).toBeInstanceOf(ReadRetryExhaustedError);
    const e = err as ReadRetryExhaustedError;
    expect(e).toMatchObject({ label: 'getBlockItemStatus', attempts: 3, outOfTime: false });
    expect(e.cause).toBeInstanceOf(Error);
    expect(e.message).toBe('getBlockItemStatus: gave up after 3 attempts in 0.8 s; last error: Received HTTP status code 429 (UNAVAILABLE)');
  });

  it('stops within the total time budget instead of sleeping past it', async () => {
    const c = clock();
    const f = flaky(Array.from({ length: 10 }, () => rateLimited), 'never');
    const err = (await retryRead(f.read, { label: 'invokeContract', budgetMs: 5_000, baseDelayMs: 1_000, maxDelayMs: 8_000, attempts: 10, now: c.now, sleep: c.sleep, random: () => 0 }).catch(
      (e: unknown) => e,
    )) as ReadRetryExhaustedError;
    // 500 + 1 000 + 2 000 = 3 500 ms slept; the next wait (4 000 ms) would end past the budget.
    expect(c.sleeps).toEqual([500, 1_000, 2_000]);
    expect(f.calls()).toBe(4);
    expect(err).toMatchObject({ attempts: 4, outOfTime: true });
    expect(err.message).toBe('invokeContract: out of time after 4 attempts in 3.5 s (5 s allowed); last error: Received HTTP status code 429 (UNAVAILABLE)');
  });

  it('honours an absolute deadline shared by many reads, and fails at once when it has passed', async () => {
    const c = clock();
    const deadlineAt = c.now() + 2_000;
    const f = flaky(Array.from({ length: 10 }, () => rateLimited), 'never');
    await expect(retryRead(f.read, { deadlineAt, budgetMs: 60_000, baseDelayMs: 1_000, now: c.now, sleep: c.sleep, random: () => 0 })).rejects.toMatchObject({ outOfTime: true });
    expect(c.sleeps).toEqual([500, 1_000]);
    c.advance(1_000);
    const late = flaky([], 'never');
    const err = (await retryRead(late.read, { label: 'getBlockInfo', deadlineAt, now: c.now, sleep: c.sleep }).catch((e: unknown) => e)) as ReadRetryExhaustedError;
    expect(late.calls()).toBe(0);
    expect(err).toMatchObject({ attempts: 0, outOfTime: true });
    expect(err.message).toBe('getBlockInfo: not attempted, no time left');
  });

  it('abandons an attempt still in flight when the deadline passes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let calls = 0;
    const hanging = (): Promise<string> => {
      calls++;
      return new Promise<string>((_resolve, reject) => setTimeout(() => reject(lbPick()), 30_000));
    };
    const p = retryRead(hanging, { label: 'getBlockItemStatus', budgetMs: 10_000 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = (await p) as ReadRetryExhaustedError;
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(ReadRetryExhaustedError);
    expect(err).toMatchObject({ attempts: 1, outOfTime: true });
    expect(err.message).toBe('getBlockItemStatus: out of time after 1 attempt in 10.0 s (10 s allowed); the last attempt got no answer');
    // The abandoned call's late failure is swallowed (no unhandled rejection).
    await vi.advanceTimersByTimeAsync(30_000);
  });

  it("aborts the signal of the attempt it abandons, and only that attempt's", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const signals: AbortSignal[] = [];
    // The first attempt fails in transit, the second never answers.
    const read = (signal: AbortSignal): Promise<string> => {
      signals.push(signal);
      return signals.length === 1 ? Promise.reject(rateLimited()) : new Promise<string>(() => undefined);
    };
    const p = retryRead(read, { label: 'getBlockInfo', budgetMs: 5_000, random: () => 0 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(signals.map((s) => s.aborted)).toEqual([false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toMatchObject({ attempts: 2, outOfTime: true });
    // The failed attempt had ended on its own; the abandoned one is told to stop (its transport cancels).
    expect(signals.map((s) => s.aborted)).toEqual([false, true]);
  });

  it('leaves the signal of an attempt that answered alone', async () => {
    let seen: AbortSignal | undefined;
    await expect(retryRead(async (signal) => ((seen = signal), 'ok'), { budgetMs: 1_000 })).resolves.toBe('ok');
    expect(seen?.aborted).toBe(false);
  });

  it('keeps the first answer of an attempt that beats the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const slow = (): Promise<string> => new Promise<string>((resolve) => setTimeout(() => resolve('late but in time'), 9_000));
    const p = retryRead(slow, { budgetMs: 10_000 });
    await vi.advanceTimersByTimeAsync(9_000);
    await expect(p).resolves.toBe('late but in time');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('turns a synchronous throw into a rejection', async () => {
    const c = clock();
    await expect(
      retryRead(
        () => {
          throw rpc('NOT_FOUND', 'sync');
        },
        { now: c.now, sleep: c.sleep },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('has a startup preset that waits out a rate-limit spell of about a minute', async () => {
    const c = clock();
    // 429s for the first 60 s of the spell, then an answer.
    const spellEnd = c.now() + 60_000;
    let calls = 0;
    const read = async (): Promise<string> => {
      calls++;
      if (c.now() < spellEnd) throw rateLimited();
      return 'testnet';
    };
    await expect(retryRead(read, { ...STARTUP_READ_RETRY, now: c.now, sleep: c.sleep, random: () => 1 })).resolves.toBe('testnet');
    expect(calls).toBeGreaterThan(2);
    expect(STARTUP_READ_RETRY.budgetMs).toBeLessThanOrEqual(150_000);
  });
});

describe('startupRead', () => {
  /** A node whose getConsensusStatus answers 429 `failures` times, then with `genesis`. */
  function node(failures: number, genesis = TESTNET_GENESIS) {
    let calls = 0;
    return {
      calls: () => calls,
      client: {
        getConsensusStatus: async () => {
          calls++;
          if (calls <= failures) throw rateLimited();
          return { genesisBlock: BlockHash.fromHexString(genesis) } as Awaited<ReturnType<Parameters<typeof assertTestnet>[0]['getConsensusStatus']>>;
        },
      },
    };
  }

  it('passes the genesis check once the node stops answering 429, reporting each retry', async () => {
    const c = clock();
    const n = node(3);
    const logged: ReturnType<typeof retryLogFields>[] = [];
    await startupRead('testnet genesis check', () => assertTestnet(n.client), (r) => logged.push(retryLogFields(r)), { now: c.now, sleep: c.sleep, random: () => 0 });
    expect(n.calls()).toBe(4);
    expect(logged).toEqual([
      { read: 'testnet genesis check', attempt: 1, delayMs: 500, error: 'Received HTTP status code 429 (UNAVAILABLE)' },
      { read: 'testnet genesis check', attempt: 2, delayMs: 1_000, error: 'Received HTTP status code 429 (UNAVAILABLE)' },
      { read: 'testnet genesis check', attempt: 3, delayMs: 2_000, error: 'Received HTTP status code 429 (UNAVAILABLE)' },
    ]);
  });

  it('fails at once on another network, and with a clear error when the node never answers', async () => {
    const c = clock();
    const wrong = node(0, '00'.repeat(32));
    await expect(startupRead('testnet genesis check', () => assertTestnet(wrong.client), undefined, { now: c.now, sleep: c.sleep })).rejects.toBeInstanceOf(WrongNetworkError);
    expect(wrong.calls()).toBe(1);
    const dead = node(1_000);
    const err = (await startupRead('testnet genesis check', () => assertTestnet(dead.client), undefined, { now: c.now, sleep: c.sleep, random: () => 1 }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(ReadRetryExhaustedError);
    expect(err.message).toMatch(/^testnet genesis check: (gave up after 10 attempts|out of time after)/);
    expect(err.message).toMatch(/Received HTTP status code 429/);
    expect(dead.calls()).toBeLessThanOrEqual(STARTUP_READ_RETRY.attempts);
  });
});
