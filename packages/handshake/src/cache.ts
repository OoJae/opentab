/** Small time-bounded memoisation with single-flight loading. Failures are never cached. */

/**
 * Memoises an async loader for `ttlMs`. Concurrent callers share one in-flight load. `ttlMs <= 0`
 * disables caching but still shares the in-flight load.
 */
export function memoize<T>(load: () => Promise<T>, ttlMs: number, now: () => number = Date.now): () => Promise<T> {
  let cached: { value: T; at: number } | undefined;
  let inflight: Promise<T> | undefined;
  return () => {
    if (cached !== undefined && now() - cached.at < ttlMs) return Promise.resolve(cached.value);
    if (inflight !== undefined) return inflight;
    const p = load().then(
      (value) => {
        cached = { value, at: now() };
        inflight = undefined;
        return value;
      },
      (e: unknown) => {
        inflight = undefined;
        throw e;
      },
    );
    inflight = p;
    return p;
  };
}

/** Like {@link memoize}, keyed, with at most `maxKeys` entries (least recently used dropped first). */
export function memoizeByKey<K, T>(
  load: (key: K) => Promise<T>,
  keyOf: (key: K) => string,
  ttlMs: number,
  maxKeys: number,
  now: () => number = Date.now,
): (key: K) => Promise<T> {
  const entries = new Map<string, () => Promise<T>>();
  return (key: K) => {
    const k = keyOf(key);
    let entry = entries.get(k);
    if (entry === undefined) {
      entry = memoize(() => load(key), ttlMs, now);
      if (entries.size >= maxKeys) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
    } else {
      entries.delete(k);
    }
    entries.set(k, entry);
    return entry();
  };
}
