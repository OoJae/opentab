/**
 * Badge results, cached per agent with a TTL and refreshed in the background, one agent at a time:
 * - local recomputation (@opentab/registry: agentOf, SSRF-safe card fetch, hash and badge checks),
 *   the source the API prefers;
 * - the hosted check-badge as a slower cross-check, honouring the service's Retry-After.
 * Active agents without a result come first, then the oldest; an agent whose record changed after
 * its last check (new URI, revocation) is checked again whatever its status. A result is kept for the
 * source's TTL (the `badges` table is the cache). An agent whose check failed is skipped for a while
 * (doubling per failure, at most the TTL), so one failing agent does not hold up the others; a
 * rate-limited check ({@link BadgeBackoffError}) pauses the source's loop instead. `stop()` does not
 * wait for a check in flight (it reads the node and fetches a card); that check's result is dropped.
 */
import type { BadgeResult } from '@opentab/indexer-client';
import type { Sql } from '../db/sql.js';
import { type Logger, messageOf } from '../log.js';
import { unlessAborted } from '../chain/retry.js';
import { abortableSleep } from '../util/sleep.js';

export type BadgeSource = 'local' | 'hosted';

export interface BadgePort {
  check(source: BadgeSource, token: bigint): Promise<BadgeResult>;
}

/** The port asks the caller to wait (the hosted service is rate limiting). */
export class BadgeBackoffError extends Error {
  override readonly name = 'BadgeBackoffError';
  readonly waitMs: number;

  constructor(waitMs: number, message: string) {
    super(message);
    this.waitMs = waitMs;
  }
}

export interface BadgeSourceOptions {
  readonly enabled: boolean;
  /** A result older than this is refreshed. */
  readonly ttlMs: number;
  /** Pause between checks. */
  readonly intervalMs: number;
}

export interface BadgeWorkerDeps {
  readonly sql: Sql;
  readonly port: BadgePort;
  readonly log: Logger;
  readonly now?: () => number;
}

export class BadgeWorker {
  readonly #deps: BadgeWorkerDeps;
  readonly #opts: Readonly<Record<BadgeSource, BadgeSourceOptions>>;
  readonly #now: () => number;
  #abort: AbortController | null = null;
  #loops: Promise<void>[] = [];
  /** `source:token` → when it may be checked again after failures, and how many in a row. */
  readonly #failed = new Map<string, { until: number; count: number }>();

  constructor(deps: BadgeWorkerDeps, opts: Readonly<Record<BadgeSource, BadgeSourceOptions>>) {
    this.#deps = deps;
    this.#opts = opts;
    this.#now = deps.now ?? Date.now;
  }

  /** Tokens of `source` whose last checks failed and that are not due again yet. */
  #resting(source: BadgeSource): string[] {
    const t = this.#now();
    const out: string[] = [];
    for (const [k, v] of this.#failed) {
      if (v.until <= t) continue;
      const [s, token] = k.split(':');
      if (s === source && token !== undefined) out.push(token);
    }
    return out;
  }

  /** The next agent due for a `source` check, or null. */
  async due(source: BadgeSource): Promise<bigint | null> {
    const staleBefore = this.#now() - this.#opts[source].ttlMs;
    const rows = await this.#deps.sql.query<{ token: string }>(
      `SELECT a.token::text AS token FROM agents a
       LEFT JOIN badges b ON b.token = a.token AND b.source = $1
       WHERE ((a.status = 'Active' AND (b.token IS NULL OR b.checked_at_ms < $2))
          OR (b.token IS NOT NULL AND b.checked_at_ms < a.updated_at_ms))
         AND NOT (a.token::text = ANY($3::text[]))
       ORDER BY (b.token IS NULL) DESC, COALESCE(b.checked_at_ms, 0) ASC, a.token ASC
       LIMIT 1`,
      [source, staleBefore, this.#resting(source)],
    );
    return rows[0] === undefined ? null : BigInt(rows[0].token);
  }

  #noteFailure(source: BadgeSource, token: bigint, baseMs: number): void {
    const key = `${source}:${token}`;
    const count = (this.#failed.get(key)?.count ?? 0) + 1;
    this.#failed.delete(key);
    this.#failed.set(key, { until: this.#now() + Math.min(this.#opts[source].ttlMs, baseMs * 2 ** Math.min(count - 1, 16)), count });
    // Bounded: the oldest entries go first (they are the first to be due again anyway).
    while (this.#failed.size > 4_096) {
      const oldest = this.#failed.keys().next().value;
      if (oldest === undefined) break;
      this.#failed.delete(oldest);
    }
  }

  /** Checks the next due agent. Returns how long to wait before the next step. */
  async step(source: BadgeSource): Promise<number> {
    const o = this.#opts[source];
    const token = await this.due(source);
    if (token === null) return Math.max(o.intervalMs, 30_000);
    const signal = this.#abort?.signal;
    try {
      const r = await unlessAborted(this.#deps.port.check(source, token), signal);
      await this.#deps.sql.query(
        `INSERT INTO badges (token, source, valid, reasons, checked_at_ms) VALUES ($1::numeric, $2, $3, $4::jsonb, $5)
         ON CONFLICT (token, source) DO UPDATE SET valid = EXCLUDED.valid, reasons = EXCLUDED.reasons, checked_at_ms = EXCLUDED.checked_at_ms`,
        [token.toString(), source, r.valid, JSON.stringify(r.reasons.slice(0, 64).map((s) => s.slice(0, 500))), Date.parse(r.checkedAt)],
      );
      this.#failed.delete(`${source}:${token}`);
      return o.intervalMs;
    } catch (e) {
      if (signal?.aborted === true) return 0;
      // Rate limited: the agent is not at fault; the whole loop waits.
      if (e instanceof BadgeBackoffError) return Math.max(e.waitMs, o.intervalMs);
      const wait = Math.max(o.intervalMs * 10, 10_000);
      this.#noteFailure(source, token, wait);
      this.#deps.log('warn', 'badge check failed', { source, token: token.toString(), error: messageOf(e) });
      return wait;
    }
  }

  start(): void {
    if (this.#abort !== null) return;
    const abort = new AbortController();
    this.#abort = abort;
    for (const source of ['local', 'hosted'] as const) {
      if (!this.#opts[source].enabled) continue;
      this.#loops.push(
        (async () => {
          while (!abort.signal.aborted) {
            let wait: number;
            try {
              wait = await this.step(source);
            } catch (e) {
              this.#deps.log('warn', 'badge worker step failed', { source, error: messageOf(e) });
              wait = 60_000;
            }
            await abortableSleep(wait, abort.signal);
          }
        })(),
      );
    }
  }

  async stop(): Promise<void> {
    this.#abort?.abort();
    await Promise.all(this.#loops);
    this.#loops = [];
    this.#abort = null;
  }
}
