/**
 * Waits until this agent's pinned card answers at its public URL before a drill command runs.
 *
 * `serve` runs `RUN_ON_START` right after it starts listening, but Railway routes the public domain to
 * a new container only some seconds later (a service with a volume stops the old container first).
 * Meter's tab-gate fetches the buyer's card for the handshake's badge check, so a handshake sent in
 * that gap fails with `503` when the card fetch times out: the 26 Nov 2026 drill's first `run` was
 * refused that way 1.5 s after `lapse` started. Two answers in a row, each the card itself, mean the
 * domain routes here.
 */
export interface OwnCardWait {
  /** `<PUBLIC_BASE_URL>/cards/<CARD_SHA256>.json`. */
  readonly url: string;
  readonly fetch?: typeof fetch;
  /** Give up after this long and let the command run anyway (default 120 s). */
  readonly timeoutMs?: number;
  /** Between attempts (default 3 s). */
  readonly intervalMs?: number;
  /** Each attempt's own limit (default 5 s, the gate's card-fetch limit). */
  readonly attemptMs?: number;
  /** Consecutive answers needed (default 2). */
  readonly needed?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface OwnCardWaitResult {
  readonly ok: boolean;
  readonly attempts: number;
  readonly waitedMs: number;
  /** The last failure, when not ok: an HTTP status or an error name. */
  readonly last: string | null;
}

export async function waitForOwnCard(o: OwnCardWait): Promise<OwnCardWaitResult> {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = o.timeoutMs ?? 120_000;
  const intervalMs = o.intervalMs ?? 3_000;
  const attemptMs = o.attemptMs ?? 5_000;
  const needed = o.needed ?? 2;
  const started = now();
  let attempts = 0;
  let inRow = 0;
  let last: string | null = null;
  for (;;) {
    if (o.signal?.aborted === true) return { ok: false, attempts, waitedMs: now() - started, last: 'aborted' };
    attempts++;
    try {
      const res = await doFetch(o.url, { signal: AbortSignal.timeout(attemptMs), redirect: 'manual', cache: 'no-store' });
      await res.arrayBuffer().catch(() => undefined);
      if (res.status === 200) inRow++;
      else {
        inRow = 0;
        last = `HTTP ${res.status}`;
      }
    } catch (e) {
      inRow = 0;
      last = e instanceof Error ? e.name : 'error';
    }
    if (inRow >= needed) return { ok: true, attempts, waitedMs: now() - started, last: null };
    if (now() - started + intervalMs > timeoutMs) return { ok: false, attempts, waitedMs: now() - started, last };
    await sleep(intervalMs);
  }
}
