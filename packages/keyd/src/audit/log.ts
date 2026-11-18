/**
 * Append-only JSONL audit log with a hash chain. One line per signing decision:
 * `{ v, seq, time, method, keyName, keyId, messageHash, outcome, error?, prev, hash }` where
 * `hash = hex(SHA-256(JCS(entry without hash)))` and `prev` is the previous entry's hash (64 zeros
 * for the first). It records key ids and message hashes only, never key material or messages.
 * Each append is fsynced before keyd releases the signature it records.
 */
import { constants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fromUtf8, jcs, sha256, toHex } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import { ensurePrivateDir, exists, readPrivateFile } from '../fsutil.js';

export const AUDIT_OUTCOMES = ['signed', 'refused', 'resynced', 'started', 'recovered'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface AuditRecord {
  method: string;
  keyName: string | null;
  /** hex H(serialize(ExternalKeyId)) of the key used. */
  keyId: string | null;
  /** hex SHA-256 of the exact signing preimage (or of the receipt for a resync). */
  messageHash: string | null;
  outcome: AuditOutcome;
  /** Error code for refusals, or a short note for `started`/`recovered`. */
  error?: string;
}

export interface AuditEntry extends AuditRecord {
  v: 1;
  seq: number;
  /** ISO 8601. */
  time: string;
  prev: string;
  hash: string;
}

export interface AuditHead {
  /** seq of the last entry (0 when empty). */
  seq: number;
  /** hash of the last entry (64 zeros when empty). */
  hash: string;
}

/** Where keyd records every signing decision. */
export interface AuditSink {
  append(record: AuditRecord): Promise<AuditEntry>;
  head(): AuditHead;
  close(): Promise<void>;
}

export const AUDIT_GENESIS_HASH = '0'.repeat(64);
const MAX_AUDIT_BYTES = 512 * 1024 * 1024;
const MAX_LINE_BYTES = 4096;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const entrySchema = z.strictObject({
  v: z.literal(1),
  seq: z.number().int().min(1),
  time: z.string().max(40),
  method: z.string().max(64),
  keyName: z.string().max(64).nullable(),
  keyId: hex64.nullable(),
  messageHash: hex64.nullable(),
  outcome: z.enum(AUDIT_OUTCOMES),
  error: z.string().max(200).optional(),
  prev: hex64,
  hash: hex64,
});

/** hex SHA-256(JCS(entry without `hash`)). */
export function auditEntryHash(entry: Omit<AuditEntry, 'hash'>): string {
  return toHex(sha256(jcs(entry)));
}

function buildEntry(record: AuditRecord, head: AuditHead, time: Date): AuditEntry {
  const body: Omit<AuditEntry, 'hash'> = {
    v: 1,
    seq: head.seq + 1,
    time: time.toISOString(),
    method: record.method,
    keyName: record.keyName,
    keyId: record.keyId,
    messageHash: record.messageHash,
    outcome: record.outcome,
    ...(record.error === undefined ? {} : { error: record.error.slice(0, 200) }),
    prev: head.hash,
  };
  return { ...body, hash: auditEntryHash(body) };
}

export type AuditVerifyResult =
  | { ok: true; entries: number; head: AuditHead }
  | { ok: false; line: number; reason: string };

/** Verifies a whole log text: each line parses, links to the previous hash, has the next seq and a correct hash. */
export function verifyAuditText(text: string): AuditVerifyResult {
  let head: AuditHead = { seq: 0, hash: AUDIT_GENESIS_HASH };
  if (text.length === 0) return { ok: true, entries: 0, head };
  if (!text.endsWith('\n')) return { ok: false, line: text.split('\n').length, reason: 'the last line is incomplete' };
  const lines = text.slice(0, -1).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    let json: unknown;
    try {
      json = JSON.parse(lines[i] ?? '');
    } catch {
      return { ok: false, line: n, reason: 'not valid JSON' };
    }
    const parsed = entrySchema.safeParse(json);
    if (!parsed.success) return { ok: false, line: n, reason: 'not an audit entry' };
    const { hash, ...rest } = parsed.data;
    const entry = rest as Omit<AuditEntry, 'hash'>;
    if (entry.seq !== head.seq + 1) return { ok: false, line: n, reason: `expected seq ${head.seq + 1}, found ${entry.seq}` };
    if (entry.prev !== head.hash) return { ok: false, line: n, reason: 'prev does not match the previous entry hash' };
    if (auditEntryHash(entry) !== hash) return { ok: false, line: n, reason: 'the entry hash does not match its content' };
    head = { seq: entry.seq, hash };
  }
  return { ok: true, entries: lines.length, head };
}

