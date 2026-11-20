import { describe, expect, it } from 'vitest';
import { ExpectationError, expectEqual, expectThat, log, setLogSink, step, until } from '../src/expect.js';
import { isTransient, retrying, withRetry } from '../src/grpc.js';

const noSleep = async (): Promise<void> => {};

describe('retries of read-only node calls', () => {
  it('tells transport hiccups from answers', () => {
    expect(isTransient(Object.assign(new Error('No connection established. Last error: Failed to connect'), { code: 'UNAVAILABLE' }))).toBe(true);
    expect(isTransient(new Error('DEADLINE_EXCEEDED'))).toBe(true);
    expect(isTransient(Object.assign(new Error('not found'), { code: 'NOT_FOUND' }))).toBe(false);
    expect(isTransient(new Error('tab_bureau.tabOf failed: RejectedReceive'))).toBe(false);
  });

  it('retries transient failures only, up to the attempt limit', async () => {
    let n = 0;
    const ok = await withRetry(
      async () => {
        n++;
        if (n < 3) throw new Error('UNAVAILABLE');
        return 'ok';
      },
      { sleep: noSleep },
    );
    expect(ok).toBe('ok');
    expect(n).toBe(3);

    n = 0;
    await expect(withRetry(async () => (n++, Promise.reject(new Error('rejected'))), { sleep: noSleep })).rejects.toThrow('rejected');
    expect(n).toBe(1);

    n = 0;
    await expect(withRetry(async () => (n++, Promise.reject(new Error('UNAVAILABLE'))), { sleep: noSleep, attempts: 4 })).rejects.toThrow('UNAVAILABLE');
    expect(n).toBe(4);
  });

  it('wraps only the read methods of a client and never retries a send', async () => {
    let reads = 0;
    let sends = 0;
    const client = {
      tag: 'node',
      async getAccountInfo(this: { tag: string }) {
        reads++;
        if (reads === 1) throw new Error('UNAVAILABLE');
        return this.tag;
      },
      async sendTransaction() {
        sends++;
        throw new Error('UNAVAILABLE');
      },
    };
    const wrapped = retrying(client, { sleep: noSleep });
    expect(await wrapped.getAccountInfo()).toBe('node');
    expect(reads).toBe(2);
    await expect(wrapped.sendTransaction()).rejects.toThrow('UNAVAILABLE');
    expect(sends).toBe(1);
    expect(wrapped.tag).toBe('node');
  });
});

describe('fail-closed expectations', () => {
  it('names the step that failed', () => {
    const lines: string[] = [];
    setLogSink((l) => lines.push(l));
    step('tab A: settleTab');
    expect(() => expectThat(false, 'no CloseAck')).toThrow(new ExpectationError('tab A: settleTab', 'no CloseAck'));
    expect(() => expectEqual(3n, 4n, 'nonce')).toThrow('[tab A: settleTab] nonce: expected 4, got 3');
    expect(() => expectEqual('a', 'a', 'same')).not.toThrow();
    log('x', { amount: 5n });
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ msg: 'x', amount: '5' });
  });

  it('polls until a value arrives or the deadline passes', async () => {
    let n = 0;
    expect(await until('three', async () => (++n === 3 ? n : undefined), 5_000, 1)).toBe(3);
    await expect(until('never', async () => undefined, 5, 1)).rejects.toThrow(/timed out after 0 s waiting for never/);
  });
});
