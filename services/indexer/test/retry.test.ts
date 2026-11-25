import { describe, expect, it } from 'vitest';
import { Backoff, isRateLimited, isTransient, RetryingChain } from '../src/chain/retry.js';
import { ChainCompatError, InvokeRejectedError } from '../src/chain/types.js';
import { FakeChain } from './helpers/chain.js';

const rateLimited = (): Error => Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' });

/** A fake clock whose sleeps end in time order: `settle` runs the timers until the promise settles. */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void>; settle: <T>(p: Promise<T>) => Promise<T> } {
  let now = 0;
  const timers: { at: number; wake: () => void }[] = [];
  return {
    now: () => now,
    sleep: (ms) => new Promise<void>((wake) => void timers.push({ at: now + ms, wake })),
    async settle<T>(p: Promise<T>): Promise<T> {
      let done = false;
      const out = p.finally(() => {
        done = true;
      });
      for (;;) {
        await new Promise((r) => setImmediate(r));
        if (done || timers.length === 0) return out;
        timers.sort((a, b) => a.at - b.at);
        const t = timers.shift() as { at: number; wake: () => void };
        now = Math.max(now, t.at);
        t.wake();
      }
    },
  };
}

describe('isTransient', () => {
  it('retries rate limits, timeouts and dropped connections, never decode or reject errors', () => {
    expect(isTransient(rateLimited())).toBe(true);
    expect(isTransient(Object.assign(new Error('x'), { code: 'DEADLINE_EXCEEDED' }))).toBe(true);
    expect(isTransient(Object.assign(new Error('x'), { code: 14 }))).toBe(true);
    expect(isTransient(new Error('read ECONNRESET'))).toBe(true);
    expect(isTransient(new Error('request timed out'))).toBe(true);
    expect(isTransient(new InvokeRejectedError('m', -1, 'RejectedReceive'))).toBe(false);
    expect(isTransient(new ChainCompatError('unknown'))).toBe(false);
    expect(isTransient(Object.assign(new Error('nope'), { code: 'NOT_FOUND' }))).toBe(false);
    expect(isRateLimited(rateLimited())).toBe(true);
    expect(isRateLimited(new Error('ECONNRESET'))).toBe(false);
  });
});

describe('Backoff', () => {
  it('retries with growing, jittered delays and gives up after the limit', async () => {
    const sleeps: number[] = [];
    const b = new Backoff({ retries: 3, baseMs: 100, maxMs: 1_000, sleep: async (ms) => void sleeps.push(ms), random: () => 1, now: () => 0 });
    let n = 0;
    await expect(
      b.run(async () => {
        n += 1;
        throw new Error('ECONNRESET');
      }),
    ).rejects.toThrow('ECONNRESET');
    expect(n).toBe(4);
    expect(sleeps).toEqual([100, 200, 400]);
  });

  it('does not retry fatal errors', async () => {
    const b = new Backoff({ sleep: async () => {} });
    let n = 0;
    await expect(
      b.run(async () => {
        n += 1;
        throw new ChainCompatError('unknown block item');
      }),
    ).rejects.toThrow(ChainCompatError);
    expect(n).toBe(1);
  });

  it('closes a shared gate on a rate limit so other callers wait too', async () => {
    let now = 0;
    const sleeps: number[] = [];
    let other: Promise<string> | null = null;
    let spawned = false;
    const b = new Backoff({
      baseMs: 1_000,
      random: () => 1,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (!spawned) {
          // While the first caller backs off, a second one arrives 400 ms later.
          spawned = true;
          now += 400;
          other = b.run(async () => 'second');
          await other;
        }
        now += ms;
      },
    });
    let first = true;
    const result = await b.run(async () => {
      if (first) {
        first = false;
        throw rateLimited();
      }
      return 'first';
    });
    expect(result).toBe('first');
    expect(await other).toBe('second');
    expect(sleeps).toEqual([1_000, 600]);
    expect(b.pausedForMs).toBe(0);
  });

  // The shared pause follows the node, not one read's history: an unlucky read that keeps getting
  // 429 while other reads succeed must not close the gate for everyone for up to a minute.
  it('keeps the shared pause short while other reads succeed between one read’s 429s', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const b = new Backoff({ baseMs: 100, maxMs: 60_000, random: () => 1, now: () => now, sleep: async (ms) => void (sleeps.push(ms), (now += ms)) });
    let attempts = 0;
    const result = await b.run(async () => {
      attempts += 1;
      if (attempts > 6) return 'unlucky';
      // Meanwhile another caller's read is answered: the node is serving.
      expect(await b.run(async () => 'served')).toBe('served');
      throw rateLimited();
    });
    expect(result).toBe('unlucky');
    expect(sleeps).toEqual([100, 100, 100, 100, 100, 100]);
  });

  it('backs off exponentially, for every caller, while every read is refused', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const b = new Backoff({ baseMs: 100, maxMs: 1_000, random: () => 1, now: () => now, sleep: async (ms) => void (sleeps.push(ms), (now += ms)) });
    let attempts = 0;
    const result = await b.run(async () => {
      attempts += 1;
      if (attempts <= 6) throw rateLimited();
      return 'through';
    });
    expect(result).toBe('through');
    expect(sleeps).toEqual([100, 200, 400, 800, 1_000, 1_000]);
  });

  it('spaces reads at `ratePerSecond` across callers, and sends none during a shared pause', async () => {
    const clock = fakeClock();
    const sentAt: number[] = [];
    const b = new Backoff({ ratePerSecond: 4, baseMs: 1_000, random: () => 1, now: clock.now, sleep: clock.sleep });
    const read = async (): Promise<number> => {
      sentAt.push(clock.now());
      return clock.now();
    };
    await clock.settle(Promise.all([b.run(read), b.run(read), b.run(read), b.run(read), b.run(read)]));
    expect(sentAt).toEqual([0, 250, 500, 750, 1_000]);
    // A 429 at 1,250 pauses everyone for 1 s: the read whose slot was 1,500 waits for the pause too,
    // then the retry and that read start one slot apart.
    let refused = false;
    const refusedOnce = async (): Promise<number> => {
      sentAt.push(clock.now());
      if (!refused) {
        refused = true;
        throw rateLimited();
      }
      return 0;
    };
    await clock.settle(Promise.all([b.run(refusedOnce), b.run(read)]));
    expect(sentAt.slice(5)).toEqual([1_250, 2_250, 2_500]);
    // Without a rate, reads are not spaced.
    const free = new Backoff({ now: clock.now, sleep: clock.sleep });
    const at = clock.now();
    expect(await clock.settle(Promise.all([free.run(read), free.run(read)]))).toEqual([at, at]);
  });

  it('turn() gives a read made elsewhere (badge checks) a slot of the same budget, after any pause', async () => {
    const clock = fakeClock();
    const b = new Backoff({ ratePerSecond: 2, baseMs: 1_000, random: () => 1, now: clock.now, sleep: clock.sleep });
    const at: string[] = [];
    let refused = false;
    await clock.settle(
      Promise.all([
        b.run(async () => {
          at.push(`chain@${clock.now()}`);
          if (!refused) {
            refused = true;
            throw rateLimited();
          }
        }),
        b.turn().then(() => void at.push(`badge@${clock.now()}`)),
        b.turn().then(() => void at.push(`badge@${clock.now()}`)),
      ]),
    );
    // Slots 0, 500, 1000; the 429 at 0 pauses everyone until 1000, so the later turns move back.
    expect(at).toEqual(['chain@0', 'badge@1000', 'chain@1500', 'badge@2000']);
  });

  it('raises the shared pause once for a burst of 429s to reads sent together', async () => {
    let now = 0;
    const pauses: number[] = [];
    let release: () => void = () => {};
    const sent = new Promise<void>((r) => (release = r));
    const b = new Backoff({
      baseMs: 100,
      maxMs: 60_000,
      random: () => 1,
      now: () => now,
      onRetry: () => pauses.push(b.pausedForMs),
      sleep: async (ms) => void (now += ms),
    });
    // Four reads in flight at once; the node refuses all four, once.
    let inFlight = 0;
    const seen = new Set<number>();
    const read = (i: number) => async (): Promise<number> => {
      if (seen.has(i)) return i;
      seen.add(i);
      inFlight += 1;
      if (inFlight === 4) release();
      await sent;
      throw rateLimited();
    };
    expect(await Promise.all([0, 1, 2, 3].map((i) => b.run(read(i))))).toEqual([0, 1, 2, 3]);
    // Each refusal sees a pause of one base step, not 100, 200, 400, 800.
    expect(pauses.every((ms) => ms <= 100)).toBe(true);
  });
});

