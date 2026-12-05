/**
 * The indexer keeps every table, its migrations table included, in its own Postgres schema, so it
 * can share one database with the facilitator.
 */
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { getKv, setKv } from '../src/db/kv.js';
import { assertSearchPath, migrate, pgliteSql, SCHEMA, SEARCH_PATH_OPTION, type Sql } from '../src/db/sql.js';
import { INDEXER_TABLES, tablesBySchema } from './helpers/db.js';

const open: PGlite[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close();
});

function fresh(): Sql {
  const db = new PGlite();
  open.push(db);
  return pgliteSql(db);
}

describe('the indexer schema', () => {
  it('is a constant, and the pool option selects it on every connection', () => {
    expect(SCHEMA).toBe('indexer');
    expect(SEARCH_PATH_OPTION).toBe('-c search_path=indexer');
  });

  it('migrate creates the schema and puts every table there, schema_migrations included', async () => {
    const sql = fresh();
    expect(await migrate(sql)).toEqual([1, 2, 3, 4]);
    expect(await tablesBySchema(sql)).toEqual({ indexer: INDEXER_TABLES });
    expect((await sql.query<{ version: number }>('SELECT version FROM indexer.schema_migrations ORDER BY version')).map((r) => Number(r.version))).toEqual([1, 2, 3, 4]);
    expect(await migrate(sql)).toEqual([]);
  });

  it('migrate selects the schema for the session, so unqualified queries reach the index', async () => {
    const sql = fresh();
    await migrate(sql);
    expect((await sql.query<{ search_path: string }>('SHOW search_path'))[0]?.search_path).toBe('indexer');
    await assertSearchPath(sql);
    await setKv(sql, 'follow.height', '7');
    expect(await getKv(sql, 'follow.height')).toBe('7');
    expect((await sql.query<{ value: string }>('SELECT value FROM indexer.kv'))[0]?.value).toBe('7');
  });

  it('assertSearchPath refuses a connection that selects another schema (a DATABASE_URL `options` override)', async () => {
    const sql = fresh();
    await expect(assertSearchPath(sql)).rejects.toThrow(/search_path/);
    await sql.exec('SET search_path TO indexer, public');
    await expect(assertSearchPath(sql)).rejects.toThrow(/search_path/);
  });

  it('migrates a database whose session selects another schema without touching it', async () => {
    const sql = fresh();
    await sql.exec('CREATE SCHEMA other; SET search_path TO other');
    await migrate(sql);
    expect(await tablesBySchema(sql)).toEqual({ indexer: INDEXER_TABLES });
  });
});
