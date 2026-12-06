/**
 * Durable state (node:sqlite):
 * - `verification_requests`: every verification request this attestor anchored, keyed by its VRA
 *   transaction, with the terms hash, tier, credential type, the request JSON (statements and
 *   context only), the VAA reference once verified and the issued attestation. No personal data.
 * - `audit_log`: AES-256-GCM sealed audit records (see audit.ts). Only ciphertext is stored.
 *
 * `secure_delete` is on, so a deleted row's bytes are overwritten rather than left in free space,
 * and a purge that deleted rows checkpoints and truncates the write-ahead log, which would
 * otherwise keep the rows' earlier page images.
 */
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type { CredentialType, TierNumber } from './policy.js';

export interface PendingRequest {
  readonly vraTx: string;
  readonly termsHash: string;
  readonly owner: string;
  readonly tier: TierNumber;
  readonly credentialType: CredentialType;
  /** The verification request JSON exactly as the verification service returned it. */
  readonly requestJson: string;
  readonly ci: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly verifyAttempts: number;
  readonly auditRecordId: string | null;
  readonly vaaTx: string | null;
}

export interface StoredAttestation {
  /** hex of the full ConsentAttestationV1 (tag included). */
  readonly attestationHex: string;
  readonly signatureHex: string;
  readonly attestorKeyHex: string;
}

export interface SealedAuditRow {
  readonly id: string;
  readonly createdAt: number;
  readonly keyId: string;
  readonly iv: Uint8Array;
  readonly ciphertext: Uint8Array;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS verification_requests (
  vra_tx TEXT PRIMARY KEY,
  terms_hash TEXT NOT NULL,
  owner TEXT NOT NULL,
  tier INTEGER NOT NULL,
  credential_type TEXT NOT NULL,
  request_json TEXT NOT NULL,
  ci INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  verify_attempts INTEGER NOT NULL DEFAULT 0,
  audit_record_id TEXT,
  vaa_tx TEXT,
  attestation_hex TEXT,
  signature_hex TEXT,
  attestor_key_hex TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS verification_requests_created ON verification_requests (created_at);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  key_id TEXT NOT NULL,
  iv BLOB NOT NULL,
  ciphertext BLOB NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS audit_log_created ON audit_log (created_at);
`;

type Row = Record<string, SQLOutputValue>;

function str(row: Row, key: string): string {
  const v = row[key];
  if (typeof v !== 'string') throw new TypeError(`store: ${key} is not text`);
  return v;
}

function strOrNull(row: Row, key: string): string | null {
  const v = row[key];
  return v === null || v === undefined ? null : str(row, key);
}

function int(row: Row, key: string): number {
  const v = row[key];
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  throw new TypeError(`store: ${key} is not an integer`);
}

function blob(row: Row, key: string): Uint8Array {
  const v = row[key];
  if (!(v instanceof Uint8Array)) throw new TypeError(`store: ${key} is not a blob`);
  return v;
}

function toPending(row: Row): PendingRequest {
  const tier = int(row, 'tier');
  const type = str(row, 'credential_type');
  if ((tier !== 0 && tier !== 1 && tier !== 2) || (type !== 'individual' && type !== 'company')) {
    throw new TypeError('store: corrupt verification request row');
  }
  return {
    vraTx: str(row, 'vra_tx'),
    termsHash: str(row, 'terms_hash'),
    owner: str(row, 'owner'),
    tier,
    credentialType: type,
    requestJson: str(row, 'request_json'),
    ci: int(row, 'ci') === 1,
    createdAt: int(row, 'created_at'),
    expiresAt: int(row, 'expires_at'),
    verifyAttempts: int(row, 'verify_attempts'),
    auditRecordId: strOrNull(row, 'audit_record_id'),
    vaaTx: strOrNull(row, 'vaa_tx'),
  };
}

export type NewPendingRequest = Omit<PendingRequest, 'verifyAttempts' | 'auditRecordId' | 'vaaTx'>;

export class VerifierStore {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** Opens (and migrates) the database at `path`; `:memory:` for tests. */
  static open(path: string): VerifierStore {
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
    db.exec(SCHEMA);
    return new VerifierStore(db);
  }

  close(): void {
    this.#db.close();
  }

  /** Cheap liveness probe. */
  ping(): boolean {
    return this.#db.prepare('SELECT 1 AS ok').get()?.['ok'] === 1;
  }

  /** Inserts a new request. Returns false when the VRA transaction is already known. */
  insertRequest(r: NewPendingRequest): boolean {
    const res = this.#db
      .prepare(
        `INSERT OR IGNORE INTO verification_requests
         (vra_tx, terms_hash, owner, tier, credential_type, request_json, ci, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.vraTx, r.termsHash, r.owner, r.tier, r.credentialType, r.requestJson, r.ci ? 1 : 0, r.createdAt, r.expiresAt);
    return Number(res.changes) === 1;
  }

