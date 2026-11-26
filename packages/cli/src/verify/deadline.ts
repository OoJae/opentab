/**
 * The hard end of `verify demo` and `verify agents`. Every read, fetch and wait of these commands
 * ends at the command's deadline by itself and says why (registry's retryRead, httpRetry.ts). This is
 * the backstop for whatever does not: a step still pending {@link DEADLINE_GRACE_MS} after the
 * deadline is abandoned, so the command reports and exits whatever is stuck. Browser-safe (timers
 * only).
 */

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
