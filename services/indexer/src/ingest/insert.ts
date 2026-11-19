/**
 * Idempotent event insertion shared by the follower, the hosted bootstrap and the CIS-8 backfill:
 * a duplicate (block, tx, contract, event index) is a no-op, and only newly inserted rows update
 * projections or reach the SSE feed.
 */
import type { EventSource } from '../chain/types.js';
import { EVENT_COLUMNS, type EventRow } from '../db/rows.js';
import type { Queryable } from '../db/sql.js';
import type { EventData } from './eventData.js';
import { type Cis8KeyRef, recomputeAgent, recomputeCis8Key } from './projections.js';

export interface NewEvent {
  readonly source: EventSource;
  readonly blockHeight: bigint;
  readonly blockHash: string;
  readonly txHash: string;
  /** Null for hosted bootstrap rows (the hosted API does not give it). */
  readonly txIndex: number | null;
  readonly eventIndex: number;
  readonly atMs: number;
  readonly kind: string;
  readonly data: EventData;
  readonly rawHex: string;
  readonly origin: 'chain' | 'hosted' | 'backfill';
  readonly token?: bigint | null;
  readonly lineId?: bigint | null;
  readonly tabId?: bigint | null;
  readonly standingKeys?: readonly string[];
  readonly key?: Cis8KeyRef | null;
}

/** Inserts one event; returns the new row, or null when it was already recorded. */
export async function insertEvent(q: Queryable, e: NewEvent): Promise<EventRow | null> {
  const tag = Number.parseInt(e.rawHex.slice(0, 2), 16);
  const rows = await q.query<EventRow>(
    `INSERT INTO events (source, block_height, block_hash, tx_hash, tx_index, event_index, at_ms, tag, kind, data, raw_hex, origin,
                         token, line_id, tab_id, standing_keys, key_ns, key_type, key_hex)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13::numeric, $14::numeric, $15::numeric, $16::text[], $17, $18, $19)
     ON CONFLICT (block_height, tx_hash, source, event_index) DO NOTHING
     RETURNING ${EVENT_COLUMNS}`,
    [
      e.source,
      e.blockHeight.toString(),
      e.blockHash,
      e.txHash,
      e.txIndex,
      e.eventIndex,
      e.atMs,
      tag,
      e.kind,
      JSON.stringify(e.data),
      e.rawHex,
      e.origin,
      e.token?.toString() ?? null,
      e.lineId?.toString() ?? null,
      e.tabId?.toString() ?? null,
      [...(e.standingKeys ?? [])],
      e.key?.namespace ?? null,
      e.key?.keyType ?? null,
      e.key?.keyHex ?? null,
    ],
  );
  return rows[0] ?? null;
}

/** Recomputes the agent and CIS-8 key projections that newly inserted rows affect. */
export async function refreshProjections(q: Queryable, inserted: readonly EventRow[]): Promise<void> {
  const tokens = new Set<string>();
  const keys = new Map<string, Cis8KeyRef>();
  for (const r of inserted) {
    if (r.source === 'cis8004' && r.token !== null) tokens.add(r.token);
    if (r.source === 'cis8' && r.key_ns !== null && r.key_type !== null && r.key_hex !== null) {
      keys.set(`${r.key_ns}\u0000${r.key_type}\u0000${r.key_hex}`, { namespace: r.key_ns, keyType: r.key_type, keyHex: r.key_hex });
    }
  }
  for (const t of tokens) await recomputeAgent(q, t);
  for (const k of keys.values()) await recomputeCis8Key(q, k);
}
