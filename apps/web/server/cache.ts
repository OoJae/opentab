/**
 * The cache behind the server's reads for the pages (`/agents.json`, `/catalogs.json`): one refresh
 * at a time; a complete answer is reused for `freshMs`, one with a failed read for `retryMs`; after
 * that the last answer is still served while the next refresh runs, so a request waits only for the
 * first one. A refresh that throws leaves the last answer in place; with none, the request that
 * waited for it fails.
 */

export interface CachedReadsOptions<T> {
  readonly now: () => number;
  readonly freshMs: number;
  readonly retryMs: number;
  /** True when nothing in the answer failed: it is then reused for `freshMs`. */
  readonly isComplete: (value: T) => boolean;
  /** Called after each refresh (a log line). */
  readonly onRefresh?: ((value: T, ms: number) => void) | undefined;
}

export function cachedReads<T>(load: () => Promise<T>, opts: CachedReadsOptions<T>): () => Promise<T> {
  let last: { readonly value: T; readonly at: number } | null = null;
  let running: Promise<T> | null = null;
  const refresh = (): Promise<T> => {
    if (running === null) {
      const started = opts.now();
      running = load()
        .then((value) => {
          last = { value, at: opts.now() };
          opts.onRefresh?.(value, opts.now() - started);
          return value;
        })
        .finally(() => {
          running = null;
        });
    }
    return running;
  };
  return async () => {
    if (last === null) return refresh();
    const ttl = opts.isComplete(last.value) ? opts.freshMs : opts.retryMs;
    // A failed refresh in the background keeps the last answer; the next request tries again.
    if (opts.now() - last.at >= ttl) refresh().catch(() => undefined);
    return last.value;
  };
}