describe('Backoff on shutdown', () => {
  const hung = <T>(): Promise<T> => new Promise<T>(() => undefined);
  const within = async <T>(p: Promise<T>, ms: number): Promise<T | 'still waiting'> =>
    Promise.race([p, new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), ms))]);

  it('ends a backoff wait at once when the stop signal fires, without another attempt', async () => {
    const stop = new AbortController();
    const b = new Backoff({ baseMs: 60_000, maxMs: 60_000, signal: stop.signal });
    let n = 0;
    const p = b
      .run(async () => {
        n += 1;
        throw rateLimited();
      })
      .catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 10));
    stop.abort();
    const e = await within(p, 1_000);
    expect(e).toMatchObject({ name: 'AbortError' });
    expect(n).toBe(1);
  });

  it('abandons a read still in flight and refuses new reads once stopped', async () => {
    const stop = new AbortController();
    const b = new Backoff({ signal: stop.signal });
    const p = b.run(hung).catch((e: unknown) => e);
    stop.abort();
    expect(await within(p, 1_000)).toMatchObject({ name: 'AbortError' });
    let called = false;
    await expect(
      b.run(async () => {
        called = true;
        return 1;
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(called).toBe(false);
    // An abort is never mistaken for a transient error.
    expect(isTransient(stop.signal.reason)).toBe(false);
  });
});

describe('RetryingChain', () => {
  it('wraps every port method', async () => {
    const chain = new FakeChain();
    chain.addBlock(5n, []);
    const retrying = new RetryingChain(chain, new Backoff({ sleep: async () => {} }));
    chain.fail('lastFinalizedHeight', 2);
    expect(await retrying.lastFinalizedHeight()).toBe(5n);
    chain.fail('blockAt', 1);
    const hash = await retrying.blockAt(5n);
    chain.fail('blockInfo', 1);
    expect((await retrying.blockInfo(hash)).height).toBe(5n);
    chain.fail('blockItems', 1);
    expect(await retrying.blockItems(hash)).toEqual([]);
    chain.fail('rates', 1);
    expect(await retrying.rates(hash)).toEqual(chain.rateTable);
    chain.fail('finalizedTxBlock', 1);
    expect(await retrying.finalizedTxBlock('00'.repeat(32))).toBeNull();
    expect(await retrying.instanceExists({ index: 1n, subindex: 0n }, hash)).toBe(false);
    await expect(retrying.invoke({ index: 9n, subindex: 0n }, 'x.y', new Uint8Array(0), hash)).rejects.toThrow(InvokeRejectedError);
  });
});