  getRequest(vraTx: string): PendingRequest | null {
    const row = this.#db.prepare('SELECT * FROM verification_requests WHERE vra_tx = ?').get(vraTx);
    return row === undefined ? null : toPending(row);
  }

  /** Atomically counts a verify attempt; returns false once `max` attempts were used. */
  claimVerifyAttempt(vraTx: string, max: number): boolean {
    const res = this.#db
      .prepare('UPDATE verification_requests SET verify_attempts = verify_attempts + 1 WHERE vra_tx = ? AND verify_attempts < ?')
      .run(vraTx, max);
    return Number(res.changes) === 1;
  }

  /** Records the audit anchor of a successful verification (first one wins). */
  setVerified(vraTx: string, auditRecordId: string, vaaTx: string): void {
    this.#db
      .prepare('UPDATE verification_requests SET audit_record_id = ?, vaa_tx = ? WHERE vra_tx = ? AND vaa_tx IS NULL')
      .run(auditRecordId, vaaTx, vraTx);
  }

  getAttestation(vraTx: string): StoredAttestation | null {
    const row = this.#db
      .prepare('SELECT attestation_hex, signature_hex, attestor_key_hex FROM verification_requests WHERE vra_tx = ? AND attestation_hex IS NOT NULL')
      .get(vraTx);
    if (row === undefined) return null;
    return { attestationHex: str(row, 'attestation_hex'), signatureHex: str(row, 'signature_hex'), attestorKeyHex: str(row, 'attestor_key_hex') };
  }

  /** Stores an attestation unless one is already stored; returns the one that is stored. */
  saveAttestation(vraTx: string, a: StoredAttestation): StoredAttestation {
    this.#db
      .prepare(
        `UPDATE verification_requests SET attestation_hex = ?, signature_hex = ?, attestor_key_hex = ?
         WHERE vra_tx = ? AND attestation_hex IS NULL`,
      )
      .run(a.attestationHex, a.signatureHex, a.attestorKeyHex, vraTx);
    const stored = this.getAttestation(vraTx);
    if (stored === null) throw new TypeError('store: attestation was not saved');
    return stored;
  }

  insertAudit(row: SealedAuditRow): void {
    this.#db
      .prepare('INSERT INTO audit_log (id, created_at, key_id, iv, ciphertext) VALUES (?, ?, ?, ?, ?)')
      .run(row.id, row.createdAt, row.keyId, row.iv, row.ciphertext);
  }

  getAudit(id: string): SealedAuditRow | null {
    const row = this.#db.prepare('SELECT * FROM audit_log WHERE id = ?').get(id);
    if (row === undefined) return null;
    return { id: str(row, 'id'), createdAt: int(row, 'created_at'), keyId: str(row, 'key_id'), iv: blob(row, 'iv'), ciphertext: blob(row, 'ciphertext') };
  }

  /** All sealed audit rows, oldest first (for operators and tests). */
  listAudit(): SealedAuditRow[] {
    return this.#db
      .prepare('SELECT * FROM audit_log ORDER BY created_at, rowid')
      .all()
      .map((row) => ({ id: str(row, 'id'), createdAt: int(row, 'created_at'), keyId: str(row, 'key_id'), iv: blob(row, 'iv'), ciphertext: blob(row, 'ciphertext') }));
  }

  /**
   * Deletes audit records and verification requests created before `cutoff`, overwriting their
   * bytes, then checkpoints and truncates the write-ahead log so no earlier copy stays in it.
   * Returns the count.
   */
  purgeBefore(cutoff: number): number {
    const a = this.#db.prepare('DELETE FROM audit_log WHERE created_at < ?').run(cutoff);
    const r = this.#db.prepare('DELETE FROM verification_requests WHERE created_at < ?').run(cutoff);
    const deleted = Number(a.changes) + Number(r.changes);
    if (deleted > 0) this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    return deleted;
  }

  /** The `secure_delete` setting (1 when deleted content is overwritten). */
  secureDelete(): number {
    const v = this.#db.prepare('PRAGMA secure_delete').get()?.['secure_delete'];
    return typeof v === 'bigint' ? Number(v) : Number(v ?? 0);
  }
}
