/**
 * Whether the public edge in front of an indexer replaces the `X-Real-IP` a client sends. The
 * `railway` client rule (`clientAddress` in @opentab/indexer-client) keys every per-client limit on
 * that header, so it holds only if the edge always sets it itself.
 *
 * The check opens `streams` event streams (`GET /v1/events`, read-only) from this host, each with a
 * different made-up `X-Real-IP` and `X-Forwarded-For`, then closes them all. If the edge replaces
 * the headers, the streams are one client and those beyond `SSE_MAX_PER_CLIENT` (default 5) are
 * refused `429 too_many_streams`: `replaced`. If every stream opens, the made-up values were believed
 * and each stream counted as another client: `believed`. Anything else (a 503, a rate limit, a
 * network error) is `inconclusive`.
 */
export type EdgeVerdict = 'replaced' | 'believed' | 'inconclusive';

export interface EdgeKeyingResult {
  readonly verdict: EdgeVerdict;
  /** Each stream's HTTP status, or 0 when the request failed. */
  readonly statuses: readonly number[];
}

export interface EdgeKeyingOptions {
  /** Streams to open; one more than the indexer's `SSE_MAX_PER_CLIENT`. Default 6. */
  readonly streams?: number;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export async function checkEdgeKeying(base: string, opts: EdgeKeyingOptions = {}): Promise<EdgeKeyingResult> {
  const streams = opts.streams ?? 6;
  const get = opts.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const url = `${base.replace(/\/+$/, '')}/v1/events`;
  const open: Response[] = [];
  const statuses: number[] = [];
  let refusedAsOneClient = false;
  try {
    for (let i = 0; i < streams; i++) {
      // Documentation addresses (RFC 5737), a different pair for each stream.
      const headers = { 'x-real-ip': `192.0.2.${i + 1}`, 'x-forwarded-for': `198.51.100.${i + 1}`, accept: 'text/event-stream' };
      let res: Response;
      try {
        res = await get(url, { headers });
      } catch {
        statuses.push(0);
        continue;
      }
      statuses.push(res.status);
      if (res.status === 200) {
        open.push(res);
        continue;
      }
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      if (res.status === 429 && body?.error === 'too_many_streams') refusedAsOneClient = true;
    }
  } finally {
    await Promise.all(open.map((r) => r.body?.cancel().catch(() => undefined)));
  }
  const verdict: EdgeVerdict = refusedAsOneClient ? 'replaced' : statuses.every((s) => s === 200) ? 'believed' : 'inconclusive';
  return { verdict, statuses };
}
