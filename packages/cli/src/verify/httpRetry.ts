/**
 * Retries for the HTTP GETs of `verify agents`: each agent's card (liveCards.ts) and the hosted
 * check-badge (hostedBadge.ts). On a slow network or a loaded machine an attempt can fail in transit
 * (no answer in time, a refused or dropped connection, a name that did not resolve), and a 429 or a
 * 5xx asks the client to come back later. Such an attempt is asked again after a wait, and only then:
 *
 * - retried: what the attempt marks `transient` (the callers: a timeout, a connection or DNS error,
 *   HTTP 429 and 5xx); never an answer (a 404, a card over the size cap, a refused address, a
 *   verdict that does not parse);
 * - waits: the server's Retry-After when it sends one (a longer one than `maxRetryAfterMs` ends the
 *   retries), else 0.5–1 s doubling up to half–all of `maxDelayMs`, random within each range;
 * - time: each attempt gets `attemptTimeoutMs`, cut to the time left. One end bounds every attempt
 *   and every wait: `deadlineAt` (the command's start + `--timeout`, on the `now` clock) when set,
 *   and `budgetMs` from the first attempt in any case. A wait that would reach the end is not
 *   started: the last failure is reported then, so the caller never runs past its deadline. When
 *   the deadline (not the budget) ended the retries that way, the outcome says so (`outOfTime`): the
 *   request was not answered in time, which is not an answer, and `verify demo` and `verify agents`
 *   report its item "not checked" rather than failed.
 * - a hard cut: an attempt is expected to end itself at its time limit (its own AbortSignal.timeout
 *   or safeFetch's), and reports why. One that has not ended {@link ATTEMPT_CUT_SLACK_MS} later (a
 *   stalled body read, a transport that missed the abort) is abandoned as a timeout, and the signal
 *   it was given is aborted, so no attempt can hold its caller past the deadline.
 */

/** How long after its time limit an attempt that has not ended is abandoned, ms. */
export const ATTEMPT_CUT_SLACK_MS = 250;

export type HttpAttempt<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      /** What went wrong, for the report (a URL, a status, a cause). */
      readonly error: string;
      /** Asking again may help (see the module comment). */
      readonly transient: boolean;
      /** The server's Retry-After, ms, when it sent one. */
      readonly retryAfterMs?: number | undefined;
    };

export type HttpOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly attempts: number }
  | {
      readonly ok: false;
      readonly error: string;
      readonly attempts: number;
      /** Set when `deadlineAt` ended the retries: no time was left for an attempt or the next wait. */
      readonly outOfTime?: true;
      /**
       * Set when the retries ended on a failure in transit or a 429 or 5xx (attempts, budget or a
       * long Retry-After used up, or the deadline): the service never answered, which is not an
       * answer either. Unset for an answer (a 404, a body that does not parse).
       */
      readonly unavailable?: true;
    };

export interface HttpRetryOptions {
  /** Most attempts, the first included. Default 4. */
  readonly attempts?: number;
  /** Longest single attempt, ms. Default 15 000. */
  readonly attemptTimeoutMs?: number;
  /** The first wait's ceiling; each later ceiling doubles. Default 1 000. */
  readonly baseDelayMs?: number;
  /** Ceiling of every wait without Retry-After. Default 8 000. */
  readonly maxDelayMs?: number;
  /** Longest Retry-After waited out, ms; a longer one ends the retries. Default 10 000. */
  readonly maxRetryAfterMs?: number;
  /** Total time for all attempts and waits, from the first attempt. Default 60 000. */
  readonly budgetMs?: number;
  /** An absolute end (on the `now` clock) shared with the rest of the command; the earlier end applies. */
  readonly deadlineAt?: number | undefined;
  /** Names the request (a URL) in the error of an attempt abandoned by the hard cut. */
  readonly label?: string;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** In [0, 1). Default Math.random. */
  readonly random?: () => number;
}

const seconds = (ms: number): string => (ms / 1000).toFixed(1);

/**
 * One attempt: `timeoutMs` is its time limit, which it should enforce itself; `signal` aborts when it
 * is abandoned (see the hard cut above), and should end its request.
 */
export type HttpAttemptFn<T> = (timeoutMs: number, signal: AbortSignal) => Promise<HttpAttempt<T>>;

