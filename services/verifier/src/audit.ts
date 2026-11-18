/**
 * Encrypted audit records for every attestation decision, with a retention purge.
 *
 * Each record is a closed set of fields ({@link AuditEntry}) holding ids, hashes and public
 * addresses only. Revealed attribute values and presentations are never part of it; the
 * presentation appears only as a SHA-256 of its canonical JSON. Records are sealed with
 * AES-256-GCM under a key read from a file outside the repository, with a random 96-bit IV and the
 * record id and time as associated data, so a row cannot be moved to another id undetected.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import type { CredentialType, TierNumber } from './policy.js';
import type { VerifierStore } from './store.js';

export interface AuditEntry {
  readonly event: 'attest';
  readonly outcome: 'issued' | 'refused';
  /** `ok` or the refusal code. */
  readonly code: string;
  readonly ci?: boolean;
  readonly vraTx?: string;
  readonly vaaTx?: string;
  readonly auditRecordId?: string;
  readonly termsHash?: string;
  readonly owner?: string;
  readonly tier?: TierNumber;
  readonly credentialType?: CredentialType;
  readonly statementsHash?: string;
  readonly credId?: string;
  readonly presentationHash?: string;
  /** HMAC subject key (T1/T2), never the values behind it. */
  readonly subjectKey?: string;
  readonly attestationHash?: string;
  readonly attestorKey?: string;
}

const AAD_PREFIX = 'opentab/verifier/audit/v1';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/** AES-256-GCM sealing for audit records. */
export class AuditCipher {
  readonly #key: Buffer;
  /** Short fingerprint of the key, stored per row so a rotated key is recognisable. */
  readonly keyId: string;

  constructor(key: Uint8Array) {
    if (key.length !== 32) throw new RangeError('the audit key must be 32 bytes');
    this.#key = Buffer.from(key);
    this.keyId = createHash('sha256').update('opentab/verifier/audit-key-id').update(this.#key).digest('hex').slice(0, 16);
  }

  seal(id: string, createdAt: number, plaintext: Uint8Array): { iv: Uint8Array; ciphertext: Uint8Array } {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv, { authTagLength: TAG_LENGTH });
    cipher.setAAD(Buffer.from(`${AAD_PREFIX}|${id}|${createdAt}`));
    const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { iv, ciphertext: body };
  }

  /** Throws when the key, id, time or ciphertext do not match. */
  open(id: string, createdAt: number, iv: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (ciphertext.length < TAG_LENGTH) throw new Error('audit ciphertext is truncated');
    const decipher = createDecipheriv('aes-256-gcm', this.#key, iv, { authTagLength: TAG_LENGTH });
    decipher.setAAD(Buffer.from(`${AAD_PREFIX}|${id}|${createdAt}`));
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LENGTH));
    return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_LENGTH)), decipher.final()]);
  }
}

export class AuditLog {
  readonly #store: VerifierStore;
  readonly #cipher: AuditCipher;
  readonly #now: () => number;
  readonly #retentionMs: number;

  constructor(store: VerifierStore, cipher: AuditCipher, now: () => number, retentionMs: number) {
    this.#store = store;
    this.#cipher = cipher;
    this.#now = now;
    this.#retentionMs = retentionMs;
  }

  /** Seals and stores an entry; returns its id. */
  record(entry: AuditEntry): string {
    const id = randomUUID();
    const createdAt = this.#now();
    const { iv, ciphertext } = this.#cipher.seal(id, createdAt, Buffer.from(JSON.stringify(entry), 'utf8'));
    this.#store.insertAudit({ id, createdAt, keyId: this.#cipher.keyId, iv, ciphertext });
    return id;
  }

  /** Decrypts one entry (operators and tests). */
  read(id: string): AuditEntry | null {
    const row = this.#store.getAudit(id);
    if (row === null) return null;
    return JSON.parse(Buffer.from(this.#cipher.open(row.id, row.createdAt, row.iv, row.ciphertext)).toString('utf8')) as AuditEntry;
  }

  /** Decrypts every stored entry, oldest first. */
  readAll(): AuditEntry[] {
    return this.#store.listAudit().map(
      (row) => JSON.parse(Buffer.from(this.#cipher.open(row.id, row.createdAt, row.iv, row.ciphertext)).toString('utf8')) as AuditEntry,
    );
  }

  /** Deletes audit records (and verification requests) older than the retention period. */
  purge(): number {
    return this.#store.purgeBefore(this.#now() - this.#retentionMs);
  }
}
