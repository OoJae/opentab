/**
 * `opentab watch --owner <account> [--notify <url>] [--json]`: follows the indexer's event stream
 * (`GET /v1/events`) and prints each bureau event of the owner's lines as one line with its
 * CCDExplorer link: lines opened and closed, tabs opened, settled (on time or late) and closed,
 * defaults reported and cured, flags cleared. With `--notify`, each is also pushed (notify.ts).
 *
 * - The owner's lines come from the indexer's `LineOpened` events (`GET /v1/bureau/events`, every
 *   page), each line's status and open tabs from `GET /v1/bureau/lines/:id`, and each open tab from
 *   `GET /v1/bureau/tabs/:id`. A line or tab opened later is followed from its event, which names
 *   the owner. A `FlagCleared` names only a standing key: it is the owner's when one of the owner's
 *   lines has that key.
 * - The stream starts before the lines are read, and what arrives meanwhile is printed after the
 *   summary, so nothing falls between the two. A dropped stream is opened again with backoff (1 s
 *   doubling to 30 s, or the server's `retry:`), resuming after the last event seen; when the
 *   indexer cannot replay that far (`resync`), the lines are read again.
 * - Ctrl-C (SIGINT) or SIGTERM ends it with exit code 0. Problems go to stderr; with `--json`,
 *   stdout carries one JSON object per line.
 *
 * Nothing here signs or sends a transaction; the indexer is read, not trusted: each line links the
 * transaction on CCDExplorer.
 */
import { parseArgs } from 'node:util';
import type { BureauEvent, IndexerClient as IndexerClientType, IndexerStreamEvent, LineRecord } from '@opentab/indexer-client';
import { cliConfig } from '../config.js';
import { CliError } from '../errors.js';
import type { CliIo } from '../io.js';
import { PUBLIC_INDEXER_URL } from '../live.js';
import { createNotifier, type Notification, type Notifier } from '../notify.js';
import { printable } from '../report.js';

export const WATCH_USAGE = `usage: opentab watch --owner <account> [--notify <url>] [--json]

  Follows the indexer's event stream and prints each event of the owner's lines and tabs (lines
  opened and closed, tabs opened, settled on time or late, and closed, defaults reported and cured,
  flags cleared) as one line with its CCDExplorer link, until Ctrl-C.

  --owner <account>   the line owner's account
  --notify <url>      also push each event: an ntfy topic (https://ntfy.sh/<topic>) gets a titled
                      notification with a "Freeze this agent" button for an open line; any other
                      https URL gets a JSON POST
  --json              one JSON object per line on stdout

  The indexer is OPENTAB_INDEXER_URL, else ${PUBLIC_INDEXER_URL}; the close page is on
  OPENTAB_PUBLIC_BASE_URL, else https://app.useopentab.com.
`;

const EXPLORER_TX = 'https://ccdexplorer.io/testnet/transaction/';
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
/** Pages of LineOpened events read at most (500 events each). */
const MAX_LINE_PAGES = 200;
/** Open tabs read per line at startup at most. */
const MAX_TABS_SHOWN = 32;

export interface WatchOptions {
  /** Ends the watch (default: SIGINT or SIGTERM of this process). */
  readonly signal?: AbortSignal;
  /** First reconnect delay, ms (default 1 000; doubles up to `maxRetryMs`). */
  readonly initialRetryMs?: number;
  /** Default 30 000. */
  readonly maxRetryMs?: number;
}

