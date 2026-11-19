import { describe, expect, it } from 'vitest';
import { Backoff, isRateLimited, isTransient, RetryingChain } from '../src/chain/retry.js';
import { ChainCompatError, InvokeRejectedError } from '../src/chain/types.js';
import { FakeChain } from './helpers/chain.js';

const rateLimited = (): Error => Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' });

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
