/** Small typed accessors for the `kv` table (cursors and one-off job state). */
import type { Queryable } from './sql.js';

export const KV = Object.freeze({
  /** Last block height the follower applied. */
  followHeight: 'follow.height',
  /** Height of the tab_bureau init block (where following starts). */
  bureauStartHeight: 'bureau.start_height',
  /** Height at which the CIS-8 instance was created. */
  cis8StartHeight: 'cis8.start_height',
  /** Hosted CIS-8004 bootstrap: JSON { status, cutover }. */
  cis8004Bootstrap: 'bootstrap.cis8004',
  /** Targeted CIS-8 backfill: JSON { status }. */
  cis8Backfill: 'backfill.cis8',
  /** The one-off re-key of CIS-8 secp256k1 keys to the form the registry stores (src/ingest/canonicalKeys.ts). */
  cis8CanonicalKeys: 'cis8.canonical_keys',
  /** The one-off re-read of the bureau's module history: JSON { status, through }. */
  bureauModules: 'bureau.modules',
} as const);

export async function getKv(q: Queryable, key: string): Promise<string | null> {
  const rows = await q.query<{ value: string }>('SELECT value FROM kv WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

export async function setKv(q: Queryable, key: string, value: string): Promise<void> {
  await q.query('INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
}

export async function getKvBigint(q: Queryable, key: string): Promise<bigint | null> {
  const v = await getKv(q, key);
  if (v === null) return null;
  if (!/^(0|[1-9][0-9]{0,19})$/.test(v)) throw new Error(`kv ${key} is not a u64: ${v}`);
  return BigInt(v);
}