/** microCCD as CCD, trailing zeros trimmed. */
export function formatCcd(micro: bigint | string): string {
  const m = BigInt(micro);
  const frac = (m % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${m / 1_000_000n}${frac === '' ? '' : `.${frac}`} CCD`;
}

export function explorerTxUrl(hash: string): string {
  return `${EXPLORER_TX}${hash}`;
}

/** The web page that closes line `lineId`. */
export function closePageUrl(webUrl: string, lineId: string): string {
  return `${webUrl.replace(/\/+$/, '')}/close/${lineId}`;
}

interface LineState {
  status: 'Active' | 'Closed';
  standingKey: string | null;
}

/** One event as the watch shows it. */
export interface WatchLine {
  readonly kind: string;
  readonly at: string;
  readonly txHash: string;
  readonly lineId: string | null;
  readonly tabId: string | null;
  readonly text: string;
  /** For --notify. */
  readonly title: string;
  readonly priority: Notification['priority'];
  readonly tags: string;
}

const id = (v: string | null | undefined): string | null => (v !== null && v !== undefined && /^(0|[1-9][0-9]{0,19})$/.test(v) ? v : null);
const amount = (v: string | null | undefined): string => (v !== null && v !== undefined && /^(0|[1-9][0-9]{0,30})$/.test(v) ? formatCcd(v) : 'an unknown amount');
const shortKey = (k: string): string => (k.length > 16 ? `${k.slice(0, 8)}…${k.slice(-6)}` : k);

/**
 * The owner's lines and what the stream says about them: which events are the owner's, and how
 * each reads. Pure apart from its own state, so it is tested without a network.
 */
export class OwnerEvents {
  readonly owner: string;
  readonly lines = new Map<string, LineState>();
  /** FlagCleared names only the standing key; DefaultCured in the same transaction means a review resolved it. */
  readonly #cured = new Map<string, string>();

  constructor(owner: string) {
    this.owner = owner;
  }

  /** Records a line read from the indexer. */
  addLine(lineId: string, status: 'Active' | 'Closed', standingKey: string | null): void {
    this.lines.set(lineId, { status, standingKey });
  }

  #ownsKey(key: string): boolean {
    for (const l of this.lines.values()) if (l.standingKey === key) return true;
    return key === this.owner;
  }

  /** The event as a watch line, or null when it is not the owner's (or not a kind the watch shows). */
  describe(e: BureauEvent): WatchLine | null {
    const d = e.data;
    const lineId = id(d['lineId']);
    const tabId = id(d['tabId']);
    const mine = d['owner'] === this.owner;
    const line = lineId === null ? '' : `line ${lineId}`;
    const tab = tabId === null ? 'a tab' : `tab ${tabId}${lineId === null ? '' : ` (line ${lineId})`}`;
    const base = { kind: e.kind, at: e.at, txHash: e.txHash, lineId, tabId };
    switch (e.kind) {
      case 'LineOpened': {
        if (!mine || lineId === null) return null;
        this.addLine(lineId, 'Active', d['standingKey'] ?? null);
        const agent = id(d['buyerToken']);
        return {
          ...base,
          text: `${line} opened${agent === null ? '' : ` for agent #${agent}`}: limit ${amount(d['lineLimit'])}`,
          title: `OpenTab: line ${lineId} opened`,
          priority: 'default',
          tags: 'credit_card',
        };
      }
      case 'LineClosed': {
        if (!mine || lineId === null) return null;
        const known = this.lines.get(lineId);
        this.addLine(lineId, 'Closed', known?.standingKey ?? d['standingKey'] ?? null);
        return {
          ...base,
          text: `${line} closed: no new spending on it; its open tabs still settle what was used`,
          title: `OpenTab: line ${lineId} closed`,
          priority: 'high',
          tags: 'lock',
        };
      }
      case 'TabOpened':
        if (!mine) return null;
        // A tab opens only on an Active line.
        if (lineId !== null && !this.lines.has(lineId)) this.addLine(lineId, 'Active', null);
        return {
          ...base,
          text: `${tab} opened with seller #${id(d['sellerToken']) ?? '?'}: limit ${amount(d['limit'])}`,
          title: `OpenTab: tab ${tabId ?? ''} opened on line ${lineId ?? ''}`.replace(/ +/g, ' ').trim(),
          priority: 'default',
          tags: 'receipt',
        };
      case 'TabSettled': {
        if (!mine) return null;
        const onTime = d['onTime'] === 'true';
        const calls = id(d['calls']);
        const acked = d['acked'] === 'false' ? ', not acknowledged by the seller' : '';
        return {
          ...base,
          text: `${tab} settled cycle ${id(d['cycle']) ?? '?'} ${onTime ? 'on time' : 'LATE'}: ${amount(d['amountMicroCcd'])} to the seller${calls === null ? '' : `, ${calls} calls`}${acked}`,
          title: `OpenTab: tab ${tabId ?? ''} settled ${onTime ? 'on time' : 'late'}`,
          priority: onTime ? 'default' : 'high',
          tags: onTime ? 'white_check_mark' : 'hourglass',
        };
      }
      case 'TabClosed':
        if (!mine) return null;
        return { ...base, text: `${tab} closed`, title: `OpenTab: tab ${tabId ?? ''} closed`, priority: 'default', tags: 'lock' };
      case 'DefaultReported':
        if (!mine) return null;
        return {
          ...base,
          text: `${tab} reported in DEFAULT for cycle ${id(d['cycle']) ?? '?'}: sellers that read the bureau refuse this owner while flagged`,
          title: `OpenTab: tab ${tabId ?? ''} reported in default`,
          priority: 'max',
          tags: 'rotating_light',
        };
      case 'DefaultCured':
        if (!mine) return null;
        this.#remember(e.txHash, tabId ?? '');
        return { ...base, text: `${tab}: default cured`, title: `OpenTab: tab ${tabId ?? ''} default cured`, priority: 'default', tags: 'white_check_mark' };
      case 'FlagCleared': {
        const key = d['standingKey'];
        if (key === null || key === undefined || !this.#ownsKey(key)) return null;
        const reviewed = this.#cured.get(e.txHash);
        return {
          ...base,
          text:
            reviewed === undefined
              ? `flag cleared on standing key ${shortKey(key)} after a review`
              : `default resolved after a review: the flag on standing key ${shortKey(key)} is cleared`,
          title: 'OpenTab: flag cleared',
          priority: 'default',
          tags: 'white_check_mark',
        };
      }
      case 'CapStepped':
        if (!mine) return null;
        return { ...base, text: `${line}: standing stepped up the ladder (k = ${id(d['k']) ?? '?'})`, title: `OpenTab: line ${lineId ?? ''} stepped up`, priority: 'default', tags: 'chart_with_upwards_trend' };
      default:
        return null;
    }
  }

  #remember(txHash: string, tabId: string): void {
    this.#cured.set(txHash, tabId);
    if (this.#cured.size > 256) {
      const oldest = this.#cured.keys().next().value;
      if (oldest !== undefined) this.#cured.delete(oldest);
    }
  }

  /** The close page link for an event's line, while the line is open. */
  closeUrl(webUrl: string, lineId: string | null): string | null {
    if (lineId === null) return null;
    return this.lines.get(lineId)?.status === 'Active' ? closePageUrl(webUrl, lineId) : null;
  }
}

