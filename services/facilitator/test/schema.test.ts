/**
 * The facilitator keeps every table, its migrations table included, in its own Postgres schema, so
 * it can share one database with the indexer.
 */
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSearchPath, migrate, SCHEMA, SEARCH_PATH_OPTION, type SqlClient } from '../src/ledger/sql.js';

const open: PGlite[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close();
});

function client(db: PGlite): SqlClient {
  return {
    async query<R>(text: string, params: readonly unknown[] = []) {
      return { rows: (await db.query<R>(text, [...params])).rows };
    },
    async exec(text: string) {
      await db.exec(text);
    },
  };
}

function fresh(): { db: PGlite; sql: SqlClient } {
  const db = new PGlite();
  open.push(db);
  return { db, sql: client(db) };
}

async function tablesBySchema(sql: SqlClient): Promise<Record<string, string[]>> {
  const { rows } = await sql.query<{ table_schema: string; table_name: string }>(
    "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2",
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.table_schema] ??= []).push(r.table_name);
  return out;
}

describe('the facilitator schema', () => {
  it('is a constant, and the pool option selects it on every connection', () => {
    expect(SCHEMA).toBe('facilitator');
    expect(SEARCH_PATH_OPTION).toBe('-c search_path=facilitator');
  });

  it('migrate creates the schema and puts every table there, schema_migrations included', async () => {
    const { sql } = fresh();
    expect(await migrate(sql)).toEqual([1, 2]);
    expect(await tablesBySchema(sql)).toEqual({ facilitator: ['schema_migrations', 'sponsored_tx'] });
    expect((await sql.query<{ version: number }>('SELECT version FROM facilitator.schema_migrations')).rows.map((r) => Number(r.version))).toEqual([1, 2]);
    expect(await migrate(sql)).toEqual([]);
  });

  it('migrate selects the schema for the session, so unqualified queries reach the ledger', async () => {
    const { sql } = fresh();
    await migrate(sql);
    expect((await sql.query<{ search_path: string }>('SHOW search_path')).rows[0]?.search_path).toBe('facilitator');
    await assertSearchPath(sql);
    expect((await sql.query<{ n: string }>('SELECT count(*)::text AS n FROM sponsored_tx')).rows[0]?.n).toBe('0');
  });

  it('assertSearchPath refuses a connection that selects another schema (a DATABASE_URL `options` override)', async () => {
    const { sql } = fresh();
    await expect(assertSearchPath(sql)).rejects.toThrow(/search_path/);
    await sql.exec('SET search_path TO facilitator, public');
    await expect(assertSearchPath(sql)).rejects.toThrow(/search_path/);
  });

  it('migrates a database whose session selects another schema without touching it', async () => {
    const { sql } = fresh();
    await sql.exec('CREATE SCHEMA other; SET search_path TO other');
    await migrate(sql);
    expect(await tablesBySchema(sql)).toEqual({ facilitator: ['schema_migrations', 'sponsored_tx'] });
  });
});
