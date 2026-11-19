/**
 * Event rows as selected from the database, and their API forms (also used by the SSE feed and its
 * replay, so live and replayed messages are identical).
 */
import type { AgentEvent, BureauEvent, BureauEventKind, Cis8StreamEvent, RegistryStreamEvent } from '@opentab/indexer-client';
import { BUREAU_EVENT_KINDS } from '@opentab/indexer-client';
import { agentKindOf, cis8StreamKindOf, type EventData, iso } from '../ingest/eventData.js';

export interface EventRow {
  readonly id: string;
  readonly source: 'bureau' | 'cis8' | 'cis8004';
  readonly block_height: string;
  readonly tx_hash: string;
  readonly at_ms: string;
  readonly kind: string;
  readonly data: EventData;
  readonly token: string | null;
  readonly key_ns: string | null;
  readonly key_type: string | null;
  readonly key_hex: string | null;
}

/** Column list for {@link EventRow}, selected from `events` without a table alias. */
export const EVENT_COLUMNS =
  'id::text AS id, source, block_height::text AS block_height, tx_hash, at_ms::text AS at_ms, kind, data, token::text AS token, key_ns, key_type, key_hex';

/**
 * Chain order of events (hosted bootstrap rows carry no tx index and sort first in their block).
 * Qualified, because {@link EVENT_COLUMNS} re-uses the column names as text aliases and a bare
 * name in ORDER BY would sort by the text.
 */
export const EVENT_ORDER = 'events.block_height, events.tx_index NULLS FIRST, events.event_index, events.id';

const BUREAU_KINDS = new Set<string>(BUREAU_EVENT_KINDS);

export function bureauEventFromRow(r: EventRow): BureauEvent {
  if (!BUREAU_KINDS.has(r.kind)) throw new Error(`unknown bureau event kind ${r.kind}`);
  return { kind: r.kind as BureauEventKind, txHash: r.tx_hash, blockHeight: r.block_height, at: iso(Number(r.at_ms)), data: r.data };
}

export function agentEventFromRow(r: EventRow): AgentEvent | null {
  const kind = agentKindOf(r.kind);
  if (kind === null) return null;
  return { kind, txHash: r.tx_hash, blockHeight: r.block_height, at: iso(Number(r.at_ms)), data: r.data };
}

export function cis8StreamFromRow(r: EventRow): Cis8StreamEvent | null {
  const kind = cis8StreamKindOf(r.kind);
  if (kind === null || r.key_ns === null || r.key_type === null || r.key_hex === null) return null;
  return {
    kind,
    namespace: r.key_ns,
    keyType: r.key_type,
    keyId: r.key_hex,
    owner: r.data.owner ?? null,
    txHash: r.tx_hash,
    blockHeight: r.block_height,
    at: iso(Number(r.at_ms)),
  };
}

/** One SSE message: `id` is the event row id. */
export type StreamItem =
  | { readonly id: string; readonly event: 'bureau'; readonly data: BureauEvent }
  | { readonly id: string; readonly event: 'cis8'; readonly data: Cis8StreamEvent }
  | { readonly id: string; readonly event: 'registry'; readonly data: RegistryStreamEvent };

export function streamItemFromRow(r: EventRow): StreamItem | null {
  switch (r.source) {
    case 'bureau':
      return { id: r.id, event: 'bureau', data: bureauEventFromRow(r) };
    case 'cis8': {
      const data = cis8StreamFromRow(r);
      return data === null ? null : { id: r.id, event: 'cis8', data };
    }
    case 'cis8004': {
      const ev = agentEventFromRow(r);
      if (ev === null || r.token === null) return null;
      return { id: r.id, event: 'registry', data: { ...ev, token: r.token } };
    }
  }
}
