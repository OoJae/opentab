/**
 * Push alerts (`ALERT_WEBHOOK`): one short message when an endpoint goes down (after its retry, so
 * one dropped connection alerts nobody), when it comes back, and when the monitor cannot store its
 * rounds. The body follows the URL's shape:
 *
 * - `https://discord.com/api/webhooks/…` (or discordapp.com): JSON `{ "content": text }`;
 * - `https://hooks.slack.com/…`: JSON `{ "text": text }`;
 * - any other https URL: an ntfy-compatible plain-text body (`https://ntfy.sh/<topic>`, a
 *   self-hosted ntfy, or anything that takes a text POST), with ntfy's `Title`, `Priority` and `Tags`
 *   headers.
 *
 * Sending never blocks a probe round: `notify` only queues. Messages are rate-limited: the first
 * goes out at once, then at most one per `minIntervalMs` (default 5 minutes), each carrying every
 * event queued since the last one, so nothing is dropped during a flapping outage. A POST has 10 s.
 * The URL is the credential (an ntfy topic, a Discord or Slack token): it is never logged, and a
 * failed POST is logged with its status or error name only.
 */
import type { Logger } from '@opentab/agent-kit';

export type WebhookKind = 'ntfy' | 'discord' | 'slack';

/** The shape of a webhook URL, or null when it is not an https URL. */
export function webhookKind(url: string): WebhookKind | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return null;
  const host = u.hostname.toLowerCase();
  if ((host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) && u.pathname.startsWith('/api/webhooks/')) return 'discord';
  if (host === 'hooks.slack.com') return 'slack';
  return 'ntfy';
}

/** What happened, for one message line. */
export type AlertEvent =
  | { readonly kind: 'down'; readonly host: string; readonly at: string; readonly problems: readonly string[] }
  | { readonly kind: 'up'; readonly host: string; readonly at: string; readonly downSince: string | null }
  | { readonly kind: 'store-failing'; readonly at: string; readonly error: string }
  | { readonly kind: 'store-ok'; readonly at: string };

const MAX_TEXT = 1_800;
const MAX_LINES = 20;
const minutes = (from: string | null, to: string): string | null => {
  if (from === null) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? `${Math.round(ms / 60_000)} min` : null;
};

/** One line per event. */
export function eventLine(e: AlertEvent): string {
  switch (e.kind) {
    case 'down':
      return `DOWN ${e.host} at ${e.at}: ${e.problems.slice(0, 2).join('; ').slice(0, 200) || 'no answer'}`;
    case 'up': {
      const lasted = minutes(e.downSince, e.at);
      return `UP ${e.host} again at ${e.at}${lasted === null ? '' : ` (down about ${lasted})`}`;
    }
    case 'store-failing':
      return `The uptime monitor cannot store its rounds (since ${e.at}): ${e.error.slice(0, 200)}`;
    case 'store-ok':
      return `The uptime monitor stores its rounds again (${e.at})`;
  }
}

/** The text of one message: at most {@link MAX_LINES} lines and about 1,800 characters. */
export function messageText(events: readonly AlertEvent[]): string {
  const lines = events.slice(0, MAX_LINES).map(eventLine);
  if (events.length > MAX_LINES) lines.push(`and ${events.length - MAX_LINES} more`);
  const text = lines.join('\n');
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1)}…`;
}

/** The request for one message to a webhook of `kind`. */
export function webhookRequest(kind: WebhookKind, events: readonly AlertEvent[]): { readonly headers: Record<string, string>; readonly body: string } {
  const text = messageText(events);
  if (kind === 'discord') return { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }) };
  // Slack reads <…> as links and mentions (<!channel>): escape what an endpoint's answer put in.
  if (kind === 'slack') return { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') }) };
  const bad = events.some((e) => e.kind === 'down' || e.kind === 'store-failing');
  return {
    headers: { 'content-type': 'text/plain; charset=utf-8', Title: 'OpenTab uptime', Priority: bad ? 'high' : 'default', Tags: bad ? 'warning' : 'white_check_mark' },
    body: text,
  };
}

export interface AlerterOptions {
  readonly url: string;
  readonly log: Logger;
  /** Default 300,000 (5 minutes). */
  readonly minIntervalMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

export interface Alerter {
  readonly kind: WebhookKind;
  /** Queues events; returns at once. */
  notify(events: readonly AlertEvent[]): void;
  /** Messages sent, and POSTs that failed. */
  stats(): { readonly sent: number; readonly failed: number; readonly queued: number };
  /** Sends what is queued now (at most one more message) and stops. */
  stop(): Promise<void>;
}

const POST_TIMEOUT_MS = 10_000;

/** An alerter for `url`, which must be an https URL ({@link webhookKind}). */
export function createAlerter(o: AlerterOptions): Alerter {
  const kind = webhookKind(o.url);
  if (kind === null) throw new Error('ALERT_WEBHOOK must be an https URL without credentials in it');
  const minInterval = o.minIntervalMs ?? 300_000;
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const later = o.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
  const cancel = o.clearTimeout ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
  let queue: AlertEvent[] = [];
  let lastSent = Number.NEGATIVE_INFINITY;
  let timer: unknown = null;
  let sending: Promise<void> = Promise.resolve();
  let sent = 0;
  let failed = 0;
  let stopped = false;

  const post = async (events: readonly AlertEvent[]): Promise<void> => {
    const req = webhookRequest(kind, events);
    try {
      const res = await f(o.url, { method: 'POST', headers: req.headers, body: req.body, redirect: 'error', signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) sent++;
      else {
        failed++;
        o.log('warn', 'alert not delivered', { kind, status: res.status, events: events.length });
      }
    } catch (e) {
      failed++;
      o.log('warn', 'alert not delivered', { kind, error: e instanceof Error ? e.name : 'error', events: events.length });
    }
  };
  const flush = (): void => {
    timer = null;
    if (queue.length === 0) return;
    const events = queue;
    queue = [];
    lastSent = now();
    sending = sending.then(() => post(events));
  };
  const schedule = (): void => {
    if (timer !== null || queue.length === 0) return;
    const wait = lastSent + minInterval - now();
    if (wait <= 0) flush();
    else timer = later(flush, wait);
  };
  return {
    kind,
    notify(events) {
      if (stopped || events.length === 0) return;
      queue.push(...events);
      schedule();
    },
    stats: () => ({ sent, failed, queued: queue.length }),
    async stop() {
      stopped = true;
      if (timer !== null) cancel(timer);
      flush();
      await sending;
    },
  };
}