/** Reads and verifies an audit log file. */
export async function verifyAuditLog(file: string): Promise<AuditVerifyResult> {
  return verifyAuditText(fromUtf8(await readPrivateFile(file, MAX_AUDIT_BYTES, 'audit_corrupt')));
}

/**
 * The JSONL audit log on disk (mode 0600 in a private directory). Entries are chained and written
 * in call order; each append resolves only after an fsync that covers its line. Appends waiting
 * for the disk share one fsync (group sync), so concurrent signatures do not queue on each other's.
 */
export class FileAuditLog implements AuditSink {
  readonly #handle: fsp.FileHandle;
  readonly #now: () => Date;
  #head: AuditHead;
  #queue: Promise<unknown> = Promise.resolve();
  /** Lines written so far, and how many of them an fsync covers. */
  #written = 0;
  #synced = 0;
  #syncing: Promise<void> | null = null;

  private constructor(handle: fsp.FileHandle, head: AuditHead, now: () => Date) {
    this.#handle = handle;
    this.#head = head;
    this.#now = now;
  }

  /**
   * Opens `file`, verifying the existing chain (a tampered log is `audit_corrupt`: keyd refuses to
   * start). A torn last line, left by a crash during an append whose signature was therefore never
   * released, is cut off and recorded with a `recovered` entry.
   */
  static async open(file: string, now: () => Date = () => new Date()): Promise<FileAuditLog> {
    await ensurePrivateDir(path.dirname(file));
    let text = '';
    let tornBytes = 0;
    if (await exists(file)) {
      text = fromUtf8(await readPrivateFile(file, MAX_AUDIT_BYTES, 'audit_corrupt'));
      if (text.length > 0 && !text.endsWith('\n')) {
        const keep = text.lastIndexOf('\n') + 1;
        tornBytes = Buffer.byteLength(text.slice(keep));
        text = text.slice(0, keep);
        await fsp.truncate(file, Buffer.byteLength(text));
      }
    }
    const result = verifyAuditText(text);
    if (!result.ok) throw new KeydError('audit_corrupt', `${file} line ${result.line}: ${result.reason}`);
    const handle = await fsp.open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const log = new FileAuditLog(handle, result.head, now);
    if (tornBytes > 0) {
      await log.append({
        method: 'audit',
        keyName: null,
        keyId: null,
        messageHash: null,
        outcome: 'recovered',
        error: `cut ${tornBytes} bytes of a torn last line`,
      });
    }
    return log;
  }

  head(): AuditHead {
    return this.#head;
  }

  append(record: AuditRecord): Promise<AuditEntry> {
    const written = this.#queue.then(async () => {
      const entry = buildEntry(record, this.#head, this.#now());
      const line = `${JSON.stringify(entry)}\n`;
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new KeydError('audit_failed', 'audit entry too large');
      await this.#handle.write(line);
      this.#head = { seq: entry.seq, hash: entry.hash };
      return { entry, line: ++this.#written };
    });
    this.#queue = written.catch(() => undefined);
    return written.then(async ({ entry, line }) => {
      await this.#durable(line);
      return entry;
    });
  }

  /** Waits until an fsync covers the first `line` lines; one fsync serves every waiting append. */
  async #durable(line: number): Promise<void> {
    while (this.#synced < line) {
      this.#syncing ??= (async () => {
        const covered = this.#written;
        try {
          await this.#handle.sync();
          this.#synced = covered;
        } finally {
          this.#syncing = null;
        }
      })();
      await this.#syncing;
    }
  }

  async close(): Promise<void> {
    await this.#queue;
    await this.#syncing;
    await this.#handle.close();
  }
}

/** An in-memory chain with the same entries, for tests and in-process signers. */
export class MemoryAuditLog implements AuditSink {
  readonly #entries: AuditEntry[] = [];
  readonly #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  head(): AuditHead {
    const last = this.#entries.at(-1);
    return last === undefined ? { seq: 0, hash: AUDIT_GENESIS_HASH } : { seq: last.seq, hash: last.hash };
  }

  async append(record: AuditRecord): Promise<AuditEntry> {
    const entry = buildEntry(record, this.head(), this.#now());
    this.#entries.push(entry);
    return entry;
  }

  /** A copy of every entry so far. */
  entries(): AuditEntry[] {
    return this.#entries.map((e) => ({ ...e }));
  }

  /** The log as JSONL text (what FileAuditLog would have written). */
  text(): string {
    return this.#entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  }

  async close(): Promise<void> {}
}
