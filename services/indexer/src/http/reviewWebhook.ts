/**
 * The optional review webhook (`REVIEW_WEBHOOK_URL`): one POST for each newly stored review
 * request, so the operator hears of it without polling the table (docs/runbooks/review.md). The
 * body names the request by its id and time only, never its standing key, reason or contact:
 *
 * ```json
 * { "type": "review.requested", "reviewId": "<uuid>", "at": "<ISO time>", "text": "…", "content": "…" }
 * ```
 *
 * `text` and `content` repeat the id in one line, so a chat tool's incoming webhook (which reads
 * one of them) shows it as is. The POST is sent in the background with a time limit and is not
 * retried; a failure is logged with its status or error name only. The URL is a secret (chat
 * webhooks carry their token in it), so it is never logged.
 */
import type { Logger } from '../log.js';

export type WebhookFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ReviewWebhookOptions {
  /** Default: global fetch. */
  readonly fetch?: WebhookFetch;
  /** Default 10 s. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** The body sent for `reviewId` at `atMs`. */
export function reviewWebhookBody(reviewId: string, atMs: number): Record<string, string> {
  const line = `OpenTab: new review request ${reviewId}`;
  return { type: 'review.requested', reviewId, at: new Date(atMs).toISOString(), text: line, content: line };
}

/** A notifier for `AppDeps.onReviewStored`: never throws, never waits. */
export function reviewWebhook(url: string, log: Logger, opts: ReviewWebhookOptions = {}): (reviewId: string) => void {
  const send = opts.fetch ?? ((u: string, init: RequestInit) => fetch(u, init));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const now = opts.now ?? Date.now;
  return (reviewId) => {
    void (async () => {
      try {
        const res = await send(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(reviewWebhookBody(reviewId, now())),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.body?.cancel();
        if (!res.ok) log('warn', 'review webhook refused', { reviewId, status: res.status });
      } catch (e) {
        log('warn', 'review webhook failed', { reviewId, error: e instanceof Error ? e.name : 'error' });
      }
    })();
  };
}
