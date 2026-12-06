/**
 * Spend alerts (`KEYD_ALERT_URL`): keyd tells the line's owner when a voucher it signed takes a tab
 * past a share of its limit, or of the buyer's cycle budget, so a person hears of a runaway agent
 * before the caps stop it, with a link to the page that closes the line.
 *
 * - What is measured. The tab's worst-case exposure that is not settled yet (Σ over lanes of
 *   `acked + max_price` of a pending voucher, as `over_tab_limit` counts it, less `settled_total`)
 *   against the tab's limit (`tabLimit` less `settled_total`); and, when the buyer sets a
 *   `cycleBudget`, the cycle's Σ `max_price` against it. `settled_total` comes from the tab
 *   directory's cached `tabOf` read, so before a tab-limit alert is sent the tab is read once more
 *   from the node and the alert is dropped when a settlement brought the share back under the
 *   threshold.
 * - When. A voucher crosses threshold `t` when the share was under `t` before it and is at least
 *   `t` after it. One alert per (tab, cycle, kind, threshold): a voucher that crosses several sends
 *   one alert, for the highest, and marks the lower ones sent too. What was sent is kept in
 *   `alerts.json` beside the policy state, so a restart does not send it again.
 * - How. One POST per alert, at most {@link MAX_ALERTS_IN_FLIGHT} at a time, each with
 *   {@link ALERT_TIMEOUT_MS}. To an ntfy server (`ntfy.sh`, or a host whose name starts with
 *   `ntfy.`): plain text with ntfy's `Title`, `Priority`, `Tags` and an `Actions` button "Freeze
 *   this agent" that opens `<web>/close/<line id>`. To any other https URL: a small JSON body.
 * - Never in the way. The observer runs after the signature is released and only queues the POST;
 *   a slow, failing or refusing endpoint changes nothing for signing. The URL is a capability (an
 *   ntfy topic, a webhook token): only its host is ever logged.
 */
import { readPrivateFile, writeFileAtomic } from './fsutil.js';
import type { VoucherSpend } from './policy/engine.js';
import type { TabDirectory } from './policy/tabs.js';

/** Default thresholds, percent (`KEYD_ALERT_AT`). */
export const DEFAULT_ALERT_THRESHOLDS: readonly number[] = [50, 80, 100];
/** The web app whose close page an alert links when none is configured. */
export const DEFAULT_ALERT_WEB_URL = 'https://app.useopentab.com';
/** How long one POST may take, ms. */
export const ALERT_TIMEOUT_MS = 5_000;
/** POSTs in flight at once; an alert beyond them is dropped (and logged). */
export const MAX_ALERTS_IN_FLIGHT = 8;
/** Sent-alert keys kept in `alerts.json` (the oldest are forgotten first). */
export const MAX_ALERT_KEYS = 4_096;
/** Largest `alerts.json` read at startup. */
const MAX_LEDGER_BYTES = 1024 * 1024;
const LEDGER_FORMAT = 'opentab-keyd-alerts/1';

/** The web page that closes line `lineId`: where an alert's "Freeze this agent" leads. */
export function closeLineUrl(webUrl: string, lineId: bigint): string {
  return `${webUrl.replace(/\/+$/, '')}/close/${lineId}`;
}

export type AlertKind = 'tab-limit' | 'cycle-budget';

/** One alert, as it is sent. */
export interface SpendAlert {
  readonly kind: AlertKind;
  /** The threshold crossed, percent. */
  readonly threshold: number;
  /** The share reached, whole percent (rounded down). */
  readonly percent: number;
  readonly tabId: bigint;
  readonly lineId: bigint | null;
  readonly cycle: number;
  /** The keyd key that signed the voucher. */
  readonly keyName: string;
  /** microCCD: the open exposure (tab-limit) or the cycle's Σ max_price (cycle-budget). */
  readonly used: bigint;
  /** microCCD: what is left of the tab's limit after settlements, or the cycle budget. */
  readonly cap: bigint;
}

/** Called by keyd after each voucher it signs (KeydCoreOptions.alerts). Never throws. */
export interface SpendObserver {
  voucherSigned(spend: VoucherSpend & { readonly keyName: string }): void;
}

/** An https URL without credentials (fetch refuses those), or null. */
export function alertUrlHost(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '') return null;
  return u.host;
}

/** Whether `host` is an ntfy server: ntfy.sh, or a host whose name starts with `ntfy.`. */
export function isNtfyHost(host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  return h === 'ntfy.sh' || h.startsWith('ntfy.');
}

