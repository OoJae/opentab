import { describe, expect, it } from 'vitest';
import { waitForOwnCard } from '../src/ready.js';

/** A fake clock: `sleep` advances it. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

const URL_ = 'https://lapse.opentab.example/cards/ab.json';

describe('waitForOwnCard', () => {
  it('returns once the card answers twice in a row', async () => {
    const answers = [new Error('timeout'), 502, 200, 503, 200, 200];
    const seen: string[] = [];
    const fetch_ = (async (url: string) => {
      seen.push(url);
      const a = answers.shift();
      if (a instanceof Error) throw Object.assign(a, { name: 'TimeoutError' });
      return new Response('{}', { status: a ?? 200 });
    }) as unknown as typeof fetch;
    const c = clock();
    const r = await waitForOwnCard({ url: URL_, fetch: fetch_, ...c });
    expect(r).toEqual({ ok: true, attempts: 6, waitedMs: 15_000, last: null });
    expect(seen.every((u) => u === URL_)).toBe(true);
  });

  it('gives up by its timeout and says what failed last', async () => {
    const fetch_ = (async () => new Response('', { status: 502 })) as unknown as typeof fetch;
    const c = clock();
    const r = await waitForOwnCard({ url: URL_, fetch: fetch_, timeoutMs: 10_000, intervalMs: 3_000, ...c });
    expect(r.ok).toBe(false);
    expect(r.last).toBe('HTTP 502');
    expect(r.waitedMs).toBeLessThanOrEqual(10_000);
    expect(r.attempts).toBe(4);
  });

  it('stops when the service is stopping', async () => {
    const stop = new AbortController();
    stop.abort();
    const r = await waitForOwnCard({ url: URL_, fetch: (async () => new Response('{}')) as unknown as typeof fetch, signal: stop.signal, ...clock() });
    expect(r).toMatchObject({ ok: false, attempts: 0, last: 'aborted' });
  });
});
