/**
 * The HTTP retries of `verify agents` on a fake clock: the retry loop itself (src/verify/httpRetry.ts),
 * the card fetch over it (src/liveCards.ts, with a fake SSRF-safe GET, and the real one where it
 * refuses before any connection), and the hosted check-badge's deadline (src/verify/hostedBadge.ts).
 * Every attempt that "takes" time advances the clock by it, so the tests prove that no attempt and
 * no wait runs past the deadline, whatever the machine's load.
 */
import { SafeFetchError, type SafeFetchErrorCode } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { CARD_RETRY, type CardGet, fetchCard } from '../src/liveCards.js';
import { OutOfTimeError } from '../src/verify/deadline.js';
import { hostedCheckBadge } from '../src/verify/hostedBadge.js';
import { fetchErrorText, type HttpAttempt, retryHttp } from '../src/verify/httpRetry.js';

/** A clock that only moves when a fake attempt or a wait moves it. */
function fakeClock(start = 1_000_000) {
  const c = {
    t: start,
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

const transient = (error = 'TIMEOUT: no complete response', retryAfterMs?: number): HttpAttempt<string> => ({ ok: false, transient: true, error, retryAfterMs });

describe('retryHttp', () => {
  it('asks again after a transient failure, giving every attempt its full time, with waits that double', async () => {
    const clock = fakeClock();
    const limits: number[] = [];
    const answers: HttpAttempt<string>[] = [transient(), transient(), { ok: true, value: 'card' }];
    const r = await retryHttp(
      async (timeoutMs) => {
        limits.push(timeoutMs);
        return answers.shift()!;
      },
      { now: clock.now, sleep: clock.sleep, random: () => 0 },
    );
    expect(r).toEqual({ ok: true, value: 'card', attempts: 3 });
    expect(limits).toEqual([15_000, 15_000, 15_000]);
    // 0.5–1 s, then 1–2 s (the bottom of each range with random() = 0).
    expect(clock.slept).toEqual([500, 1_000]);
  });

  it('never asks again after an answer, and says how many attempts a later answer took', async () => {
    const clock = fakeClock();
    let calls = 0;
    const once = await retryHttp(async () => (calls++, { ok: false, transient: false, error: 'HTTP 404' }), { now: clock.now, sleep: clock.sleep });
    expect(once).toEqual({ ok: false, attempts: 1, error: 'HTTP 404' });
    expect(calls).toBe(1);
    expect(clock.slept).toEqual([]);
    const answers: HttpAttempt<string>[] = [transient(), { ok: false, transient: false, error: 'HTTP 404' }];
    const later = await retryHttp(async () => answers.shift()!, { now: clock.now, sleep: clock.sleep, random: () => 0 });
    expect(later).toEqual({ ok: false, attempts: 2, error: 'HTTP 404; after 2 attempts in 0.5 s' });
  });

  it('gives up after the attempt limit with the last error', async () => {
    const clock = fakeClock();
    const r = await retryHttp(async () => transient('NETWORK: socket hang up'), { attempts: 3, now: clock.now, sleep: clock.sleep, random: () => 0 });
    expect(r).toEqual({ ok: false, attempts: 3, error: 'NETWORK: socket hang up; gave up after 3 attempts in 1.5 s', unavailable: true });
  });

  it("waits out the server's Retry-After, and stops at one longer than it waits out", async () => {
    const clock = fakeClock();
    const answers: HttpAttempt<string>[] = [transient('HTTP 503', 3_000), { ok: true, value: 'v' }];
    expect(await retryHttp(async () => answers.shift()!, { now: clock.now, sleep: clock.sleep })).toMatchObject({ ok: true, attempts: 2 });
    expect(clock.slept).toEqual([3_000]);
    const long = await retryHttp(async () => transient('HTTP 429', 60_000), { now: clock.now, sleep: clock.sleep });
    expect(long).toEqual({ ok: false, attempts: 1, error: 'HTTP 429; the server asks to wait 60 s: run again then', unavailable: true });
    expect(clock.slept).toEqual([3_000]);
  });

  it('ends by the deadline: each attempt gets only the time left, and no wait reaches the deadline', async () => {
    const clock = fakeClock();
    const deadlineAt = clock.t + 20_000;
    const limits: number[] = [];
    // A host that never answers: every attempt uses all of its time.
    const r = await retryHttp(
      async (timeoutMs) => {
        limits.push(timeoutMs);
        clock.t += timeoutMs;
        return transient(`TIMEOUT: no complete response within ${timeoutMs} ms`);
      },
      { deadlineAt, now: clock.now, sleep: clock.sleep, random: () => 0 },
    );
    expect(limits).toEqual([15_000, 4_500]);
    expect(clock.slept).toEqual([500]);
    expect(clock.t).toBe(deadlineAt);
    // Not answered in time, rather than answered with a failure: its item is "not checked".
    expect(r).toEqual({ ok: false, attempts: 2, error: 'TIMEOUT: no complete response within 4500 ms; out of time after 2 attempts in 20.0 s', outOfTime: true, unavailable: true });
  });

  it('does not wait out a Retry-After that ends past the deadline', async () => {
    const clock = fakeClock();
    const r = await retryHttp(async () => transient('HTTP 429', 8_000), { deadlineAt: clock.t + 5_000, now: clock.now, sleep: clock.sleep });
    expect(r).toEqual({ ok: false, attempts: 1, error: 'HTTP 429; out of time after 1 attempt in 0.0 s', outOfTime: true, unavailable: true });
    expect(clock.slept).toEqual([]);
  });

  it('makes no attempt once the deadline has passed, and ends within its own budget without one', async () => {
    const clock = fakeClock();
    let calls = 0;
    const late = await retryHttp(async () => (calls++, { ok: true, value: 'x' }), { deadlineAt: clock.t, now: clock.now });
    expect(late).toEqual({ ok: false, attempts: 0, error: 'not attempted: no time left before the deadline', outOfTime: true, unavailable: true });
    expect(calls).toBe(0);
    const start = clock.t;
    const own = await retryHttp(
      async (timeoutMs) => {
        clock.t += timeoutMs;
        return transient();
      },
      { attempts: 100, budgetMs: 30_000, now: clock.now, sleep: clock.sleep },
    );
    expect(clock.t - start).toBeLessThanOrEqual(30_000);
    // Its own budget, not a deadline, ended it: a host that did not answer for that long fails.
    expect(own).toMatchObject({ ok: false, error: expect.stringMatching(/out of time after/) });
    expect(own).not.toHaveProperty('outOfTime');
    expect(own).toHaveProperty('unavailable', true);
  });

  it('says out of time only when the deadline, not its own budget, ended the retries', async () => {
    const never = (clock: ReturnType<typeof fakeClock>) => async (timeoutMs: number) => ((clock.t += timeoutMs), transient());
    const a = fakeClock();
    const beforeBudget = await retryHttp(never(a), { attempts: 100, budgetMs: 30_000, deadlineAt: a.t + 20_000, now: a.now, sleep: a.sleep, random: () => 0 });
    expect(beforeBudget).toMatchObject({ ok: false, outOfTime: true });
    const b = fakeClock();
    const afterBudget = await retryHttp(never(b), { attempts: 100, budgetMs: 30_000, deadlineAt: b.t + 45_000, now: b.now, sleep: b.sleep, random: () => 0 });
    expect(afterBudget).toMatchObject({ ok: false, error: expect.stringMatching(/out of time after/) });
    expect(afterBudget).not.toHaveProperty('outOfTime');
    // Neither does the attempt limit, nor an answer.
    const c = fakeClock();
    const gaveUp = await retryHttp(async () => transient('HTTP 502', 0), { attempts: 2, deadlineAt: c.t + 20_000, now: c.now, sleep: c.sleep });
    expect(gaveUp).toEqual({ ok: false, attempts: 2, error: 'HTTP 502; gave up after 2 attempts in 0.0 s', unavailable: true });
    const answered = await retryHttp(async () => ({ ok: false, transient: false, error: 'HTTP 404' }), { deadlineAt: c.t + 20_000, now: c.now });
    expect(answered).toEqual({ ok: false, attempts: 1, error: 'HTTP 404' });
  });

  it('says the service never answered (unavailable) only when the retries ended on failures in transit, 429 or 5xx', async () => {
    const clock = fakeClock();
    // An answer, at once or after a transient failure, is not unavailability: it fails its check.
    expect(await retryHttp(async () => ({ ok: false, transient: false, error: 'HTTP 404' }), { now: clock.now })).not.toHaveProperty('unavailable');
    const answers: HttpAttempt<string>[] = [transient('HTTP 503'), { ok: false, transient: false, error: 'not a verdict' }];
    expect(await retryHttp(async () => answers.shift()!, { now: clock.now, sleep: clock.sleep, random: () => 0 })).not.toHaveProperty('unavailable');
    expect(await retryHttp(async () => transient('HTTP 503'), { attempts: 2, now: clock.now, sleep: clock.sleep, random: () => 0 })).toMatchObject({ ok: false, unavailable: true });
  });

  it('reports an attempt that throws as a final failure', async () => {
    const r = await retryHttp(async () => {
      throw new Error('bug');
    });
    expect(r).toEqual({ ok: false, attempts: 1, error: 'bug' });
  });
});

describe('fetchErrorText', () => {
  it("names the cause Node's fetch hides behind `fetch failed`, and a timeout as such", () => {
    const dns = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND app.useopentab.com'), { code: 'ENOTFOUND' }) });
    expect(fetchErrorText(dns, 20_000)).toBe('fetch failed (getaddrinfo ENOTFOUND app.useopentab.com)');
    const refused = new TypeError('fetch failed', { cause: Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }) });
    expect(fetchErrorText(refused, 20_000)).toBe('fetch failed (ECONNREFUSED)');
    expect(fetchErrorText(new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 7_500)).toBe('no answer within 7.5 s');
    expect(fetchErrorText(new Error('boom'), 1)).toBe('boom');
  });
});

