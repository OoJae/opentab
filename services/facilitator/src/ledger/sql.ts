/// <reference path="./pg.d.ts" />
/**
 * The SQL surface the ledger needs, so it runs on `pg` in production and on PGlite in tests, and
 * the migration runner.
 *
 * Every facilitator table, `schema_migrations` included, lives in the Postgres schema
 * {@link SCHEMA}, so the facilitator can share one database with the indexer (which keeps its own
 * tables in schema `indexer`). `migrate` creates the schema and selects it for its session; a `pg`
 * pool selects it on every connection with {@link SEARCH_PATH_OPTION}.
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

/** The Postgres schema of every facilitator table. A constant: never built from input. */
export const SCHEMA = 'facilitator';

/**
 * The `pg` startup option that selects {@link SCHEMA} on every pooled connection
 * (`new Pool({ connectionString, options: SEARCH_PATH_OPTION })`).
 */
export const SEARCH_PATH_OPTION = `-c search_path=${SCHEMA}`;

/**
 * Fails unless the connection's `search_path` is exactly {@link SCHEMA}: a DATABASE_URL carrying its
 * own `options` parameter replaces the pool's, and queries would then miss the ledger's tables.
 */
export async function assertSearchPath(sql: SqlClient): Promise<void> {
  const { rows } = await sql.query<{ search_path: string }>('SHOW search_path');
  const got = rows[0]?.search_path;
  if (got !== SCHEMA) throw new Error(`the database connection's search_path is ${JSON.stringify(got ?? null)}, expected ${SCHEMA} (remove any options parameter from DATABASE_URL)`);
}

/**
 * Creates the schema {@link SCHEMA} when missing, selects it for this session, and applies every
 * migration in `dir` that `${SCHEMA}.schema_migrations` does not list, in file-name order, each
 * atomically and inside the schema whatever the connection's own search_path. Returns the versions
 * applied.
 */
export async function migrate(sql: SqlClient, dir: string = MIGRATIONS_DIR): Promise<number[]> {
  await sql.exec(
    `CREATE SCHEMA IF NOT EXISTS ${SCHEMA};\n` +
      `SET search_path TO ${SCHEMA};\n` +
      `CREATE TABLE IF NOT EXISTS ${SCHEMA}.schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());`,
  );
  const done = new Set(
    (await sql.query<{ version: number }>(`SELECT version FROM ${SCHEMA}.schema_migrations`)).rows.map((r) => Number(r.version)),
  );
  const files = (await readdir(dir)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const applied: number[] = [];
  for (const file of files) {
    const version = Number(file.slice(0, 3));
    if (done.has(version)) continue;
    const body = await readFile(join(dir, file), 'utf8');
    // A multi-statement simple query runs as one implicit transaction: all of it or none of it.
    // SET LOCAL keeps the migration inside the schema for exactly that transaction.
    await sql.exec(`SET LOCAL search_path TO ${SCHEMA};\n${body}\nINSERT INTO ${SCHEMA}.schema_migrations (version) VALUES (${version});`);
    applied.push(version);
  }
  return applied;
}
