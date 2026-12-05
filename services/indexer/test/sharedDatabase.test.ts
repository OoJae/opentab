/**
 * The deployment gives the facilitator and the indexer one Postgres database (the Railway project's
 * DATABASE_URL). Both migration sets run against the same database, in either order and again on
 * every restart, without a collision: each service keeps its tables, schema_migrations included,
 * in its own schema.
 *
 * The facilitator's migration runner is loaded from its source by path, so this package does not
 * depend on @opentab/facilitator (whose `pg` declarations differ from @types/pg here).
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { getKv, setKv } from '../src/db/kv.js';
import { MIGRATIONS_DIR, migrate, pgliteSql, type Sql } from '../src/db/sql.js';
import { INDEXER_TABLES, tablesBySchema } from './helpers/db.js';

/** The facilitator's `SqlClient` and migration runner (services/facilitator/src/ledger/sql.ts). */
interface FacilitatorSqlClient {
  query<R>(sql: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
  exec(sql: string): Promise<void>;
}
interface FacilitatorSql {
  readonly SCHEMA: string;
  migrate(sql: FacilitatorSqlClient): Promise<number[]>;
}

const FACILITATOR_SQL = path.resolve(import.meta.dirname, '..', '..', 'facilitator', 'src', 'ledger', 'sql.ts');
const FACILITATOR_MIGRATIONS = path.resolve(import.meta.dirname, '..', '..', 'facilitator', 'migrations');

/** The versions of the `NNN_name.sql` migrations in `dir`, in order: what a fresh database applies. */
function versionsIn(dir: string): number[] {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((f) => Number(f.slice(0, 3)));
}

async function facilitatorSql(): Promise<FacilitatorSql> {
  return (await import(pathToFileURL(FACILITATOR_SQL).href)) as FacilitatorSql;
}

const open: PGlite[] = [];
afterEach(async () => {
  for (const db of open.splice(0)) await db.close();
});

/** One database, seen through each service's own SQL client. */
function sharedDatabase(): { indexer: Sql; facilitator: FacilitatorSqlClient } {
  const db = new PGlite();
  open.push(db);
  return {
    indexer: pgliteSql(db),
    facilitator: {
      async query<R>(text: string, params: readonly unknown[] = []) {
        return { rows: (await db.query<R>(text, [...params])).rows };
      },
      async exec(text: string) {
        await db.exec(text);
      },
    },
  };
}

const FACILITATOR_TABLES = ['schema_migrations', 'sponsored_tx'];

describe('one database for the facilitator and the indexer', () => {
  it.each([
    ['facilitator first', true],
    ['indexer first', false],
  ])('runs both migration sets with no collision (%s), and again on restart', async (_name, facilitatorFirst) => {
    const fac = await facilitatorSql();
    const db = sharedDatabase();
    const both = async (): Promise<[number[], number[]]> => {
      if (facilitatorFirst) {
        const f = await fac.migrate(db.facilitator);
        return [f, await migrate(db.indexer)];
      }
      const i = await migrate(db.indexer);
      return [await fac.migrate(db.facilitator), i];
    };

    // Each service applies exactly its own migrations, whichever runs first.
    const facilitatorVersions = versionsIn(FACILITATOR_MIGRATIONS);
    const indexerVersions = versionsIn(MIGRATIONS_DIR);
    expect(indexerVersions).toEqual([1, 2, 3, 4]);
    expect(facilitatorVersions[0]).toBe(1);
    expect(await both()).toEqual([facilitatorVersions, indexerVersions]);
    expect(await tablesBySchema(db.indexer)).toEqual({ facilitator: FACILITATOR_TABLES, indexer: [...INDEXER_TABLES] });
    // Each service's migrations table records only its own migrations.
    expect(await db.indexer.query('SELECT version FROM facilitator.schema_migrations ORDER BY version')).toEqual(facilitatorVersions.map((version) => ({ version })));
    expect(await db.indexer.query('SELECT version FROM indexer.schema_migrations ORDER BY version')).toEqual(indexerVersions.map((version) => ({ version })));

    // A restart (or a redeploy of either service) applies nothing and changes nothing.
    expect(await both()).toEqual([[], []]);
    expect(await tablesBySchema(db.indexer)).toEqual({ facilitator: FACILITATOR_TABLES, indexer: [...INDEXER_TABLES] });
  });

  it('keeps each service to its own tables through unqualified names', async () => {
    const fac = await facilitatorSql();
    const db = sharedDatabase();
    await fac.migrate(db.facilitator);
    await migrate(db.indexer);

    // The indexer's connection (search_path indexer) sees its own tables only.
    await setKv(db.indexer, 'follow.height', '42');
    expect(await getKv(db.indexer, 'follow.height')).toBe('42');
    await expect(db.indexer.query('SELECT 1 FROM sponsored_tx')).rejects.toThrow(/sponsored_tx/);

    // The facilitator's connection (search_path facilitator, as its pool sets on every connection).
    await db.facilitator.exec(`SET search_path TO ${fac.SCHEMA}`);
    expect((await db.facilitator.query<{ n: string }>('SELECT count(*)::text AS n FROM sponsored_tx')).rows).toEqual([{ n: '0' }]);
    await expect(db.facilitator.query('SELECT 1 FROM kv')).rejects.toThrow(/kv/);
  });
});
