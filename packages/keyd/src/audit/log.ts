/**
 * Append-only JSONL audit log with a hash chain. One line per signing decision:
 * `{ v, seq, time, method, keyName, keyId, keyType?, messageHash, outcome, error?, prev, hash }` where
 * `hash = hex(SHA-256(JCS(entry without hash)))` and `prev` is the previous entry's hash (64 zeros
 * for the first). It records key ids and message hashes only, never key material or messages.
 * Each append is fsynced before keyd releases the signature it records.
 *
 * Segments: once the log is {@link AUDIT_ROTATE_BYTES} or larger when keyd starts, keyd seals it
 * under a name with its last seq (`audit.jsonl` becomes `audit.<seq>.jsonl`, unchanged) and begins
 * a new log whose first entry (`rotated`) continues the chain: the next seq, and `prev` the sealed
 * log's last hash. The startup check reads only the current log; `verifyAuditChain` (`opentab-keyd
 * audit-verify`) checks the sealed segments beside it and every link between them.
 */
import { constants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fromUtf8, jcs, sha256, toHex } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import { ensurePrivateDir, exists, fsyncDir, readPrivateFile, writeFileAtomic } from '../fsutil.js';

export const AUDIT_OUTCOMES = ['signed', 'refused', 'resynced', 'started', 'recovered', 'rotated'] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface AuditRecord {
  method: string;
  keyName: string | null;
  /** hex H(serialize(ExternalKeyId)) of the key used. */
  keyId: string | null;
  /** `secp256k1` when the key used is an EVM key; absent for an ed25519 key (entries as before). */
  keyType?: 'secp256k1';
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
  /** Size of the log so far, bytes (sinks that keep one). */
  bytes?(): number;
}

export const AUDIT_GENESIS_HASH = '0'.repeat(64);
/** Largest audit log keyd reads (and verifies) at startup; a larger one is `audit_corrupt` (keyd warns from half of it). */
export const MAX_AUDIT_BYTES = 512 * 1024 * 1024;
/** keyd seals the audit log into a segment at startup once it is this large, and begins a new one. */
export const AUDIT_ROTATE_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 4096;

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const entrySchema = z.strictObject({
  v: z.literal(1),
  seq: z.number().int().min(1),
  time: z.string().max(40),
  method: z.string().max(64),
  keyName: z.string().max(64).nullable(),
  keyId: hex64.nullable(),
  keyType: z.literal('secp256k1').optional(),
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
    ...(record.keyType === undefined ? {} : { keyType: record.keyType }),
    messageHash: record.messageHash,
    outcome: record.outcome,
    ...(record.error === undefined ? {} : { error: record.error.slice(0, 200) }),
    prev: head.hash,
  };
  return { ...body, hash: auditEntryHash(body) };
}

export type AuditVerifyResult =
  /** `start`: the head the log continues (genesis for a whole log, a sealed segment's last entry for a later one). */
  | { ok: true; entries: number; start: AuditHead; head: AuditHead }
  | { ok: false; line: number; reason: string };

/**
 * Verifies a whole log text: each line parses, links to the previous hash, has the next seq and a
 * correct hash. The first line links to genesis, unless it is a `rotated` entry, which continues a
 * sealed segment (its seq and `prev` are that segment's next seq and last hash).
 */
export function verifyAuditText(text: string): AuditVerifyResult {
  let head: AuditHead = { seq: 0, hash: AUDIT_GENESIS_HASH };
  let start = head;
  if (text.length === 0) return { ok: true, entries: 0, start, head };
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
    if (i === 0 && entry.outcome === 'rotated' && entry.method === 'audit' && entry.seq > 1) {
      head = { seq: entry.seq - 1, hash: entry.prev };
      start = head;
    }
    if (entry.seq !== head.seq + 1) return { ok: false, line: n, reason: `expected seq ${head.seq + 1}, found ${entry.seq}` };
    if (entry.prev !== head.hash) return { ok: false, line: n, reason: 'prev does not match the previous entry hash' };
    if (auditEntryHash(entry) !== hash) return { ok: false, line: n, reason: 'the entry hash does not match its content' };
    head = { seq: entry.seq, hash };
  }
  return { ok: true, entries: lines.length, start, head };
}

/** Reads and verifies an audit log file (one segment; see {@link verifyAuditChain} for all of them). */
export async function verifyAuditLog(file: string): Promise<AuditVerifyResult> {
  return verifyAuditText(fromUtf8(await readPrivateFile(file, MAX_AUDIT_BYTES, 'audit_corrupt')));
}

/** Where the log `file` is sealed when its last entry is `seq`: `audit.jsonl` becomes `audit.<seq>.jsonl`. */
export function sealedSegmentPath(file: string, seq: number): string {
  const ext = path.extname(file);
  return path.join(path.dirname(file), `${path.basename(file, ext)}.${seq}${ext}`);
}

