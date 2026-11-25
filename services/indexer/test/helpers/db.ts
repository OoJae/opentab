/** An in-process PGlite database with the indexer's migrations applied. */
import { PGlite } from '@electric-sql/pglite';
import { migrate, pgliteSql, type Queryable, type Sql } from '../../src/db/sql.js';

export async function newDb(): Promise<{ sql: Sql; close: () => Promise<void> }> {
  const db = new PGlite();
  const sql = pgliteSql(db);
  await migrate(sql);
  return { sql, close: () => db.close() };
}

/** Every table migrations/ creates, schema_migrations included, by name. */
export const INDEXER_TABLES: readonly string[] = [
  'agents',
  'anchors',
  'backfill_cis8',
  'badges',
  'bootstrap_agents',
  'bureau_modules',
  'cis8_keys',
  'events',
  'kv',
  'lines',
  'reviews',
  'schema_migrations',
  'sellers',
  'settlements',
  'standing',
  'tab_lanes',
  'tabs',
  'txs',
  'undecodable_events',
];

/** The user tables of the database, grouped by schema (system schemas left out). */
export async function tablesBySchema(sql: Queryable): Promise<Record<string, string[]>> {
  const rows = await sql.query<{ table_schema: string; table_name: string }>(
    "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2",
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.table_schema] ??= []).push(r.table_name);
  return out;
}
