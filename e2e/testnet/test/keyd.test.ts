/**
 * The runner's retry of a paid call whose voucher keyd refused `unavailable` (keyd.ts
 * `againWhileKeydUnavailable`), shared by the HTTP calls and tab B's MCP calls. No keyd runs: the
 * errors are TEST ONLY values.
 */
import { KeydError } from '@opentab/keyd';
import { beforeEach, describe, expect, it } from 'vitest';
import { setLogSink } from '../src/expect.js';
import { againWhileKeydUnavailable, keydRefusedUnavailable } from '../src/keyd.js';

const refused = (): KeydError => new KeydError('unavailable', 'getTab failed (TEST ONLY: the node is down)');
const timedOut = (): KeydError => new KeydError('unavailable', 'keyd did not answer sign_voucher within 90000 ms');

let lines: string[] = [];
let waits: number[] = [];
const sleep = async (ms: number): Promise<void> => void waits.push(ms);

beforeEach(() => {
  lines = [];
  waits = [];
  setLogSink((l) => lines.push(l));
});

/** A call that throws `errors` in turn, then answers `answer`; counts its attempts. */
function scripted<T>(errors: readonly unknown[], answer: T): { call: () => Promise<T>; attempts: () => number } {
  let n = 0;
  return {
    call: async () => {
      const e = errors[n++];
      if (e !== undefined) throw e;
      return answer;
    },
    attempts: () => n,
  };
}

describe('a paid call keyd refused unavailable', () => {
  it('tells a refusal, which signed nothing, from a timeout and other errors', () => {
    expect(keydRefusedUnavailable(refused())).toBe(true);
    expect(keydRefusedUnavailable(timedOut())).toBe(false);
    expect(keydRefusedUnavailable(new KeydError('too_many_requests', 'slow down'))).toBe(false);
    expect(keydRefusedUnavailable(new Error('unavailable'))).toBe(false);
    expect(keydRefusedUnavailable(null)).toBe(false);
  });

  it('is made again, 3 s and then 6 s later, and returns its answer', async () => {
    const s = scripted([refused(), refused()], 200);
    await expect(againWhileKeydUnavailable(s.call, { sleep })).resolves.toBe(200);
    expect(s.attempts()).toBe(3);
    expect(waits).toEqual([3_000, 6_000]);
    expect(lines.map((l) => JSON.parse(l) as { msg: string; attempt: number })).toMatchObject([
      { msg: 'keyd unavailable, calling again', attempt: 1 },
      { msg: 'keyd unavailable, calling again', attempt: 2 },
    ]);
  });

  it('fails with the last refusal after four attempts', async () => {
    const last = refused();
    const s = scripted([refused(), refused(), refused(), last], 200);
    await expect(againWhileKeydUnavailable(s.call, { sleep })).rejects.toBe(last);
    expect(s.attempts()).toBe(4);
    expect(waits).toEqual([3_000, 6_000, 9_000]);
  });

  it('is never made again after a timeout (keyd may still sign that voucher) or any other error', async () => {
    for (const e of [timedOut(), new KeydError('over_tab_limit', 'over the tab'), new Error('fetch failed')]) {
      const s = scripted([e], 200);
      await expect(againWhileKeydUnavailable(s.call, { sleep })).rejects.toBe(e);
      expect(s.attempts()).toBe(1);
    }
    expect(waits).toEqual([]);
  });

  it("reads keyd's refusal behind what the call threw: over MCP, the host gets the proxy's JSON-RPC error", async () => {
    const hostError = new Error('MCP error -32603: getTab failed (TEST ONLY: the node is down)');
    let behind: unknown = refused();
    const s = scripted([hostError], 'paid');
    await expect(againWhileKeydUnavailable(s.call, { sleep, refusalOf: () => behind })).resolves.toBe('paid');
    expect(s.attempts()).toBe(2);
    // The same error with no keyd refusal behind it fails at once.
    behind = null;
    const t = scripted([hostError], 'paid');
    await expect(againWhileKeydUnavailable(t.call, { sleep, refusalOf: () => behind })).rejects.toBe(hostError);
    expect(t.attempts()).toBe(1);
  });
});