describe('fetchCard (liveCards.ts)', () => {
  const URL = 'https://lapse.opentab.example/cards/ab.json';
  const CARD = new TextEncoder().encode('{"name":"Lapse-3"}');
  const fail = (code: SafeFetchErrorCode, message = 'x') => new SafeFetchError(code, message, URL);

  /** A fake SSRF-safe GET: each answer is a status or a thrown error; a TIMEOUT uses all of its time. */
  function host(clock: ReturnType<typeof fakeClock>, answers: (number | { status: number; headers: Record<string, string> } | SafeFetchErrorCode)[]) {
    const limits: number[] = [];
    const get: CardGet = async (_url, timeoutMs) => {
      limits.push(timeoutMs);
      const a = answers.shift() ?? 'TIMEOUT';
      if (typeof a === 'string') {
        if (a === 'TIMEOUT') clock.t += timeoutMs;
        throw fail(a, a === 'TIMEOUT' ? `no complete response within ${timeoutMs} ms` : 'x');
      }
      const { status, headers } = typeof a === 'number' ? { status: a, headers: {} } : a;
      return { status, headers, body: status === 200 ? CARD : new Uint8Array() };
    };
    return { get, limits };
  }

  it('asks again after a timeout, a connection or DNS error and a 5xx, 15 s an attempt', async () => {
    const clock = fakeClock();
    const h = host(clock, ['TIMEOUT', 'NETWORK', 'DNS_FAILED', 200]);
    const r = await fetchCard(URL, { get: h.get, now: clock.now, sleep: clock.sleep, random: () => 0 });
    expect(r).toEqual({ ok: true, body: CARD });
    expect(h.limits).toEqual([15_000, 15_000, 15_000, 15_000]);
    expect(CARD_RETRY.attemptTimeoutMs).toBeGreaterThan(5_000);
    const busy = host(clock, [{ status: 503, headers: { 'retry-after': '2' } }, 502, 429, 200]);
    clock.slept.length = 0;
    expect((await fetchCard(URL, { get: busy.get, now: clock.now, sleep: clock.sleep, random: () => 0 })).ok).toBe(true);
    expect(clock.slept).toEqual([2_000, 1_000, 2_000]);
  });

  it('never asks again after an answer: a 404, a card over the size cap, a refused address or redirect', async () => {
    for (const answer of [404, 'TOO_LARGE', 'BLOCKED_ADDRESS', 'TOO_MANY_REDIRECTS', 'SCHEME_NOT_ALLOWED'] as const) {
      const clock = fakeClock();
      const h = host(clock, [answer]);
      const r = await fetchCard(URL, { get: h.get, now: clock.now, sleep: clock.sleep });
      expect(r.ok, String(answer)).toBe(false);
      expect(h.limits, String(answer)).toHaveLength(1);
      expect(clock.slept, String(answer)).toEqual([]);
    }
  });

  it('gives up with the last error after 4 attempts, within 60 s without a deadline', async () => {
    const clock = fakeClock();
    const h = host(clock, []);
    const r = await fetchCard(URL, { get: h.get, now: clock.now, sleep: clock.sleep, random: () => 0 });
    // 15 s, 0.5 s, 15 s, 1 s, 15 s, 2 s: 11.5 s of the 60 s are left for the last attempt.
    expect(h.limits).toEqual([15_000, 15_000, 15_000, 11_500]);
    expect(r).toEqual({ ok: false, error: 'TIMEOUT: no complete response within 11500 ms; gave up after 4 attempts in 60.0 s' });
  });

  it('ends by the deadline it is given', async () => {
    const clock = fakeClock();
    const deadlineAt = clock.t + 25_000;
    const h = host(clock, []);
    const r = await fetchCard(URL, { get: h.get, deadlineAt, now: clock.now, sleep: clock.sleep, random: () => 0 });
    expect(h.limits).toEqual([15_000, 9_500]);
    expect(clock.t).toBe(deadlineAt);
    expect(r).toEqual({ ok: false, error: 'TIMEOUT: no complete response within 9500 ms; out of time after 2 attempts in 25.0 s', outOfTime: true });
  });

  it('keeps the SSRF-safe fetch: https only, and a private address is refused before any connection, once', async () => {
    expect(await fetchCard('http://lapse.opentab.example/cards/ab.json')).toEqual({ ok: false, error: 'card URLs must be https' });
    const clock = fakeClock();
    for (const url of ['https://127.0.0.1/cards/ab.json', 'https://10.1.2.3/cards/ab.json', 'https://[::1]/cards/ab.json']) {
      const r = await fetchCard(url, { now: clock.now, sleep: clock.sleep });
      expect(r, url).toMatchObject({ ok: false, error: expect.stringMatching(/^BLOCKED_ADDRESS: /) });
    }
    expect(clock.slept).toEqual([]);
  });
});

