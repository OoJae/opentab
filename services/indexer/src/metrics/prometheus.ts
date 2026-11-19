/**
 * Paid-call counts from the team's facilitator and tab-gates, scraped from their Prometheus text
 * `/metrics` (bounded size, timeout, strict line parser). Only integer series are read:
 * - facilitator: `facilitator_ledger_paid_calls` and `facilitator_ledger_onchain_transactions`;
 * - tab-gate: `tabgate_paid_calls_total`.
 */
import { type Logger, messageOf } from '../log.js';
import { readTextCapped } from '../util/body.js';

export interface Sample {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly value: bigint;
}

const LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(-?[0-9]+)(?:\s+-?[0-9]+)?$/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

/** Parses integer samples; comments, blank lines, non-integer values and malformed lines are skipped. */
export function parsePrometheus(text: string): Sample[] {
  const out: Sample[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const m = LINE.exec(line);
    if (m === null) continue;
    const labels: Record<string, string> = {};
    for (const l of (m[2] ?? '').matchAll(LABEL)) labels[l[1] as string] = (l[2] as string).replace(/\\(.)/g, '$1');
    out.push({ name: m[1] as string, labels, value: BigInt(m[3] as string) });
  }
  return out;
}

/** Sum of every series of `name` (0 when absent). */
export function total(samples: readonly Sample[], name: string): bigint {
  return samples.filter((s) => s.name === name).reduce((a, s) => a + s.value, 0n);
}

export interface PaidCallReading {
  /** Paid calls the facilitator recorded against finalized transactions, or null without a facilitator. */
  readonly facilitatorPaidCalls: bigint | null;
  /** On-chain transactions the facilitator sponsored, built or relayed, or null without a facilitator. */
  readonly facilitatorTransactions: bigint | null;
  /** Paid calls the tab-gates served, or null when none is configured or none answered. */
  readonly gatePaidCalls: bigint | null;
  readonly scrapedAt: number;
}

export interface ScraperOptions {
  readonly facilitatorUrl: string | null;
  readonly tabGateUrls: readonly string[];
  readonly fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  /** A reading older than this is dropped. Default 10 minutes. */
  readonly staleMs?: number;
  readonly now?: () => number;
  readonly log: Logger;
}

export class PaidCallScraper {
  readonly #o: ScraperOptions;
  readonly #fetch: (url: string, init?: RequestInit) => Promise<Response>;
  readonly #now: () => number;
  #last: PaidCallReading | null = null;

  constructor(o: ScraperOptions) {
    this.#o = o;
    this.#fetch = o.fetch ?? ((u, init) => fetch(u, init));
    this.#now = o.now ?? Date.now;
  }

  get configured(): boolean {
    return this.#o.facilitatorUrl !== null || this.#o.tabGateUrls.length > 0;
  }

  /** The last reading, or null when nothing is configured or it is stale. */
  reading(): PaidCallReading | null {
    const r = this.#last;
    if (r === null || this.#now() - r.scrapedAt > (this.#o.staleMs ?? 600_000)) return null;
    return r;
  }

  async #scrape(base: string): Promise<Sample[] | null> {
    try {
      const res = await this.#fetch(`${base.replace(/\/+$/, '')}/metrics`, {
        headers: { accept: 'text/plain' },
        signal: AbortSignal.timeout(this.#o.timeoutMs ?? 5_000),
      });
      const text = await readTextCapped(res, this.#o.maxBytes ?? 1024 * 1024);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parsePrometheus(text);
    } catch (e) {
      this.#o.log('warn', 'metrics scrape failed', { target: new URL(base).host, error: messageOf(e) });
      return null;
    }
  }

  /** Scrapes every configured target once. */
  async scrape(): Promise<void> {
    if (!this.configured) return;
    let facilitatorPaidCalls: bigint | null = null;
    let facilitatorTransactions: bigint | null = null;
    if (this.#o.facilitatorUrl !== null) {
      const s = await this.#scrape(this.#o.facilitatorUrl);
      if (s !== null) {
        facilitatorPaidCalls = total(s, 'facilitator_ledger_paid_calls');
        facilitatorTransactions = total(s, 'facilitator_ledger_onchain_transactions');
      }
    }
    let gatePaidCalls: bigint | null = null;
    for (const url of this.#o.tabGateUrls) {
      const s = await this.#scrape(url);
      if (s !== null) gatePaidCalls = (gatePaidCalls ?? 0n) + total(s, 'tabgate_paid_calls_total');
    }
    if (facilitatorPaidCalls === null && gatePaidCalls === null) return;
    this.#last = { facilitatorPaidCalls, facilitatorTransactions, gatePaidCalls, scrapedAt: this.#now() };
  }
}