/** Runs one attempt; abandons it (aborting its signal) when it has not ended {@link ATTEMPT_CUT_SLACK_MS} after `timeoutMs`. */
function cutAttempt<T>(attempt: HttpAttemptFn<T>, timeoutMs: number, label: string | undefined): Promise<HttpAttempt<T>> {
  const abandon = new AbortController();
  let p: Promise<HttpAttempt<T>>;
  try {
    p = attempt(timeoutMs, abandon.signal);
  } catch (err) {
    p = Promise.reject(err);
  }
  return new Promise<HttpAttempt<T>>((resolve, reject) => {
    const timer = setTimeout(() => {
      abandon.abort(new Error('the request ran out of time'));
      resolve({ ok: false, transient: true, error: `${label === undefined ? '' : `${label}: `}no answer within ${seconds(timeoutMs)} s` });
    }, timeoutMs + ATTEMPT_CUT_SLACK_MS);
    p.then(
      (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Runs `attempt` (given its time limit, ms) until it succeeds, gives an answer or the time is up. */
export async function retryHttp<T>(attempt: HttpAttemptFn<T>, opts: HttpRetryOptions = {}): Promise<HttpOutcome<T>> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const attemptTimeoutMs = opts.attemptTimeoutMs ?? 15_000;
  const base = opts.baseDelayMs ?? 1_000;
  const max = opts.maxDelayMs ?? 8_000;
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? 10_000;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const started = now();
  const budgetEnd = started + (opts.budgetMs ?? 60_000);
  const end = Math.min(budgetEnd, opts.deadlineAt ?? Number.POSITIVE_INFINITY);
  const tally = (n: number): string => `${n} attempt${n === 1 ? '' : 's'} in ${seconds(now() - started)} s`;
  // Stopped for time: by the command's deadline (out of time, see the module comment), or by this
  // request's own budget (a host that did not answer for that long: a failure).
  const timeUp = (attempts: number, error: string): HttpOutcome<T> =>
    opts.deadlineAt !== undefined && opts.deadlineAt <= budgetEnd ? { ok: false, attempts, error, outOfTime: true, unavailable: true } : { ok: false, attempts, error, unavailable: true };

  let last = 'not attempted: no time left before the deadline';
  for (let n = 1; ; n++) {
    const left = end - now();
    // Only the first attempt can find no time left: a wait that would reach the end is not started.
    // A late sleep can still overshoot it.
    if (left <= 0) return timeUp(n - 1, n === 1 ? last : `${last}; out of time after ${tally(n - 1)}`);
    let r: HttpAttempt<T>;
    try {
      r = await cutAttempt(attempt, Math.min(attemptTimeoutMs, left), opts.label);
    } catch (err) {
      // Attempts classify their own failures; anything thrown is a bug or an answer, not transit.
      r = { ok: false, transient: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (r.ok) return { ok: true, value: r.value, attempts: n };
    last = r.error;
    if (!r.transient) return { ok: false, attempts: n, error: n === 1 ? r.error : `${r.error}; after ${tally(n)}` };
    if (n >= attempts) return { ok: false, attempts: n, error: `${r.error}; gave up after ${tally(n)}`, unavailable: true };
    let delayMs: number;
    if (r.retryAfterMs !== undefined) {
      if (r.retryAfterMs > maxRetryAfterMs) return { ok: false, attempts: n, error: `${r.error}; the server asks to wait ${Math.max(1, Math.ceil(r.retryAfterMs / 1000))} s: run again then`, unavailable: true };
      delayMs = r.retryAfterMs;
    } else {
      const ceiling = Math.min(max, base * 2 ** (n - 1));
      delayMs = Math.floor(ceiling / 2 + (random() * ceiling) / 2);
    }
    if (now() + delayMs >= end) return timeUp(n, `${r.error}; out of time after ${tally(n)}`);
    await sleep(delayMs);
  }
}

/** Whether a thrown fetch error is its AbortSignal.timeout firing (a DOMException `TimeoutError`). */
function isTimeout(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  const causeName = (err as { cause?: { name?: unknown } } | null)?.cause?.name;
  return name === 'TimeoutError' || causeName === 'TimeoutError';
}

/**
 * A thrown `fetch` error as text. Node's fetch throws `TypeError: fetch failed` and keeps the reason
 * (`getaddrinfo ENOTFOUND <host>`, `connect ECONNREFUSED <addr>`) in `cause`, so the cause is named.
 */
export function fetchErrorText(err: unknown, timeoutMs: number): string {
  if (isTimeout(err)) return `no answer within ${seconds(timeoutMs)} s`;
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err.cause as { message?: unknown; code?: unknown } | undefined) : undefined;
  const why = typeof cause?.message === 'string' && cause.message !== '' ? cause.message : typeof cause?.code === 'string' ? cause.code : null;
  return why === null || message.includes(why) ? message : `${message} (${why})`;
}