describe('hostedCheckBadge: the deadline', () => {
  const timeout = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

  it('cuts each request to the time left, waits no longer than it, and fails in time', async () => {
    const clock = fakeClock();
    const deadlineAt = clock.t + 20_000;
    const limits: number[] = [];
    let calls = 0;
    // A service that never answers in time: each request ends at its own time limit.
    const fetchImpl = (async () => {
      calls++;
      clock.t += limits.at(-1)!;
      throw timeout();
    }) as unknown as typeof fetch;
    const err = await hostedCheckBadge(fetchImpl, 1513n, {
      deadlineAt,
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
      timeoutSignal: (ms) => (limits.push(ms), new AbortController().signal),
    }).catch((e: unknown) => e as Error);
    expect(limits).toEqual([15_000, 4_500]);
    expect(calls).toBe(2);
    expect(clock.t).toBe(deadlineAt);
    // Thrown as out of time: `verify agents` reports the agent "not checked", not failed.
    expect(err).toBeInstanceOf(OutOfTimeError);
    expect((err as Error).message).toMatch(/\/v1\/check-badge\/[1-9A-HJ-NP-Za-km-z]+\?network=testnet: no answer within 4\.5 s; out of time after 2 attempts in 20\.0 s$/);
  });

  it('asks nothing once the deadline has passed', async () => {
    const clock = fakeClock();
    let calls = 0;
    const fetchImpl = (async () => (calls++, new Response('{}'))) as unknown as typeof fetch;
    const err = await hostedCheckBadge(fetchImpl, 1513n, { deadlineAt: clock.t, now: clock.now }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OutOfTimeError);
    expect((err as Error).message).toBe('not attempted: no time left before the deadline');
    expect(calls).toBe(0);
  });
});
