/**
 * The default {@link SellerStore}: one SQLite file through Node's built-in `node:sqlite`.
 *
 * Receipts are money, so the database runs in WAL mode with `synchronous = FULL`: a receipt the
 * engine has handed out is on disk. Calls are unique by commitmentId and by (tab, lane, seq). Process
 * epochs come from an AUTOINCREMENT key, so a new one is always later than every earlier one; calls
 * claimed before epochs existed read as epoch 0.
 * SQLite integers are signed 64-bit; ids, sequence numbers and times beyond 2^63 - 1 are refused
 * rather than wrapped, and amounts are stored as decimal text.
 */
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import type {
  CallRecord,
  ClaimMark,
  ClaimResult,
  NewCall,
  ReceiptRecord,
  ReportRecord,
  SellerStore,
  StoredResponse,
  VoucherRecord,
} from './types.js';

const I64_MAX = (1n << 63n) - 1n;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
  commitment_id BLOB PRIMARY KEY CHECK (length(commitment_id) = 32),
  tab_id INTEGER NOT NULL,
  lane INTEGER NOT NULL CHECK (lane BETWEEN 0 AND 65535),
  seq INTEGER NOT NULL,
  voucher_issued_at INTEGER NOT NULL,
  voucher BLOB NOT NULL,
  voucher_sig BLOB NOT NULL CHECK (length(voucher_sig) = 64),
  reserved TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  receipt BLOB,
  receipt_sig BLOB,
  receipt_issued_at INTEGER,
  response_status INTEGER,
  response_type TEXT,
  response_body BLOB,
  epoch INTEGER NOT NULL DEFAULT 0,
  UNIQUE (tab_id, lane, seq)
) STRICT;
CREATE INDEX IF NOT EXISTS calls_by_voucher_time ON calls (tab_id, voucher_issued_at);
CREATE INDEX IF NOT EXISTS calls_pending ON calls (tab_id) WHERE receipt IS NULL;
CREATE TABLE IF NOT EXISTS retired_tabs (
  tab_id INTEGER PRIMARY KEY,
  retired_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tab_id INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  proven TEXT NOT NULL,
  vouchers_hash BLOB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('submitted', 'failed')),
  tx_hash TEXT,
  block_hash TEXT,
  error TEXT,
  at INTEGER NOT NULL,
  error_code TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS reports_by_tab ON reports (tab_id, id);
