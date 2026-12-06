/**
 * Push notifications for `opentab watch --notify <url>`, in the format keyd's spend alerts use
 * (packages/keyd/src/alerts.ts): to an ntfy server (`ntfy.sh`, or a host whose name starts with
 * `ntfy.`) the text as the body with ntfy's `Title`, `Priority`, `Tags`, a `Click` link to the
 * transaction and, while the line is open, an `Actions` button "Freeze this agent" that opens the
 * web app's close page; to any other URL a small JSON body.
 *
 * A notification never holds up the watch: `send` only queues the POST (at most
 * {@link MAX_NOTIFY_IN_FLIGHT} at a time, {@link NOTIFY_TIMEOUT_MS} each, no redirects), and a
 * failure is reported to `log` with the URL's host only, because the URL is the credential (an
 * ntfy topic, a webhook token).
 */
import { allowedUrl, NOT_IN_URL } from './config.js';
import { CliError } from './errors.js';

/** How long one POST may take, ms. */
export const NOTIFY_TIMEOUT_MS = 10_000;
/** POSTs in flight at once; a notification beyond them is dropped (and logged). */
export const MAX_NOTIFY_IN_FLIGHT = 8;

/** Whether `host` is an ntfy server: ntfy.sh, or a host whose name starts with `ntfy.`. */
export function isNtfyHost(host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  return h === 'ntfy.sh' || h.startsWith('ntfy.');
}

/** A `--notify` URL: https (http only to this machine), no credentials in it. Returns its host. */
export function notifyHost(url: string): string {
  if (NOT_IN_URL.test(url)) throw new CliError('usage', '--notify holds a space or a control character');
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new CliError('usage', '--notify is not a URL');
  }
  if (!allowedUrl(u)) throw new CliError('usage', '--notify must be https (http only for localhost)');
  if (u.username !== '' || u.password !== '') throw new CliError('usage', '--notify must not carry credentials before the host');
  return u.host;
}

export interface Notification {
  /** ASCII: ntfy carries it in a header. */
  readonly title: string;
  readonly text: string;
  readonly priority: 'default' | 'high' | 'max';
  readonly tags: string;
  /** Opened when the notification is clicked (the transaction on CCDExplorer). */
  readonly click: string | null;
  /** The close page of the line, while it is open: the "Freeze this agent" button. */
  readonly closeUrl: string | null;
  /** The JSON body's fields besides `source`, `title` and `message`. */
  readonly fields: Readonly<Record<string, string | number | boolean | null>>;
}

/** The POST for a notification: ntfy's text and headers, or JSON. */
export function notificationRequest(n: Notification, ntfy: boolean): { headers: Record<string, string>; body: string } {
  if (ntfy) {
    const headers: Record<string, string> = { 'content-type': 'text/plain; charset=utf-8', Title: n.title, Priority: n.priority, Tags: n.tags };
    if (n.click !== null) headers['Click'] = n.click;
    if (n.closeUrl !== null) headers['Actions'] = `view, Freeze this agent, ${n.closeUrl}, clear=true`;
    return { headers, body: n.text };
  }
  return {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'opentab-watch', ...n.fields, title: n.title, message: n.text, closeUrl: n.closeUrl }),
  };
}

export interface Notifier {
  readonly host: string;
  send(n: Notification): void;
  /** Resolves once nothing is in flight. */
  idle(): Promise<void>;
  stats(): { sent: number; failed: number; dropped: number };
}

export function createNotifier(opts: {
  readonly url: string;
  readonly fetch: typeof fetch;
  readonly log: (line: string) => void;
  readonly timeoutMs?: number;
}): Notifier {
  const host = notifyHost(opts.url);
  const ntfy = isNtfyHost(host);
  const inflight = new Set<Promise<void>>();
  let sent = 0;
  let failed = 0;
  let dropped = 0;
  const post = async (n: Notification): Promise<void> => {
    const req = notificationRequest(n, ntfy);
    try {
      const res = await opts.fetch(opts.url, {
        method: 'POST',
        headers: req.headers,
        body: req.body,
        redirect: 'error',
        signal: AbortSignal.timeout(opts.timeoutMs ?? NOTIFY_TIMEOUT_MS),
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) sent++;
      else {
        failed++;
        opts.log(`notification to ${host} not delivered (HTTP ${res.status})`);
      }
    } catch (e) {
      failed++;
      opts.log(`notification to ${host} not delivered (${e instanceof Error ? e.name : 'error'})`);
    }
  };
  return {
    host,
    send(n) {
      if (inflight.size >= MAX_NOTIFY_IN_FLIGHT) {
        dropped++;
        opts.log(`notification to ${host} dropped: ${MAX_NOTIFY_IN_FLIGHT} are in flight`);
        return;
      }
      const p: Promise<void> = post(n).finally(() => inflight.delete(p));
      inflight.add(p);
    },
    async idle() {
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    },
    stats: () => ({ sent, failed, dropped }),
  };
}
