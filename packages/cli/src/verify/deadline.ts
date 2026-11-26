/**
 * The hard end of `verify demo` and `verify agents`. Every read, fetch and wait of these commands
 * ends at the command's deadline by itself and says why (registry's retryRead, httpRetry.ts). This is
 * the backstop for whatever does not: a step still pending {@link DEADLINE_GRACE_MS} after the
 * deadline is abandoned, so the command reports and exits whatever is stuck. It also names what a
 * read or request that ran out of time throws, so that its item is reported "not checked" (pool.ts)
 * rather than failed. Browser-safe (timers only).
 */
import { CliError } from '../errors.js';

/** How long after the deadline a step still pending is abandoned, ms. */
export const DEADLINE_GRACE_MS = 1_000;

/**
 * Settles like `p`, or rejects with `late()` once the `now` clock reaches `at` with `p` still
 * pending. The timer reads `now` again when it fires, so it follows the clock the command measures
 * itself with (a test's clock that has not moved does not cut), and never rejects before `p`'s own
 * pending reactions have run.
 */
export function settleBy<T>(p: Promise<T>, at: number, now: () => number, late: () => unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = (): void => {
      const left = at - now();
      if (left <= 0) reject(late());
      else timer = setTimeout(check, left);
    };
    timer = setTimeout(check, Math.max(0, at - now()));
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

/**
 * A card fetch or check-badge request the command's deadline cut (httpRetry.ts `outOfTime`), thrown
 * by the check that needed it: nothing was answered, so its item is "not checked", not failed.
 */
export class OutOfTimeError extends CliError {
  readonly outOfTime = true;

  constructor(message: string) {
    super('timeout', message);
  }
}

/**
 * Whether `err` is a read or request that ran out of time: an {@link OutOfTimeError}, registry's
 * ReadRetryExhaustedError (`outOfTime`), or the CLI's `node_unavailable` that wraps it as its cause.
 * Such an item was not checked; nothing it read disproved anything. (Duck-typed: registry's error
 * class lives in its Node entry, and this module stays browser-safe.)
 */
export function ranOutOfTime(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 3 && typeof e === 'object' && e !== null; depth++) {
    if ((e as { outOfTime?: unknown }).outOfTime === true) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}
