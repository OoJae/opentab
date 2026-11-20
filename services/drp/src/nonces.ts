/**
 * A durable {@link NonceStore}: one SQLite file through Node's built-in `node:sqlite` (no extra
 * dependency; the same driver as the seller store and the verifier).
 *
 * A DrpRequestV1 is fresh for 60 s either way, so a nonce must outlive a restart of the process
 * that accepted it: with the in-memory store, a request accepted just before a restart could be
 * replayed just after it. Each `remember` runs in one `BEGIN IMMEDIATE` transaction (expired
 * nonces pruned, the nonce checked and inserted) under `synchronous = FULL`, so an accepted nonce is
 * on disk before the request goes any further. The file holds only random nonces and expiry times,
 * and is created readable by its owner only.
 */
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { DrpError } from './errors.js';
import type { NonceStore } from './request.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS drp_nonces (
  nonce TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS drp_nonces_expiry ON drp_nonces (expires_at);
`;

export interface SqliteNonceStoreOptions {
  /** The SQLite file; its directory must exist (on Railway: the service's volume, e.g. `/data`). */
  readonly path: string;
  /** Unexpired nonces kept at most; more are refused (`replay_store_full`). Default 100 000. */
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export class SqliteNonceStore implements NonceStore {
  #db: DatabaseSync | null;
  readonly #max: number;
  readonly #now: () => number;
  readonly #prune: StatementSync;
  readonly #seen: StatementSync;
  readonly #count: StatementSync;
  readonly #insert: StatementSync;

  constructor(opts: SqliteNonceStoreOptions) {
    this.#max = opts.maxEntries ?? 100_000;
    this.#now = opts.now ?? Date.now;
    // Creates the file owner-only when it is new (never truncates); SQLite gives its WAL files the
    // same mode. Throws when the directory does not exist.
    closeSync(openSync(opts.path, 'a', 0o600));
    const db = new DatabaseSync(opts.path);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
      db.exec(SCHEMA);
      this.#prune = db.prepare('DELETE FROM drp_nonces WHERE expires_at <= ?');
      this.#seen = db.prepare('SELECT 1 AS seen FROM drp_nonces WHERE nonce = ?');
      this.#count = db.prepare('SELECT COUNT(*) AS n FROM drp_nonces');
      this.#insert = db.prepare('INSERT INTO drp_nonces (nonce, expires_at) VALUES (?, ?)');
    } catch (e) {
      db.close();
      throw e;
    }
    this.#db = db;
  }

  remember(nonceHex: string, expiresAtMs: number): boolean {
    const db = this.#db;
    if (db === null) throw new Error('the DRP-1 nonce store is closed');
    if (!Number.isSafeInteger(expiresAtMs)) throw new RangeError('expiresAtMs must be a safe integer');
    db.exec('BEGIN IMMEDIATE');
    try {
      this.#prune.run(this.#now());
      if (this.#seen.get(nonceHex) !== undefined) {
        db.exec('COMMIT');
        return false;
      }
      const row = this.#count.get() as { n: number | bigint } | undefined;
      if (Number(row?.n ?? 0) >= this.#max) throw new DrpError('replay_store_full', 'too many requests in flight; retry later');
      this.#insert.run(nonceHex, expiresAtMs);
      db.exec('COMMIT');
      return true;
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Closes the file; idempotent. */
  close(): void {
    this.#db?.close();
    this.#db = null;
  }
}
