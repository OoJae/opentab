/**
 * Daily standing roots. Shortly after each UTC midnight, once the follower has applied a block from
 * after that midnight, the root over the standing table is stored for the day that ended and, when
 * an anchor signer is configured, anchored with RegisterData('OTSTD1' ‖ root) from the ANCHOR
 * account.
 *
 * Sending is idempotent across restarts: the signed transaction's hash and expiry are stored
 * (`submitted`) before it is sent, a submitted anchor is marked `finalized` once the node reports
 * its block, and one that expired unfinalized is rebuilt.
 */
import type { Standing } from '@opentab/codec';
import type { ChainPort } from '../chain/types.js';
import type { Sql } from '../db/sql.js';
import { parseStandingKey } from '../bureau/views.js';
import { type Logger, messageOf } from '../log.js';
import { anchorPayload, type StandingRecord, standingRoot } from './root.js';

/** A RegisterData transaction built and signed, not yet sent. */
export interface PreparedAnchor {
  readonly txHash: string;
  readonly expiresAtMs: number;
  submit(): Promise<void>;
}

/** Builds and signs RegisterData transactions from the anchor account. */
export interface AnchorSigner {
  readonly address: string;
  prepare(data: Uint8Array): Promise<PreparedAnchor>;
}

export interface AnchorDeps {
  readonly sql: Sql;
  readonly chain: Pick<ChainPort, 'finalizedTxBlock'>;
  /**
   * Slot time (ms) of the last block the follower applied, or null before it has applied one. A
   * day's root is computed only once the follower has passed the end of that day.
   */
  readonly progress: () => Promise<number | null>;
  /** Null: roots are computed and served, but not anchored. */
  readonly signer: AnchorSigner | null;
  readonly log: Logger;
  readonly now?: () => number;
}

export interface AnchorOptions {
  /** Delay after UTC midnight before the previous day is anchored. Default 10 minutes. */
  readonly delayMs?: number;
}

const DAY = 86_400_000;

interface AnchorRow {
  readonly day: string;
  readonly status: 'computed' | 'submitted' | 'finalized';
  readonly tx_hash: string | null;
  readonly expires_at_ms: string | null;
}

/** Every standing record as stored. */
export async function loadStandingRecords(sql: Sql): Promise<{ records: StandingRecord[]; asOf: bigint }> {
  const rows = await sql.query<{
    key: string;
    k: number;
    open_limits: string;
    open_defaults: number;
    flag_until_ms: string;
    defaults_total: string;
    on_time_cycles: string;
    as_of_height: string;
  }>(
    `SELECT key, k, open_limits::text AS open_limits, open_defaults, flag_until_ms::text AS flag_until_ms,
            defaults_total::text AS defaults_total, on_time_cycles::text AS on_time_cycles, as_of_height::text AS as_of_height
     FROM standing`,
  );
  let asOf = 0n;
  const records = rows.map((r) => {
    const key = parseStandingKey(r.key);
    if (key === null) throw new Error(`stored standing key is malformed: ${r.key}`);
    const standing: Standing = {
      k: Number(r.k),
      openLimits: BigInt(r.open_limits),
      openDefaults: Number(r.open_defaults),
      flagUntil: BigInt(r.flag_until_ms),
      defaultsTotal: Number(r.defaults_total),
      onTimeCycles: Number(r.on_time_cycles),
    };
    if (BigInt(r.as_of_height) > asOf) asOf = BigInt(r.as_of_height);
    return { key, standing };
  });
  return { records, asOf };
}

export class AnchorScheduler {
  readonly #deps: AnchorDeps;
  readonly #delayMs: number;
  readonly #now: () => number;

  constructor(deps: AnchorDeps, opts: AnchorOptions = {}) {
    this.#deps = deps;
    this.#delayMs = opts.delayMs ?? 10 * 60_000;
    this.#now = deps.now ?? Date.now;
  }

  /** The latest UTC day whose anchor is due now (YYYY-MM-DD). */
  dueDay(): string {
    const day = Math.floor((this.#now() - this.#delayMs) / DAY) - 1;
    return new Date(day * DAY).toISOString().slice(0, 10);
  }

  /** One idempotent step: compute the due day's root, then send or confirm its anchor. */
  async tick(): Promise<void> {
    const { sql, signer, chain, log } = this.#deps;
    const day = this.dueDay();
    let row = (await sql.query<AnchorRow>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, status, tx_hash, expires_at_ms::text AS expires_at_ms FROM anchors WHERE day = $1::date`,
      [day],
    ))[0];
    if (row === undefined) {
      const followed = await this.#deps.progress();
      if (followed === null || followed < Date.parse(`${day}T00:00:00Z`) + DAY) return;
      const { records, asOf } = await loadStandingRecords(sql);
      const root = standingRoot(records);
      await sql.query(
        `INSERT INTO anchors (day, root, leaves, as_of_height, status, created_at_ms) VALUES ($1::date, $2, $3, $4, 'computed', $5)
         ON CONFLICT (day) DO NOTHING`,
        [day, Buffer.from(root).toString('hex'), records.length, asOf.toString(), this.#now()],
      );
      log('info', 'standing root computed', { day, leaves: records.length });
      row = { day, status: 'computed', tx_hash: null, expires_at_ms: null };
    }
    if (signer === null) return;
    if (row.status === 'submitted' && row.tx_hash !== null) {
      if ((await chain.finalizedTxBlock(row.tx_hash)) !== null) {
        await sql.query(`UPDATE anchors SET status = 'finalized' WHERE day = $1::date`, [day]);
        log('info', 'standing root anchored', { day, txHash: row.tx_hash });
        return;
      }
      if (this.#now() <= Number(row.expires_at_ms ?? '0') + 60_000) return;
      log('warn', 'standing root anchor expired unfinalized; rebuilding', { day, txHash: row.tx_hash });
    } else if (row.status !== 'computed') {
      return;
    }
    const rootHex = (await sql.query<{ root: string }>('SELECT root FROM anchors WHERE day = $1::date', [day]))[0]?.root;
    if (rootHex === undefined) return;
    const prepared = await signer.prepare(anchorPayload(Uint8Array.from(Buffer.from(rootHex, 'hex'))));
    await sql.query(`UPDATE anchors SET status = 'submitted', tx_hash = $2, expires_at_ms = $3 WHERE day = $1::date`, [day, prepared.txHash, prepared.expiresAtMs]);
    try {
      await prepared.submit();
    } catch (e) {
      log('warn', 'standing root anchor submission failed', { day, error: messageOf(e) });
    }
  }
}
