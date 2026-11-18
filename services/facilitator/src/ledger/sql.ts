/// <reference path="./pg.d.ts" />
/**
 * The SQL surface the ledger needs, so it runs on `pg` in production and on PGlite in tests.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';

export interface SqlClient {
  /** One parameterized statement. */
  query<R>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
  /** A script of several statements without parameters. */
  exec(sql: string): Promise<void>;
}

/** `SqlClient` over a `pg` pool. */
export function pgSqlClient(pool: Pool): SqlClient {
  return {
    async query<R>(sql: string, params: readonly unknown[] = []) {
      const res = await pool.query<R>(sql, params);
      return { rows: res.rows };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
  };
}

/** The directory holding `NNN_name.sql` migrations. */
export const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'migrations');

/**
 * Applies every migration in `dir` that `schema_migrations` does not list, in file-name order,
 * each atomically. Returns the versions applied.
 */
export async function migrate(sql: SqlClient, dir: string = MIGRATIONS_DIR): Promise<number[]> {
  await sql.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
  );
  const done = new Set(
    (await sql.query<{ version: number }>('SELECT version FROM schema_migrations')).rows.map((r) => Number(r.version)),
  );
  const files = (await readdir(dir)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const applied: number[] = [];
  for (const file of files) {
    const version = Number(file.slice(0, 3));
    if (done.has(version)) continue;
    const body = await readFile(join(dir, file), 'utf8');
    // A multi-statement simple query runs as one implicit transaction: all of it or none of it.
    await sql.exec(`${body}\nINSERT INTO schema_migrations (version) VALUES (${version});`);
    applied.push(version);
  }
  return applied;
}
