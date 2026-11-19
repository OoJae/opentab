/**
 * Agents and CIS-8 keys are recomputed from all their events in chain order whenever one of their
 * events is inserted. That keeps the projection right however the events arrived: the hosted
 * bootstrap, the targeted CIS-8 backfill (older events inserted after newer ones) or the follower.
 */
import { isAccountAddress } from '@opentab/codec';
import type { Queryable } from '../db/sql.js';
import { EVENT_ORDER } from '../db/rows.js';
import type { EventData } from './eventData.js';

interface FoldRow {
  readonly kind: string;
  readonly data: EventData;
  readonly at_ms: string;
  readonly tx_hash: string;
}

interface AgentState {
  owner: string;
  wallet: string | null;
  uri: string | null;
  metadataHash: string | null;
  status: 'Active' | 'Revoked';
  registeredAt: number;
  updatedAt: number;
}

/** Folds a token's CIS-8004 events; null when its registration has not been seen. */
export function foldAgent(rows: readonly FoldRow[]): AgentState | null {
  let s: AgentState | null = null;
  for (const r of rows) {
    const at = Number(r.at_ms);
    const d = r.data;
    if (r.kind === 'Registered') {
      s = {
        owner: d.owner ?? '',
        wallet: null,
        uri: d.agentUri ?? null,
        metadataHash: d.metadataHash ?? null,
        status: 'Active',
        registeredAt: d.registeredAt === null || d.registeredAt === undefined ? at : Date.parse(d.registeredAt),
        updatedAt: at,
      };
      continue;
    }
    if (s === null) continue;
    switch (r.kind) {
      case 'URIUpdated':
        s.uri = d.agentUri ?? null;
        s.metadataHash = d.metadataHash ?? null;
        break;
      case 'AgentWalletSet':
        s.wallet = d.wallet ?? null;
        break;
      case 'Revoked':
        s.status = 'Revoked';
        break;
      case 'Transfer':
        if (d.to !== null && d.to !== undefined && isAccountAddress(d.to) && d.amount !== '0') s.owner = d.to;
        break;
      default:
        break;
    }
    s.updatedAt = Math.max(s.updatedAt, at);
  }
  return s !== null && isAccountAddress(s.owner) ? s : null;
}

export async function recomputeAgent(q: Queryable, token: string): Promise<void> {
  const rows = await q.query<FoldRow>(
    `SELECT kind, data, at_ms::text AS at_ms, tx_hash FROM events WHERE source = 'cis8004' AND token = $1::numeric ORDER BY ${EVENT_ORDER}`,
    [token],
  );
  const s = foldAgent(rows);
  if (s === null) {
    await q.query('DELETE FROM agents WHERE token = $1::numeric', [token]);
    return;
  }
  await q.query(
    `INSERT INTO agents (token, owner, agent_wallet, uri, metadata_hash, status, registered_at_ms, updated_at_ms)
     VALUES ($1::numeric, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (token) DO UPDATE SET owner = EXCLUDED.owner, agent_wallet = EXCLUDED.agent_wallet, uri = EXCLUDED.uri,
       metadata_hash = EXCLUDED.metadata_hash, status = EXCLUDED.status, registered_at_ms = EXCLUDED.registered_at_ms,
       updated_at_ms = EXCLUDED.updated_at_ms`,
    [token, s.owner, s.wallet, s.uri, s.metadataHash, s.status, s.registeredAt, s.updatedAt],
  );
}

interface KeyState {
  owner: string;
  status: 'Active' | 'Revoked';
  registeredAt: number;
  txHash: string;
  revokedAt: number | null;
}

/** Folds a CIS-8 key's events; null until its registration has been seen. */
export function foldCis8Key(rows: readonly FoldRow[]): KeyState | null {
  let s: KeyState | null = null;
  for (const r of rows) {
    const at = Number(r.at_ms);
    if (r.kind === 'ExternalKeyRegistered') {
      s = { owner: r.data.owner ?? '', status: 'Active', registeredAt: at, txHash: r.tx_hash, revokedAt: null };
    } else if (r.kind === 'ExternalKeyRevoked' && s !== null) {
      s.status = 'Revoked';
      s.revokedAt = at;
    }
  }
  return s !== null && isAccountAddress(s.owner) ? s : null;
}

export interface Cis8KeyRef {
  readonly namespace: string;
  readonly keyType: string;
  readonly keyHex: string;
}

export async function recomputeCis8Key(q: Queryable, k: Cis8KeyRef): Promise<void> {
  const rows = await q.query<FoldRow>(
    `SELECT kind, data, at_ms::text AS at_ms, tx_hash FROM events
     WHERE source = 'cis8' AND key_ns = $1 AND key_type = $2 AND key_hex = $3 ORDER BY ${EVENT_ORDER}`,
    [k.namespace, k.keyType, k.keyHex],
  );
  const s = foldCis8Key(rows);
  if (s === null) {
    await q.query('DELETE FROM cis8_keys WHERE namespace = $1 AND key_type = $2 AND key_hex = $3', [k.namespace, k.keyType, k.keyHex]);
    return;
  }
  await q.query(
    `INSERT INTO cis8_keys (namespace, key_type, key_hex, owner, status, registered_at_ms, tx_hash, revoked_at_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (namespace, key_type, key_hex) DO UPDATE SET owner = EXCLUDED.owner, status = EXCLUDED.status,
       registered_at_ms = EXCLUDED.registered_at_ms, tx_hash = EXCLUDED.tx_hash, revoked_at_ms = EXCLUDED.revoked_at_ms`,
    [k.namespace, k.keyType, k.keyHex, s.owner, s.status, s.registeredAt, s.txHash, s.revokedAt],
  );
}