/** The sealed segments of the log `file` found beside it, oldest first. */
export async function sealedSegments(file: string): Promise<string[]> {
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  const escape = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escape(stem)}\\.([0-9]{1,15})${escape(ext)}$`);
  const found: { seq: number; file: string }[] = [];
  for (const name of await fsp.readdir(path.dirname(file))) {
    const m = re.exec(name);
    if (m !== null) found.push({ seq: Number(m[1]), file: path.join(path.dirname(file), name) });
  }
  return found.sort((a, b) => a.seq - b.seq).map((f) => f.file);
}

export interface AuditSegment {
  file: string;
  entries: number;
  start: AuditHead;
  head: AuditHead;
}

export type AuditChainResult =
  /** `start`: where the oldest segment present begins (genesis unless older segments were moved away). */
  | { ok: true; entries: number; start: AuditHead; head: AuditHead; segments: AuditSegment[] }
  | { ok: false; file: string; line: number; reason: string };

/**
 * Verifies the log `file` with the sealed segments beside it, oldest first: each segment on its
 * own, and that each one continues the one before it. Segments moved off the volume are not
 * needed: the oldest one present may continue a segment that is gone (`start` says where).
 */
export async function verifyAuditChain(file: string): Promise<AuditChainResult> {
  const files = await sealedSegments(file);
  if (await exists(file)) files.push(file);
  if (files.length === 0) return { ok: false, file, line: 0, reason: 'no audit log was found' };
  const segments: AuditSegment[] = [];
  for (const f of files) {
    const r = await verifyAuditLog(f);
    if (!r.ok) return { ok: false, file: f, line: r.line, reason: r.reason };
    const before = segments.at(-1)?.head;
    if (before !== undefined && (r.start.seq !== before.seq || r.start.hash !== before.hash)) {
      return { ok: false, file: f, line: 1, reason: `it does not continue the segment before it (seq ${before.seq})` };
    }
    segments.push({ file: f, entries: r.entries, start: r.start, head: r.head });
  }
  const entries = segments.reduce((n, sgm) => n + sgm.entries, 0);
  return { ok: true, entries, start: segments[0]!.start, head: segments.at(-1)!.head, segments };
}

/** link() errors of a file system without hard links: the log is then kept whole (not sealed). */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK']);

/**
 * Seals the log `file` (last entry `head`) as its segment and replaces it with a new log holding
 * one `rotated` entry that continues the chain. Each step is durable, and a start that crashed
 * part way repeats it: the segment is a second name for the same file until the new log replaces
 * the old name. Returns the new log's text, or null when the file system cannot link (nothing
 * changed; the log stays whole and `status` warns as it grows).
 */
async function seal(file: string, head: AuditHead, now: Date): Promise<string | null> {
  const sealed = sealedSegmentPath(file, head.seq);
  if (await exists(sealed)) {
    const [a, b] = await Promise.all([fsp.lstat(file), fsp.lstat(sealed)]);
    if (a.ino !== b.ino || a.dev !== b.dev) throw new KeydError('audit_corrupt', `${sealed} already exists and is not this log`);
  } else {
    try {
      await fsp.link(file, sealed);
    } catch (err) {
      if (NO_HARD_LINKS.has((err as NodeJS.ErrnoException).code ?? '')) return null;
      throw err;
    }
    await fsyncDir(path.dirname(file));
  }
  const entry = buildEntry(
    { method: 'audit', keyName: null, keyId: null, messageHash: null, outcome: 'rotated', error: `continues ${path.basename(sealed)}` },
    head,
    now,
  );
  const text = `${JSON.stringify(entry)}\n`;
  await writeFileAtomic(file, text);
  return text;
}

export interface FileAuditLogOptions {
  /** Seal the log at startup once it is this many bytes or more (default {@link AUDIT_ROTATE_BYTES}). */
  rotateAtBytes?: number;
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
  #bytes: number;

  private constructor(handle: fsp.FileHandle, head: AuditHead, now: () => Date, bytes: number) {
    this.#handle = handle;
    this.#head = head;
    this.#now = now;
    this.#bytes = bytes;
  }

  /**
   * Opens `file`, verifying the existing chain (a tampered log is `audit_corrupt`: keyd refuses to
   * start). A torn last line, left by a crash during an append whose signature was therefore never
   * released, is cut off and recorded with a `recovered` entry. A log of `rotateAtBytes` or more is
   * sealed first, and the new log continues its chain.
   */
  static async open(file: string, now: () => Date = () => new Date(), opts: FileAuditLogOptions = {}): Promise<FileAuditLog> {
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
    let result = verifyAuditText(text);
    if (!result.ok) throw new KeydError('audit_corrupt', `${file} line ${result.line}: ${result.reason}`);
    if (result.entries > 1 && Buffer.byteLength(text) >= (opts.rotateAtBytes ?? AUDIT_ROTATE_BYTES)) {
      const continued = await seal(file, result.head, now());
      if (continued !== null) {
        text = continued;
        result = verifyAuditText(text);
        if (!result.ok) throw new KeydError('internal', `the new audit log does not verify: ${result.reason}`);
      }
    }
    const handle = await fsp.open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    const log = new FileAuditLog(handle, result.head, now, Buffer.byteLength(text));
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

  bytes(): number {
    return this.#bytes;
  }

  append(record: AuditRecord): Promise<AuditEntry> {
    const written = this.#queue.then(async () => {
      const entry = buildEntry(record, this.#head, this.#now());
      const line = `${JSON.stringify(entry)}\n`;
      const size = Buffer.byteLength(line);
      if (size > MAX_LINE_BYTES) throw new KeydError('audit_failed', 'audit entry too large');
      await this.#handle.write(line);
      this.#bytes += size;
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
  #bytes = 0;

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
    this.#bytes += Buffer.byteLength(`${JSON.stringify(entry)}\n`);
    return entry;
  }

  bytes(): number {
    return this.#bytes;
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
