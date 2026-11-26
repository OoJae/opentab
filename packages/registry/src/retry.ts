/**
 * Retries for read-only node calls that failed in transit. The public testnet node rate-limits
 * (HTTP 429, which gRPC reports as `UNAVAILABLE: Received HTTP status code 429`) and has slow
 * spells (`DEADLINE_EXCEEDED`, often "Waiting for LB pick"). Such a read is asked again after an
 * exponential backoff with jitter, within an attempt limit and a total time budget; an attempt still
 * waiting when the budget runs out is abandoned, and the AbortSignal it was given is aborted, so a
 * read that hands the signal to its transport (grpc.ts's `withCallSignal`) cancels the call instead
 * of leaving it open until the transport's own deadline. The final failure is a
 * {@link ReadRetryExhaustedError} that says how many attempts were made, how long they took and the
 * last error.
 *
 * An answer is never retried: `NOT_FOUND`, `INVALID_ARGUMENT`, a rejected invocation, a wrong
 * genesis, a parse error or any other error is thrown at once, unchanged. Use this for reads only;
 * a transaction is never re-sent from here.
 */

/** gRPC status codes (names, as the web-sdk's transport reports them, and numbers) a retry can fix. */
const TRANSIENT_CODES = new Set<unknown>(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'RESOURCE_EXHAUSTED', 14, 4, 8]);
/** Codes that say nothing about the cause; the message decides. */
const VAGUE_CODES = new Set<unknown>([undefined, null, 'UNKNOWN', 'INTERNAL', 2, 13]);
/** Node.js socket errors. */
const NETWORK_CODES = new Set<unknown>(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH']);
const TRANSIENT_MESSAGE =
  /Received HTTP status code (429|502|503|504)\b|\bUNAVAILABLE\b|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|Deadline exceeded|RST_STREAM|No connection established|Connection dropped|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/i;

/** Whether `e` is a transport failure worth asking again, rather than an answer. */
export function isTransientReadError(e: unknown): boolean {
  if (e instanceof ReadRetryExhaustedError) return false;
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  if (TRANSIENT_CODES.has(code) || NETWORK_CODES.has(code)) return true;
  if (!VAGUE_CODES.has(code)) return false;
  return TRANSIENT_MESSAGE.test(e instanceof Error ? e.message : String(e));
}

export interface ReadRetryInfo {
  readonly label: string;
  /** The attempt that failed (1 = the first). */
  readonly attempt: number;
  /** The wait before the next attempt. */
  readonly delayMs: number;
  readonly error: unknown;
}

export interface ReadRetryOptions {
  /** Names the read in the final error and in `onRetry`. Default `node read`. */
  readonly label?: string;
  /** Most attempts, the first included. Default 6. */
  readonly attempts?: number;
  /** The first wait's ceiling; each later ceiling doubles. Default 500 ms. */
  readonly baseDelayMs?: number;
  /** Ceiling of every wait. Default 8 s. */
  readonly maxDelayMs?: number;
  /** Total time for all attempts and waits, from the first attempt. Default 30 s. */
  readonly budgetMs?: number;
  /** An absolute deadline (on the `now` clock) shared with other reads; the earlier end applies. */
  readonly deadlineAt?: number;
  /** Default {@link isTransientReadError}. */
  readonly isTransient?: (e: unknown) => boolean;
  /** Called before each wait (for a log line). */
  readonly onRetry?: (info: ReadRetryInfo) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** In [0, 1). Default Math.random. */
  readonly random?: () => number;
}

/**
 * For the chain checks a service runs before it starts serving (genesis, a seller's wallet): up to
 * 10 attempts within 2 minutes, waits of 1 s doubling to 15 s, so a rate-limit spell of about a
 * minute is waited out and a dead node still fails the start well inside a platform's health-check
 * window.
 */
export const STARTUP_READ_RETRY = { attempts: 10, baseDelayMs: 1_000, maxDelayMs: 15_000, budgetMs: 120_000 } as const satisfies ReadRetryOptions;

/**
 * {@link retryRead} with {@link STARTUP_READ_RETRY}, for a chain check a service or agent runs
 * before it serves (e.g. `startupRead('testnet genesis check', () => assertTestnet(grpc), log)`).
 * `overrides` adjust the preset (a shorter budget, or a clock in tests).
 */
export function startupRead<T>(label: string, read: () => Promise<T>, onRetry?: (info: ReadRetryInfo) => void, overrides: Omit<ReadRetryOptions, 'label' | 'onRetry'> = {}): Promise<T> {
  return retryRead(read, { ...STARTUP_READ_RETRY, ...overrides, label, ...(onRetry === undefined ? {} : { onRetry }) });
}

/** Fields for a retry log line: the read's label and the node's error text (nothing secret). */
export function retryLogFields(info: ReadRetryInfo): { read: string; attempt: number; delayMs: number; error: string } {
  return { read: info.label, attempt: info.attempt, delayMs: info.delayMs, error: describe(info.error) };
}

function describe(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' && !message.includes(code) ? `${message} (${code})` : message;
}

const seconds = (ms: number): string => (ms / 1000).toFixed(1);

/** A read that kept failing in transit until its attempts or its time ran out. */
export class ReadRetryExhaustedError extends Error {
  override readonly name = 'ReadRetryExhaustedError';
  readonly label: string;
  /** Attempts made (0 when the time was already up). */
  readonly attempts: number;
  readonly elapsedMs: number;
  /** True when the time budget (not the attempt limit) ended it. */
  readonly outOfTime: boolean;

  constructor(r: { label: string; attempts: number; elapsedMs: number; budgetMs: number; outOfTime: boolean; last: unknown; cutInFlight?: boolean }) {
    const tries = `${r.attempts} attempt${r.attempts === 1 ? '' : 's'} in ${seconds(r.elapsedMs)} s`;
    const why = `${r.cutInFlight === true ? '; the last attempt got no answer' : ''}${r.last === undefined ? '' : `; last error: ${describe(r.last)}`}`;
    super(
      r.attempts === 0
        ? `${r.label}: not attempted, no time left`
        : r.outOfTime
          ? `${r.label}: out of time after ${tries} (${+(r.budgetMs / 1000).toFixed(1)} s allowed)${why}`
          : `${r.label}: gave up after ${tries}${why}`,
      r.last === undefined ? undefined : { cause: r.last },
    );
    this.label = r.label;
    this.attempts = r.attempts;
    this.elapsedMs = r.elapsedMs;
    this.outOfTime = r.outOfTime;
  }
}

const OUT_OF_TIME = Symbol('out of time');

/** One attempt of a retried read. `signal` aborts when the attempt is abandoned; a read may ignore it. */
export type RetriedRead<T> = (signal: AbortSignal) => Promise<T>;

/**
 * Runs `read`, rejecting with OUT_OF_TIME after `ms` and aborting the attempt's signal then; a late
 * result of `read` is ignored.
 */
function within<T>(read: RetriedRead<T>, ms: number): Promise<T> {
  const attempt = new AbortController();
  let p: Promise<T>;
  try {
    p = Promise.resolve(read(attempt.signal));
  } catch (e) {
    p = Promise.reject(e);
  }
  if (!Number.isFinite(ms)) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      attempt.abort(new Error('the read ran out of time'));
      reject(OUT_OF_TIME);
    }, ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Runs the read `read`, asking again on transient failures (see the module comment). */
export async function retryRead<T>(read: RetriedRead<T>, opts: ReadRetryOptions = {}): Promise<T> {
  const label = opts.label ?? 'node read';
  const attempts = Math.max(1, opts.attempts ?? 6);
  const base = opts.baseDelayMs ?? 500;
  const max = opts.maxDelayMs ?? 8_000;
  const transient = opts.isTransient ?? isTransientReadError;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  const started = now();
  const end = Math.min(started + (opts.budgetMs ?? 30_000), opts.deadlineAt ?? Number.POSITIVE_INFINITY);
  let last: unknown;
  const exhausted = (made: number, outOfTime: boolean, cutInFlight = false): ReadRetryExhaustedError =>
    new ReadRetryExhaustedError({ label, attempts: made, elapsedMs: now() - started, budgetMs: end - started, outOfTime, last, cutInFlight });

  for (let attempt = 1; ; attempt++) {
    const left = end - now();
    if (left <= 0) throw exhausted(attempt - 1, true);
    try {
      return await within(read, left);
    } catch (e) {
      if (e === OUT_OF_TIME) throw exhausted(attempt, true, true);
      if (!transient(e)) throw e;
      last = e;
      if (attempt >= attempts) throw exhausted(attempt, false);
      const ceiling = Math.min(max, base * 2 ** (attempt - 1));
      const delayMs = Math.floor(ceiling / 2 + (random() * ceiling) / 2);
      if (now() + delayMs >= end) throw exhausted(attempt, true);
      opts.onRetry?.({ label, attempt, delayMs, error: e });
      await sleep(delayMs);
    }
  }
}
