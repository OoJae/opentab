/** An in-process PGlite database with the indexer's migrations applied. */
import { PGlite } from '@electric-sql/pglite';
import { migrate, pgliteSql, type Sql } from '../../src/db/sql.js';

export async function newDb(): Promise<{ sql: Sql; close: () => Promise<void> }> {
  const db = new PGlite();
  const sql = pgliteSql(db);
  await migrate(sql);
  return { sql, close: () => db.close() };
}
