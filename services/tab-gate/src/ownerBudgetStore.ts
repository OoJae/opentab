/**
 * The handshake responder's new tabs per line owner (and per T1/T2 identity) per UTC day
 * (`HANDSHAKE_MAX_NEW_TABS_PER_OWNER_PER_DAY`), kept in the gate's SQLite store so a restart or a
 * deploy does not give every owner its day's allowance again. Rows of earlier days are dropped as a
 * new day starts.
 */
import { DatabaseSync } from 'node:sqlite';
import type { OwnerBudgetStore } from '@opentab/handshake';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tabgate_owner_tabs (
  day INTEGER NOT NULL,
  key TEXT NOT NULL,
  used INTEGER NOT NULL,
  PRIMARY KEY (day, key)
) STRICT;
`;

export class SqliteOwnerBudgetStore implements OwnerBudgetStore {
  readonly #db: DatabaseSync;
  #day: bigint | null = null;

  /** Opens (and creates) the table at `path`; `':memory:'` gives a throwaway database. */
  constructor(path: string) {
    this.#db = new DatabaseSync(path, { timeout: 5_000 });
    try {
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.#db.exec(SCHEMA);
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }

  used(day: bigint, key: string): number {
    const row = this.#db.prepare('SELECT used FROM tabgate_owner_tabs WHERE day = ? AND key = ?').get(day, key);
    return row === undefined ? 0 : Number(row['used']);
  }

  set(day: bigint, key: string, used: number): void {
    if (this.#day !== day) {
      this.#db.prepare('DELETE FROM tabgate_owner_tabs WHERE day < ?').run(day);
      this.#day = day;
    }
    if (used <= 0) this.#db.prepare('DELETE FROM tabgate_owner_tabs WHERE day = ? AND key = ?').run(day, key);
    else {
      this.#db
        .prepare('INSERT INTO tabgate_owner_tabs (day, key, used) VALUES (?, ?, ?) ON CONFLICT (day, key) DO UPDATE SET used = excluded.used')
        .run(day, key, used);
    }
  }

  close(): void {
    this.#db.close();
  }
}