/** The owner's lines (all pages of LineOpened events), each with its record. */
async function ownerLines(client: IndexerClientType, owner: string): Promise<{ lineId: string; record: LineRecord }[]> {
  const ids: string[] = [];
  let since: string | undefined;
  for (let page = 0; page < MAX_LINE_PAGES; page++) {
    const p = await client.bureauEvents({ kind: 'LineOpened', limit: 500, ...(since === undefined ? {} : { since }) });
    for (const e of p.items) {
      const lineId = id(e.data['lineId']);
      if (e.data['owner'] === owner && lineId !== null && !ids.includes(lineId)) ids.push(lineId);
    }
    if (p.next === null || p.items.length === 0) break;
    since = p.next;
  }
  const out: { lineId: string; record: LineRecord }[] = [];
  for (const lineId of ids) out.push({ lineId, record: await client.line(lineId) });
  return out;
}

/** Runs `opentab watch`; resolves with the exit code. */
export async function runWatch(argv: readonly string[], io: CliIo, opts: WatchOptions = {}): Promise<number> {
  let json = argv.includes('--json');
  const fail = (code: string, message: string): number => {
    io.stderr(json ? `${JSON.stringify({ error: code, message })}\n` : `opentab: ${code}: ${printable(message)}\n`);
    if (code === 'usage' && !json) io.stderr('run `opentab watch --help` for usage\n');
    return code === 'usage' ? 2 : 1;
  };
  let owner: string;
  let notifyUrl: string | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: { owner: { type: 'string' }, notify: { type: 'string' }, json: { type: 'boolean', default: false }, help: { type: 'boolean', default: false } },
      allowPositionals: true,
      strict: true,
    });
    json = values.json;
    if (values.help) {
      io.stdout(WATCH_USAGE);
      return 0;
    }
    if (positionals.length > 0) throw new CliError('usage', 'watch takes options only');
    if (values.owner === undefined) throw new CliError('usage', '--owner is required');
    if (!ACCOUNT_RE.test(values.owner)) throw new CliError('usage', '--owner is not an account address');
    const { accountAddressFromBase58 } = await import('@opentab/codec');
    try {
      accountAddressFromBase58(values.owner);
    } catch {
      throw new CliError('usage', '--owner is not an account address');
    }
    owner = values.owner;
    notifyUrl = values.notify;
  } catch (e) {
    const code = e instanceof CliError ? e.code : (e as { code?: unknown })?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'usage' : 'error';
    return fail(code === 'usage' || e instanceof CliError ? code : 'usage', e instanceof Error ? e.message : String(e));
  }

  const note = (line: string): void => io.stderr(`opentab watch: ${printable(line)}\n`);
  let indexerUrl: string;
  let webUrl: string;
  let notifier: Notifier | null = null;
  try {
    const config = cliConfig(io.env);
    indexerUrl = config.indexerUrl ?? PUBLIC_INDEXER_URL;
    webUrl = config.webUrl;
    if (notifyUrl !== undefined) notifier = createNotifier({ url: notifyUrl, fetch: io.fetch, log: note });
  } catch (e) {
    return fail(e instanceof CliError ? e.code : 'error', e instanceof Error ? e.message : String(e));
  }

  const { IndexerClient, subscribeIndexerEvents } = await import('@opentab/indexer-client');
  const fetchNoRedirect = (input: string, init?: RequestInit): Promise<Response> => io.fetch(input, { ...init, redirect: 'error' });
  const client = new IndexerClient({ baseUrl: indexerUrl, fetch: fetchNoRedirect, timeoutMs: 20_000 });

  let signal = opts.signal;
  let release = (): void => undefined;
  if (signal === undefined) {
    const ac = new AbortController();
    const stop = (): void => ac.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    release = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    };
    signal = ac.signal;
  }

  const events = new OwnerEvents(owner);
  const out = (value: unknown, text: string): void => io.stdout(json ? `${JSON.stringify(value)}\n` : `${text}\n`);
  const emit = (e: BureauEvent): void => {
    const w = events.describe(e);
    if (w === null) return;
    const closeUrl = events.closeUrl(webUrl, w.lineId);
    const explorer = explorerTxUrl(w.txHash);
    out(
      { type: 'event', kind: w.kind, at: w.at, txHash: w.txHash, explorer, lineId: w.lineId, tabId: w.tabId, text: w.text, closeUrl },
      `${w.at.replace(/\.\d+Z$/, 'Z')}  ${printable(w.text)}  ${explorer}`,
    );
    notifier?.send({
      title: w.title,
      text: `${w.text}\n${explorer}${closeUrl === null ? '' : `\nTo stop all spending on line ${w.lineId}, close it: ${closeUrl}`}`,
      priority: w.priority,
      tags: w.tags,
      click: explorer,
      closeUrl,
      fields: { kind: w.kind, at: w.at, owner, lineId: w.lineId, tabId: w.tabId, txHash: w.txHash, explorerUrl: explorer },
    });
  };

  // The stream first, so nothing falls between the lines read and the events that follow.
  let ready = false;
  const held: BureauEvent[] = [];
  let resolving: Promise<void> | null = null;
  const resolve = async (first: boolean): Promise<void> => {
    const lines = await ownerLines(client, owner);
    const summary: unknown[] = [];
    const text: string[] = [];
    for (const { lineId, record } of lines) {
      const v = record.view;
      events.addLine(lineId, v.status, v.standingKey);
      const tabs: unknown[] = [];
      const tabText: string[] = [];
      for (const tabId of v.openTabs.slice(0, MAX_TABS_SHOWN)) {
        try {
          const t = (await client.tab(tabId)).view;
          tabs.push({ tabId, status: t.status, sellerToken: t.sellerToken, limitMicroCcd: t.limit, settledMicroCcd: t.settledTotal, reportedMicroCcd: t.reportedTotal });
          tabText.push(
            `  tab ${tabId}: ${t.status}, seller #${t.sellerToken}, ${formatCcd(t.settledTotal)} settled, may still owe up to ${formatCcd(t.limit)}${t.status === 'Defaulted' ? ` (${formatCcd(t.reportedTotal)} reported in default)` : ''}${t.closeRequestedAt === null ? '' : ', closing'}`,
          );
        } catch (e) {
          tabText.push(`  tab ${tabId}: not read (${e instanceof Error ? e.message : String(e)})`);
        }
      }
      if (v.openTabs.length > MAX_TABS_SHOWN) tabText.push(`  and ${v.openTabs.length - MAX_TABS_SHOWN} more open tabs`);
      const closeUrl = v.status === 'Active' ? closePageUrl(webUrl, lineId) : null;
      summary.push({ lineId, status: v.status, buyerToken: v.buyerToken, lineLimitMicroCcd: v.lineLimit, openTabs: tabs, closeUrl });
      text.push(`line ${lineId}: ${v.status}, agent #${v.buyerToken}, limit ${formatCcd(v.lineLimit)}, ${v.openTabs.length} open tab${v.openTabs.length === 1 ? '' : 's'}${closeUrl === null ? '' : `; close it: ${closeUrl}`}`, ...tabText);
    }
    out(
      { type: first ? 'watching' : 'lines', owner, indexer: client.baseUrl, lines: summary },
      [first ? `Watching ${lines.length} line${lines.length === 1 ? '' : 's'} of ${owner} on ${client.baseUrl} (Ctrl-C to stop)` : `Lines of ${owner} read again:`, ...text].join('\n'),
    );
  };

  const sub = subscribeIndexerEvents({
    baseUrl: client.baseUrl,
    fetch: fetchNoRedirect,
    signal,
    initialRetryMs: opts.initialRetryMs ?? 1_000,
    maxRetryMs: opts.maxRetryMs ?? 30_000,
    onError: (e) => note(`event stream: ${e.message}; connecting again`),
    onEvent: (e: IndexerStreamEvent) => {
      if (e.type === 'resync') {
        note(`the indexer cannot replay what was missed (${e.data.reason}); reading the lines again`);
        resolving ??= resolve(false)
          .catch((err: unknown) => note(`reading the lines failed: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => {
            resolving = null;
          });
        return;
      }
      if (e.type !== 'bureau') return;
      if (ready) emit(e.data);
      else held.push(e.data);
    },
  });

  try {
    try {
      await resolve(true);
    } catch (e) {
      sub.close();
      await sub.done;
      const msg = e instanceof Error ? e.message : String(e);
      return fail('indexer_error', `could not read the owner's lines from ${client.baseUrl}: ${msg}`);
    }
    ready = true;
    for (const e of held.splice(0)) emit(e);
    await sub.done;
    await resolving;
    if (notifier !== null) await notifier.idle();
    note('stopped');
    return 0;
  } finally {
    release();
  }
}
