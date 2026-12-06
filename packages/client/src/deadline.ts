/**
 * Deadlines over a whole exchange with a seller: the request and reading its answer to the end. An
 * idle timeout is not enough: a seller that trickles one byte at a time never goes idle. The timer
 * is a plain `setTimeout`, and every wait races it, so a `fetch` that ignores `signal` (a test fake,
 * a wrapper) is bounded too.
 */
import { ClientError } from './errors.js';

export interface Deadline {
  /** Aborts when the deadline passes, or when the caller's own signal aborts. */
  readonly signal: AbortSignal;
  /** Stops the timer (always call it once the exchange is over). */
  clear(): void;
}

/** A deadline `ms` from now; `what` names the exchange in the `seller_timeout` error. */
export function deadline(ms: number, what: string, outer?: AbortSignal | null): Deadline {
  const ctl = new AbortController();
  const timer = setTimeout(() => {
    ctl.abort(new ClientError('seller_timeout', `${what} did not complete within ${ms} ms`, { details: { timeoutMs: ms } }));
  }, ms);
  const signal = outer === undefined || outer === null ? ctl.signal : AbortSignal.any([ctl.signal, outer]);
  return { signal, clear: () => clearTimeout(timer) };
}

/** Why `signal` aborted, as an Error. */
export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new ClientError('aborted', 'the request was aborted');
}

/** `p`, or a rejection with the abort reason as soon as `signal` aborts (whichever comes first). */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