CREATE TABLE IF NOT EXISTS epochs (
  epoch INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at INTEGER NOT NULL
) STRICT;
`;

const CALL_COLUMNS = `commitment_id, tab_id, lane, seq, voucher_issued_at, voucher, voucher_sig, reserved, claimed_at, epoch,
  receipt, receipt_sig, receipt_issued_at, response_status, response_type, response_body`;

type Row = Record<string, SQLOutputValue>;

/** Binds a non-negative bigint as a SQLite INTEGER, refusing values that do not fit. */
function i64(value: bigint, what: string): bigint {
  if (value < 0n || value > I64_MAX) throw new RangeError(`${what} does not fit a SQLite integer: ${value}`);
  return value;
}

function big(row: Row, col: string): bigint {
  const v = row[col];
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  throw new TypeError(`column ${col} is not an integer`);
}

function num(row: Row, col: string): number {
  const v = big(row, col);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new TypeError(`column ${col} is too large`);
  return Number(v);
}

function bytes(row: Row, col: string): Uint8Array {
  const v = row[col];
  if (v instanceof Uint8Array) return Uint8Array.from(v);
  throw new TypeError(`column ${col} is not a blob`);
}

function text(row: Row, col: string): string {
  const v = row[col];
  if (typeof v === 'string') return v;
  throw new TypeError(`column ${col} is not text`);
}

function nullableText(row: Row, col: string): string | null {
  return row[col] === null ? null : text(row, col);
}

function decimal(row: Row, col: string): bigint {
  const t = text(row, col);
  if (!/^(0|[1-9][0-9]*)$/.test(t)) throw new TypeError(`column ${col} is not a decimal amount`);
  return BigInt(t);
}

function receiptOf(row: Row): ReceiptRecord | null {
  if (row['receipt'] === null) return null;
  return {
    tabId: big(row, 'tab_id'),
    lane: num(row, 'lane'),
    seq: big(row, 'seq'),
    bytes: bytes(row, 'receipt'),
    sig: bytes(row, 'receipt_sig'),
    issuedAt: big(row, 'receipt_issued_at'),
    voucher: bytes(row, 'voucher'),
    voucherSig: bytes(row, 'voucher_sig'),
  };
}

function responseOf(row: Row): StoredResponse | null {
  if (row['response_body'] === null) return null;
  return {
    status: num(row, 'response_status'),
    contentType: nullableText(row, 'response_type'),
    body: bytes(row, 'response_body'),
  };
}

function callOf(row: Row): CallRecord {
  return {
    commitmentId: bytes(row, 'commitment_id'),
    tabId: big(row, 'tab_id'),
    lane: num(row, 'lane'),
    seq: big(row, 'seq'),
    voucherIssuedAt: big(row, 'voucher_issued_at'),
    voucher: bytes(row, 'voucher'),
    voucherSig: bytes(row, 'voucher_sig'),
    reserved: decimal(row, 'reserved'),
    claimedAt: big(row, 'claimed_at'),
    epoch: big(row, 'epoch'),
    receipt: receiptOf(row),
    response: responseOf(row),
  };
}

export class SqliteSellerStore implements SellerStore {
  readonly #db: DatabaseSync;
  readonly #stmts = new Map<string, StatementSync>();

  /** Opens (and creates) the store at `path`; `':memory:'` gives a throwaway database. */
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    this.#db.exec(SCHEMA);
    // Stores created before `error_code` existed get the column (NULL for their old rows).
    const columns = this.#db.prepare('PRAGMA table_info(reports)').all() as Row[];
    if (!columns.some((c) => c['name'] === 'error_code')) this.#db.exec('ALTER TABLE reports ADD COLUMN error_code TEXT');
    // Stores created before process epochs existed: their calls read as epoch 0, before every epoch opened since.
    const callColumns = this.#db.prepare('PRAGMA table_info(calls)').all() as Row[];
    if (!callColumns.some((c) => c['name'] === 'epoch')) this.#db.exec('ALTER TABLE calls ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0');
  }

  #stmt(sql: string): StatementSync {
    let s = this.#stmts.get(sql);
    if (s === undefined) {
      s = this.#db.prepare(sql);
      s.setReadBigInts(true);
      this.#stmts.set(sql, s);
    }
    return s;
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#stmt(sql).get(...params) as Row | undefined;
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#stmt(sql).all(...params) as Row[];
  }

  #run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.#stmt(sql).run(...params).changes);
  }

  async findCall(commitmentId: Uint8Array): Promise<CallRecord | null> {
    const row = this.#get(`SELECT ${CALL_COLUMNS} FROM calls WHERE commitment_id = ?`, commitmentId);
    return row === undefined ? null : callOf(row);
  }

  async lastReceipts(tabId: bigint, before?: bigint): Promise<ReceiptRecord[]> {
    const rows = this.#all(
      `SELECT ${CALL_COLUMNS} FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY lane ORDER BY seq DESC) AS rn
         FROM calls WHERE tab_id = ? AND receipt IS NOT NULL AND voucher_issued_at < ?
       ) WHERE rn = 1 ORDER BY lane`,
      i64(tabId, 'tab id'),
      before === undefined ? I64_MAX : i64(before, 'before'),
    );
    return rows.map((r) => receiptOf(r)).filter((r): r is ReceiptRecord => r !== null);
  }

  async pendingCalls(tabId: bigint): Promise<CallRecord[]> {
    return this.#all(
      `SELECT ${CALL_COLUMNS} FROM calls WHERE tab_id = ? AND receipt IS NULL ORDER BY lane`,
      i64(tabId, 'tab id'),
    ).map(callOf);
  }

  async openEpoch(startedAt: bigint): Promise<bigint> {
    return BigInt(this.#stmt('INSERT INTO epochs (started_at) VALUES (?)').run(i64(startedAt, 'epoch start')).lastInsertRowid);
  }

  async pendingBefore(epoch: bigint): Promise<number> {
    const row = this.#get('SELECT COUNT(*) AS n FROM calls WHERE receipt IS NULL AND epoch < ?', i64(epoch, 'epoch'));
    return row === undefined ? 0 : num(row, 'n');
  }

  async claim(call: NewCall): Promise<ClaimResult> {
    const changes = this.#run(
      `INSERT INTO calls (commitment_id, tab_id, lane, seq, voucher_issued_at, voucher, voucher_sig, reserved, claimed_at, epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      call.commitmentId,
      i64(call.tabId, 'tab id'),
      call.lane,
      i64(call.seq, 'seq'),
      i64(call.voucherIssuedAt, 'voucher issued_at'),
      call.voucher,
      call.voucherSig,
      call.reserved.toString(),
      i64(call.claimedAt, 'claimed_at'),
      i64(call.epoch, 'epoch'),
    );
    if (changes === 1) return { kind: 'claimed' };
    const row =
      this.#get(`SELECT ${CALL_COLUMNS} FROM calls WHERE commitment_id = ?`, call.commitmentId) ??
      this.#get(`SELECT ${CALL_COLUMNS} FROM calls WHERE tab_id = ? AND lane = ? AND seq = ?`, call.tabId, call.lane, call.seq);
    if (row === undefined) throw new Error('claim conflicted but no conflicting call was found');
    return { kind: 'taken', existing: callOf(row) };
  }

  async reclaim(commitmentId: Uint8Array, from: ClaimMark, to: ClaimMark): Promise<boolean> {
    return (
      this.#run(
        `UPDATE calls SET claimed_at = ?, epoch = ?
         WHERE commitment_id = ? AND receipt IS NULL AND claimed_at = ? AND epoch = ?`,
        i64(to.claimedAt, 'claimed_at'),
        i64(to.epoch, 'epoch'),
        commitmentId,
        i64(from.claimedAt, 'claimed_at'),
        i64(from.epoch, 'epoch'),
      ) === 1
    );
  }

  async complete(commitmentId: Uint8Array, receipt: ReceiptRecord, response: StoredResponse | null): Promise<CallRecord> {
    this.#run(
      `UPDATE calls SET receipt = ?, receipt_sig = ?, receipt_issued_at = ?, response_status = ?, response_type = ?,
         response_body = ? WHERE commitment_id = ? AND receipt IS NULL`,
      receipt.bytes,
      receipt.sig,
      i64(receipt.issuedAt, 'receipt issued_at'),
      response?.status ?? null,
      response?.contentType ?? null,
      response?.body ?? null,
      commitmentId,
    );
    const stored = await this.findCall(commitmentId);
    if (stored === null || stored.receipt === null) throw new Error('complete: no such call');
    return stored;
  }

  async highestVouchers(tabId: bigint, from: bigint, to: bigint): Promise<VoucherRecord[]> {
    if (to < from) return [];
    return this.#all(
      `SELECT lane, seq, voucher, voucher_sig FROM (
         SELECT lane, seq, voucher, voucher_sig, ROW_NUMBER() OVER (PARTITION BY lane ORDER BY seq DESC) AS rn
         FROM calls WHERE tab_id = ? AND voucher_issued_at >= ? AND voucher_issued_at <= ?
       ) WHERE rn = 1 ORDER BY lane`,
      i64(tabId, 'tab id'),
      i64(from, 'from'),
      to > I64_MAX ? I64_MAX : i64(to, 'to'),
    ).map((r) => ({ lane: num(r, 'lane'), seq: big(r, 'seq'), voucher: bytes(r, 'voucher'), sig: bytes(r, 'voucher_sig') }));
  }

  async trackedTabs(): Promise<bigint[]> {
    return this.#all(
      'SELECT DISTINCT tab_id FROM calls WHERE tab_id NOT IN (SELECT tab_id FROM retired_tabs) ORDER BY tab_id',
    ).map((r) => big(r, 'tab_id'));
  }

  async retireTab(tabId: bigint): Promise<void> {
    this.#run(
      'INSERT OR IGNORE INTO retired_tabs (tab_id, retired_at) VALUES (?, ?)',
      i64(tabId, 'tab id'),
      BigInt(Date.now()),
    );
  }

  async recordReport(report: ReportRecord): Promise<void> {
    this.#run(
      `INSERT INTO reports (tab_id, cycle, proven, vouchers_hash, status, tx_hash, block_hash, error, at, error_code)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      i64(report.tabId, 'tab id'),
      report.cycle,
      report.proven.toString(),
      report.vouchersHash,
      report.status,
      report.txHash,
      report.blockHash,
      report.error,
      i64(report.at, 'report time'),
      report.errorCode,
    );
  }

  async reports(tabId: bigint): Promise<ReportRecord[]> {
    return this.#all(
      'SELECT tab_id, cycle, proven, vouchers_hash, status, tx_hash, block_hash, error, error_code, at FROM reports WHERE tab_id = ? ORDER BY id',
      i64(tabId, 'tab id'),
    ).map((r) => {
      const status = text(r, 'status');
      if (status !== 'submitted' && status !== 'failed') throw new TypeError(`unknown report status ${status}`);
      return {
        tabId: big(r, 'tab_id'),
        cycle: num(r, 'cycle'),
        proven: decimal(r, 'proven'),
        vouchersHash: bytes(r, 'vouchers_hash'),
        status,
        txHash: nullableText(r, 'tx_hash'),
        blockHash: nullableText(r, 'block_hash'),
        error: nullableText(r, 'error'),
        errorCode: nullableText(r, 'error_code'),
        at: big(r, 'at'),
      };
    });
  }

  /** Closes the database. */
  close(): void {
    this.#stmts.clear();
    this.#db.close();
  }
}
