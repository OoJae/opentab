/**
 * The SQL surface the indexer needs, so it runs on `pg` in production and on PGlite in tests, and
 * the numbered migrations in ../../migrations.
 *
 * Conventions: 64-bit values are NUMERIC(20,0) or BIGINT and are always selected as `::text`, times
 * are BIGINT milliseconds, so both drivers return the same JS types.
 *
 * Every indexer table, `schema_migrations` included, lives in the Postgres schema {@link SCHEMA}, so
 * the indexer can share one database with the facilitator (which keeps its own tables in schema
 * `facilitator`). `migrate` creates the schema and selects it for its session; a `pg` pool selects it
 * on every connection with {@link SEARCH_PATH_OPTION}.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';

export interface Queryable {
  /** One parameterized statement. */
  query<R>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

export interface Sql extends Queryable {
  /** A script of several statements without parameters. */
  exec(sql: string): Promise<void>;
  /** Runs `fn` in one transaction: committed when it resolves, rolled back when it throws. */
  transaction<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
}

/** `Sql` over a `pg` pool. */
export function pgSql(pool: Pool): Sql {
  const wrap = (c: Pool | PoolClient): Queryable => ({
    async query<R>(sql: string, params: readonly unknown[] = []) {
      const res = await c.query(sql, params as unknown[]);
      return res.rows as R[];
    },
  });
  return {
    ...wrap(pool),
    async exec(sql) {
      await pool.query(sql);
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

/** The structural PGlite surface used by {@link pgliteSql} (tests). */
export interface PgliteLike {
  query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
  exec(sql: string): Promise<unknown>;
  transaction<T>(fn: (tx: { query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[] }> }) => Promise<T>): Promise<T>;
}

/** `Sql` over an in-process PGlite database. */
export function pgliteSql(db: PgliteLike): Sql {
  return {
    async query<R>(sql: string, params: readonly unknown[] = []) {
      return (await db.query<R>(sql, [...params])).rows;
    },
    async exec(sql) {
      await db.exec(sql);
    },
    transaction(fn) {
      return db.transaction((tx) =>
        fn({
          async query<R>(sql: string, params: readonly unknown[] = []) {
            return (await tx.query<R>(sql, [...params])).rows;
          },
        }),
      );
    },
  };
}

/** The directory holding `NNN_name.sql` migrations. */
export const MIGRATIONS_DIR = join(import.meta.dirname, '..', '..', 'migrations');

/** The Postgres schema of every indexer table. A constant: never built from input. */
export const SCHEMA = 'indexer';

/**
 * The `pg` startup option that selects {@link SCHEMA} on every pooled connection
 * (`new Pool({ connectionString, options: SEARCH_PATH_OPTION })`).
 */
export const SEARCH_PATH_OPTION = `-c search_path=${SCHEMA}`;

/**
 * Fails unless the connection's `search_path` is exactly {@link SCHEMA}: a DATABASE_URL carrying its
 * own `options` parameter replaces the pool's, and queries would then miss the index's tables.
 */
export async function assertSearchPath(sql: Queryable): Promise<void> {
  const rows = await sql.query<{ search_path: string }>('SHOW search_path');
  const got = rows[0]?.search_path;
  if (got !== SCHEMA) throw new Error(`the database connection's search_path is ${JSON.stringify(got ?? null)}, expected ${SCHEMA} (remove any options parameter from DATABASE_URL)`);
}

/**
 * Creates the schema {@link SCHEMA} when missing, selects it for this session, and applies every
 * migration in `dir` that `${SCHEMA}.schema_migrations` does not list, in file-name order, each
 * atomically and inside the schema whatever the connection's own search_path. Returns the versions
 * applied.
 */
export async function migrate(sql: Sql, dir: string = MIGRATIONS_DIR): Promise<number[]> {
  await sql.exec(
    `CREATE SCHEMA IF NOT EXISTS ${SCHEMA};\n` +
      `SET search_path TO ${SCHEMA};\n` +
      `CREATE TABLE IF NOT EXISTS ${SCHEMA}.schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());`,
  );
  const done = new Set((await sql.query<{ version: number }>(`SELECT version FROM ${SCHEMA}.schema_migrations`)).map((r) => Number(r.version)));
  const files = (await readdir(dir)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const applied: number[] = [];
  for (const file of files) {
    const version = Number(file.slice(0, 3));
    if (done.has(version)) continue;
    const body = await readFile(join(dir, file), 'utf8');
    await sql.transaction(async (q) => {
      // Inside the schema for exactly this transaction, whatever the connection selects.
      await q.query(`SET LOCAL search_path TO ${SCHEMA}`);
      for (const statement of splitStatements(body)) await q.query(statement);
      await q.query(`INSERT INTO ${SCHEMA}.schema_migrations (version) VALUES ($1)`, [version]);
    });
    applied.push(version);
  }
  return applied;
}

/** Splits a migration script on `;` at line ends (the migrations contain no procedural bodies). */
function splitStatements(script: string): string[] {
  return script
    .replace(/--[^\n]*/g, '')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