/** Thresholds from `KEYD_ALERT_AT`: comma-separated whole percents 1..100, at most 10; sorted, deduplicated. */
export function parseAlertThresholds(text: string): number[] {
  const parts = text.split(',').map((s) => s.trim());
  if (parts.length > 10 || !parts.every((p) => /^[1-9][0-9]{0,2}$/.test(p) && Number(p) <= 100)) {
    throw new Error('KEYD_ALERT_AT must be comma-separated whole percents from 1 to 100 (at most 10), for example 50,80,100');
  }
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

/** microCCD as CCD with six decimals, trailing zeros trimmed. */
export function formatCcd(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac === '' ? '' : `.${frac}`} CCD`;
}

/** The title and text of an alert (ASCII: ntfy headers carry the title). */
export function alertText(a: SpendAlert, webUrl: string): { title: string; text: string; closeUrl: string | null } {
  const closeUrl = a.lineId === null ? null : closeLineUrl(webUrl, a.lineId);
  const tab = a.lineId === null ? `Tab ${a.tabId}` : `Tab ${a.tabId} (line ${a.lineId})`;
  const what = a.kind === 'tab-limit' ? 'its tab limit' : 'its cycle budget';
  const title = `OpenTab: agent at ${a.percent}% of ${what}`;
  const used =
    a.kind === 'tab-limit'
      ? `${formatCcd(a.used)} of ${formatCcd(a.cap)} committed and not settled yet (${a.percent}%), in cycle ${a.cycle}.`
      : `${formatCcd(a.used)} of its ${formatCcd(a.cap)} cycle budget signed in cycle ${a.cycle} (${a.percent}%).`;
  const stop = a.kind === 'tab-limit' ? 'keyd signs no voucher past the limit.' : 'keyd signs no voucher past the budget in this cycle.';
  const lines = [`${tab}: ${used}`, `Key "${a.keyName}". ${stop}`];
  if (closeUrl !== null) lines.push(`To stop all spending on line ${a.lineId} now, close it: ${closeUrl}`);
  return { title, text: lines.join('\n'), closeUrl };
}

/** The POST for an alert: ntfy's text and headers, or JSON. */
export function alertRequest(a: SpendAlert, opts: { readonly ntfy: boolean; readonly webUrl: string }): { headers: Record<string, string>; body: string } {
  const { title, text, closeUrl } = alertText(a, opts.webUrl);
  if (opts.ntfy) {
    const headers: Record<string, string> = {
      'content-type': 'text/plain; charset=utf-8',
      Title: title,
      Priority: a.threshold >= 100 ? 'max' : a.threshold >= 80 ? 'high' : 'default',
      Tags: a.threshold >= 100 ? 'rotating_light' : 'warning',
    };
    if (closeUrl !== null) headers['Actions'] = `view, Freeze this agent, ${closeUrl}, clear=true`;
    return { headers, body: text };
  }
  return {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      source: 'opentab-keyd',
      kind: a.kind,
      threshold: a.threshold,
      percent: a.percent,
      tabId: a.tabId.toString(),
      lineId: a.lineId?.toString() ?? null,
      cycle: a.cycle,
      key: a.keyName,
      usedMicroCcd: a.used.toString(),
      capMicroCcd: a.cap.toString(),
      title,
      message: text,
      closeUrl,
    }),
  };
}

/**
 * Which alert keys were sent: in memory, and in `file` when given (rewritten whole after each
 * change, one write at a time, never awaited by the caller).
 */
export class AlertLedger {
  readonly #file: string | null;
  readonly #log: (line: string) => void;
  readonly #sent: Set<string>;
  #writing: Promise<void> | null = null;
  #dirty = false;

  private constructor(file: string | null, log: (line: string) => void, sent: Iterable<string>) {
    this.#file = file;
    this.#log = log;
    this.#sent = new Set(sent);
  }

  /** A ledger kept in memory only. */
  static memory(): AlertLedger {
    return new AlertLedger(null, () => undefined, []);
  }

  /** Reads `file` when it exists; an unreadable file is logged and the ledger starts empty. */
  static async open(file: string | null, log: (line: string) => void = () => undefined): Promise<AlertLedger> {
    if (file === null) return new AlertLedger(null, log, []);
    let keys: string[] = [];
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await readPrivateFile(file, MAX_LEDGER_BYTES))) as unknown;
      const sent = (parsed as { format?: unknown; sent?: unknown }).sent;
      if ((parsed as { format?: unknown }).format !== LEDGER_FORMAT || !Array.isArray(sent) || !sent.every((k) => typeof k === 'string' && k.length <= 200)) {
        throw new Error('not an alerts file');
      }
      keys = sent as string[];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log(`keyd alerts: ${file} could not be read (${(err as Error).message}); alerts sent before may be sent again`);
    }
    return new AlertLedger(file, log, keys.slice(-MAX_ALERT_KEYS));
  }

  has(key: string): boolean {
    return this.#sent.has(key);
  }

  add(keys: readonly string[]): void {
    for (const k of keys) {
      this.#sent.delete(k);
      this.#sent.add(k);
    }
    while (this.#sent.size > MAX_ALERT_KEYS) {
      const oldest = this.#sent.values().next().value;
      if (oldest === undefined) break;
      this.#sent.delete(oldest);
    }
    this.#save();
  }

  delete(keys: readonly string[]): void {
    for (const k of keys) this.#sent.delete(k);
    this.#save();
  }

  /** Resolves once the last change is written (tests). */
  async flushed(): Promise<void> {
    while (this.#writing !== null) await this.#writing;
  }

  #save(): void {
    if (this.#file === null) return;
    this.#dirty = true;
    this.#writing ??= this.#write(this.#file);
  }

  async #write(file: string): Promise<void> {
    try {
      while (this.#dirty) {
        this.#dirty = false;
        await writeFileAtomic(file, `${JSON.stringify({ format: LEDGER_FORMAT, sent: [...this.#sent] })}\n`);
      }
    } catch (err) {
      this.#log(`keyd alerts: writing ${file} failed (${(err as Error).message}); alerts sent may be sent again after a restart`);
    } finally {
      this.#writing = null;
    }
  }
}

export interface SpendAlertsOptions {
  /** https only; the capability: never logged, only its host. */
  readonly url: string;
  /** Percent, 1..100 (default {@link DEFAULT_ALERT_THRESHOLDS}). */
  readonly thresholds?: readonly number[];
  /** The web app the close link points at (default {@link DEFAULT_ALERT_WEB_URL}). */
  readonly webUrl?: string;
  readonly ledger?: AlertLedger;
  /** Read a tab once more before a tab-limit alert (a settlement may have brought it back under). */
  readonly tabs?: TabDirectory;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly timeoutMs?: number;
}

/** The {@link SpendObserver} that sends alerts. */
export class SpendAlerts implements SpendObserver {
  readonly host: string;
  readonly #url: string;
  readonly #ntfy: boolean;
  readonly #thresholds: readonly number[];
  readonly #webUrl: string;
  readonly #ledger: AlertLedger;
  readonly #tabs: TabDirectory | undefined;
  readonly #fetch: typeof fetch;
  readonly #log: (line: string) => void;
  readonly #timeoutMs: number;
  readonly #inflight = new Set<Promise<void>>();
  #sent = 0;
  #failed = 0;
  #dropped = 0;

  private constructor(opts: SpendAlertsOptions, host: string, ledger: AlertLedger) {
    this.host = host;
    this.#url = opts.url;
    this.#ntfy = isNtfyHost(host);
    this.#thresholds = [...(opts.thresholds ?? DEFAULT_ALERT_THRESHOLDS)].sort((a, b) => a - b);
    this.#webUrl = opts.webUrl ?? DEFAULT_ALERT_WEB_URL;
    this.#ledger = ledger;
    this.#tabs = opts.tabs;
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#log = opts.log ?? (() => undefined);
    this.#timeoutMs = opts.timeoutMs ?? ALERT_TIMEOUT_MS;
  }

  /** Alerts for `opts.url`, which must be an https URL without credentials. */
  static create(opts: SpendAlertsOptions): SpendAlerts {
    const host = alertUrlHost(opts.url);
    if (host === null) throw new Error('KEYD_ALERT_URL must be an https URL without credentials in it');
    if (opts.thresholds !== undefined && !opts.thresholds.every((t) => Number.isInteger(t) && t >= 1 && t <= 100)) {
      throw new Error('alert thresholds must be whole percents from 1 to 100');
    }
    return new SpendAlerts(opts, host, opts.ledger ?? AlertLedger.memory());
  }

  /** Alerts sent, POSTs that failed, alerts dropped while {@link MAX_ALERTS_IN_FLIGHT} were in flight. */
  stats(): { sent: number; failed: number; dropped: number; inFlight: number } {
    return { sent: this.#sent, failed: this.#failed, dropped: this.#dropped, inFlight: this.#inflight.size };
  }

  /** Resolves once no POST is in flight (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
    await this.#ledger.flushed();
  }

  voucherSigned(s: VoucherSpend & { readonly keyName: string }): void {
    try {
      const settled = s.settledTotal ?? 0n;
      const open = (x: bigint): bigint => (x > settled ? x - settled : 0n);
      this.#check(s, 'tab-limit', open(s.exposureBefore), open(s.exposureAfter), s.tabLimit - settled);
      if (s.cycleBudget !== null) this.#check(s, 'cycle-budget', s.cycleSpendBefore, s.cycleSpendAfter, s.cycleBudget);
    } catch (err) {
      this.#log(`keyd alerts: ${(err as Error).message}`);
    }
  }

  #key(s: VoucherSpend, kind: AlertKind, t: number): string {
    return `${s.tabId}/${s.cycle}/${kind}/${t}`;
  }

  /** Thresholds `before → after` crosses against `cap`, lowest first. */
  #crossed(before: bigint, after: bigint, cap: bigint): number[] {
    if (cap <= 0n) return [];
    return this.#thresholds.filter((t) => before * 100n < BigInt(t) * cap && after * 100n >= BigInt(t) * cap);
  }

  #check(s: VoucherSpend & { readonly keyName: string }, kind: AlertKind, before: bigint, after: bigint, cap: bigint): void {
    const fresh = this.#crossed(before, after, cap).filter((t) => !this.#ledger.has(this.#key(s, kind, t)));
    const top = fresh.at(-1);
    if (top === undefined) return;
    const keys = fresh.map((t) => this.#key(s, kind, t));
    this.#ledger.add(keys);
    const alert: SpendAlert = {
      kind,
      threshold: top,
      percent: Number((after * 100n) / cap),
      tabId: s.tabId,
      lineId: s.lineId,
      cycle: s.cycle,
      keyName: s.keyName,
      used: after,
      cap,
    };
    if (this.#inflight.size >= MAX_ALERTS_IN_FLIGHT) {
      this.#dropped++;
      this.#ledger.delete(keys);
      this.#log(`keyd alert to ${this.host} dropped: ${MAX_ALERTS_IN_FLIGHT} alerts are in flight (tab ${s.tabId}, ${kind} ${top}%)`);
      return;
    }
    const recheck = kind === 'tab-limit' && s.settledTotal !== null && this.#tabs !== undefined;
    const p = (recheck ? this.#recheck(alert, s, fresh) : Promise.resolve(alert)).then((a) => (a === null ? undefined : this.#post(a)));
    const tracked = p.catch(() => undefined).finally(() => this.#inflight.delete(tracked));
    this.#inflight.add(tracked);
  }

  /**
   * Reads the tab once more from the node before a tab-limit alert: a settlement since the cached
   * read raises `settled_total`, which may bring the open exposure back under the threshold (the
   * alert is then dropped and its keys forgotten, so a real crossing later still alerts). A failed
   * read sends the alert as measured.
   */
  async #recheck(a: SpendAlert, s: VoucherSpend, crossed: readonly number[]): Promise<SpendAlert | null> {
    let settled: bigint | undefined;
    let bound: bigint | undefined;
    try {
      const terms = await this.#tabs?.tabTerms(a.tabId, { fresh: true });
      settled = terms?.settledTotal;
      bound = terms?.onChainLimit;
    } catch {
      return a;
    }
    if (settled === undefined) return a;
    const limit = bound !== undefined && bound < s.tabLimit ? bound : s.tabLimit;
    const used = s.exposureAfter > settled ? s.exposureAfter - settled : 0n;
    const cap = limit - settled;
    if (cap <= 0n) return a;
    const reached = crossed.filter((t) => used * 100n >= BigInt(t) * cap);
    const top = reached.at(-1);
    const gone = crossed.filter((t) => !reached.includes(t)).map((t) => this.#key(s, 'tab-limit', t));
    if (gone.length > 0) this.#ledger.delete(gone);
    if (top === undefined) return null;
    return { ...a, threshold: top, used, cap, percent: Number((used * 100n) / cap) };
  }

  async #post(a: SpendAlert): Promise<void> {
    const req = alertRequest(a, { ntfy: this.#ntfy, webUrl: this.#webUrl });
    const what = `tab ${a.tabId} at ${a.percent}% of its ${a.kind === 'tab-limit' ? 'tab limit' : 'cycle budget'}`;
    try {
      const res = await this.#fetch(this.#url, { method: 'POST', headers: req.headers, body: req.body, redirect: 'error', signal: AbortSignal.timeout(this.#timeoutMs) });
      await res.body?.cancel().catch(() => undefined);
      if (res.ok) {
        this.#sent++;
        this.#log(`keyd alert sent to ${this.host}: ${what}`);
      } else {
        this.#failed++;
        this.#log(`keyd alert to ${this.host} not delivered (HTTP ${res.status}): ${what}`);
      }
    } catch (err) {
      this.#failed++;
      this.#log(`keyd alert to ${this.host} not delivered (${err instanceof Error ? err.name : 'error'}): ${what}`);
    }
  }
}
