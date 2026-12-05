/**
 * The delivery state of x402 `exact` payments (`exact.ts`), per payment id (the SHA-256 of the
 * JCS form of the signed payload):
 *
 * - `pending`: sent to the facilitator's `/settle`, outcome not known to this gate (no answer, or a
 *   transfer submitted but not confirmed). The next request with that payment asks `/settle` again,
 *   which replays or resumes the facilitator's record.
 * - `settled`: the facilitator settled it, and its call has not been delivered. The next request
 *   with that payment is served once, without settling again.
 * - `delivered`: its one call was answered (the whole answer was handed to the HTTP server). Every
 *   later request with it gets the settlement and no upstream call.
 *
 * A record only moves forward (pending, settled, delivered), and a settlement transaction pays for
 * at most one delivered call. Delivered records are kept for good: forgetting one would let its
 * payment, which the facilitator reports settled for good, be served again.
 *
 * Each record keeps the `binding` of the request that created it (the SHA-256 of the JCS form of
 * the whole payment header, `exactPaymentBinding`): the signed transfer, and so the payment id, is
 * public once it is on chain, while the rest of the header (the buyer's payment identifier) is not.
 * `exact.ts` redeems or resumes a record only for a request with the same binding.
 */
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';

export type ExactDeliveryState = 'pending' | 'settled' | 'delivered';

export interface ExactDeliveryRecord {
  readonly paymentId: string;
  readonly state: ExactDeliveryState;
  /** The settlement transaction (lowercase), once known. */
  readonly transaction: string | null;
  /** The `PAYMENT-RESPONSE` value (base64 SettleResponse), once settled. */
  readonly settlement: string | null;
  /** When the record last changed, ms. */
  readonly updatedAt: number;
  /** The binding of the header that created the record (64 lowercase hex characters); null when none was given. */
  readonly binding: string | null;
}

export interface ExactDeliveryStore {
  get(paymentId: string): ExactDeliveryRecord | null;
  /**
   * The payment was sent to `/settle` and its outcome is not known; a settled or delivered record is
   * left as it is. `binding` is kept from the first call that gives one.
   */
  pending(paymentId: string, transaction: string | null, at: number, binding?: string | null): void;
  /** The facilitator settled the payment; a delivered record is left as it is. A binding already recorded is kept. */
  settled(paymentId: string, transaction: string | null, settlement: string, at: number, binding?: string | null): void;
  /**
   * Whether {@link ExactDeliveryStore.deliver} would succeed now: the payment is settled and not
   * delivered, and its settlement transaction paid for no other delivered call. Changes nothing.
   */
  deliverable(paymentId: string): boolean;
  /**
   * Marks a settled payment's call delivered. False when the payment is not settled-and-undelivered,
   * or its settlement transaction already paid for another delivered call.
   */
  deliver(paymentId: string, at: number): boolean;
  /** Drops a pending record: the facilitator refused the payment and nothing reached the chain. */
  forget(paymentId: string): void;
}

const PAYMENT_ID = /^[0-9a-f]{64}$/;

function checkId(paymentId: string): void {
  if (!PAYMENT_ID.test(paymentId)) throw new RangeError('an exact payment id is 64 lowercase hex characters');
}

function checkBinding(binding: string | null): string | null {
  if (binding !== null && !PAYMENT_ID.test(binding)) throw new RangeError('an exact payment binding is 64 lowercase hex characters');
  return binding;
}

function txKey(transaction: string | null): string | null {
  return transaction === null || transaction === '' ? null : transaction.toLowerCase();
}

/** In memory: for tests and embedders; a restart forgets every record (`main.ts` uses SQLite). */
export class MemoryExactDeliveryStore implements ExactDeliveryStore {
  readonly #records = new Map<string, ExactDeliveryRecord>();
  /** Delivered payment by settlement transaction. */
  readonly #deliveredTx = new Map<string, string>();

  get(paymentId: string): ExactDeliveryRecord | null {
    return this.#records.get(paymentId) ?? null;
  }

  pending(paymentId: string, transaction: string | null, at: number, binding: string | null = null): void {
    checkId(paymentId);
    checkBinding(binding);
    const r = this.#records.get(paymentId);
    if (r !== undefined && r.state !== 'pending') return;
    this.#records.set(paymentId, {
      paymentId,
      state: 'pending',
      transaction: txKey(transaction) ?? r?.transaction ?? null,
      settlement: null,
      updatedAt: at,
      binding: r?.binding ?? binding,
    });
  }

  settled(paymentId: string, transaction: string | null, settlement: string, at: number, binding: string | null = null): void {
    checkId(paymentId);
    checkBinding(binding);
    const r = this.#records.get(paymentId);
    if (r?.state === 'delivered') return;
    this.#records.set(paymentId, { paymentId, state: 'settled', transaction: txKey(transaction), settlement, updatedAt: at, binding: r?.binding ?? binding });
  }

  deliverable(paymentId: string): boolean {
    const r = this.#records.get(paymentId);
    return r?.state === 'settled' && (r.transaction === null || !this.#deliveredTx.has(r.transaction));
  }

  deliver(paymentId: string, at: number): boolean {
    const r = this.#records.get(paymentId);
    if (r?.state !== 'settled') return false;
    if (r.transaction !== null) {
      if (this.#deliveredTx.has(r.transaction)) return false;
      this.#deliveredTx.set(r.transaction, paymentId);
    }
    this.#records.set(paymentId, { ...r, state: 'delivered', updatedAt: at });
    return true;
  }

  forget(paymentId: string): void {
    if (this.#records.get(paymentId)?.state === 'pending') this.#records.delete(paymentId);
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tabgate_exact_payments (
  payment_id TEXT PRIMARY KEY CHECK (length(payment_id) = 64),
  state TEXT NOT NULL CHECK (state IN ('pending', 'settled', 'delivered')),
  tx_hash TEXT,
  settlement TEXT,
  updated_at INTEGER NOT NULL,
  binding TEXT CHECK (binding IS NULL OR length(binding) = 64)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS tabgate_exact_delivered_tx ON tabgate_exact_payments (tx_hash) WHERE state = 'delivered' AND tx_hash IS NOT NULL;
`;

/**
 * One table (`tabgate_exact_payments`) in a SQLite file, through Node's built-in `node:sqlite`:
 * `main.ts` opens the seller store's file (`STORE_PATH`) with its own connection, so the delivery
 * state lives on the same volume as the receipts. WAL mode with `synchronous = FULL`: a settlement
 * recorded here is on disk before the call is served.
 */
export class SqliteExactDeliveryStore implements ExactDeliveryStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path, { timeout: 5_000 });
    try {
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.#db.exec(SCHEMA);
      // A table written before records kept their binding: its records have none (and are never redeemed).
      const columns = this.#db.prepare('PRAGMA table_info(tabgate_exact_payments)').all();
      if (!columns.some((c) => c['name'] === 'binding')) this.#db.exec('ALTER TABLE tabgate_exact_payments ADD COLUMN binding TEXT');
    } catch (e) {
      this.#db.close();
      throw e;
    }
  }

  get(paymentId: string): ExactDeliveryRecord | null {
    const row = this.#db.prepare('SELECT payment_id, state, tx_hash, settlement, updated_at, binding FROM tabgate_exact_payments WHERE payment_id = ?').get(paymentId);
    return row === undefined ? null : fromRow(row);
  }

  pending(paymentId: string, transaction: string | null, at: number, binding: string | null = null): void {
    checkId(paymentId);
    this.#db
      .prepare(
        `INSERT INTO tabgate_exact_payments (payment_id, state, tx_hash, settlement, updated_at, binding) VALUES (?, 'pending', ?, NULL, ?, ?)
         ON CONFLICT (payment_id) DO UPDATE SET tx_hash = coalesce(excluded.tx_hash, tx_hash), updated_at = excluded.updated_at,
           binding = coalesce(binding, excluded.binding) WHERE state = 'pending'`,
      )
      .run(paymentId, txKey(transaction), at, checkBinding(binding));
  }

  settled(paymentId: string, transaction: string | null, settlement: string, at: number, binding: string | null = null): void {
    checkId(paymentId);
    this.#db
      .prepare(
        `INSERT INTO tabgate_exact_payments (payment_id, state, tx_hash, settlement, updated_at, binding) VALUES (?, 'settled', ?, ?, ?, ?)
         ON CONFLICT (payment_id) DO UPDATE SET state = 'settled', tx_hash = excluded.tx_hash, settlement = excluded.settlement, updated_at = excluded.updated_at,
           binding = coalesce(binding, excluded.binding)
         WHERE state != 'delivered'`,
      )
      .run(paymentId, txKey(transaction), settlement, at, checkBinding(binding));
  }

  deliverable(paymentId: string): boolean {
    const row = this.#db
      .prepare(
        `SELECT 1 AS ok FROM tabgate_exact_payments p WHERE p.payment_id = ? AND p.state = 'settled'
           AND (p.tx_hash IS NULL OR NOT EXISTS (
             SELECT 1 FROM tabgate_exact_payments d WHERE d.tx_hash = p.tx_hash AND d.state = 'delivered'))`,
      )
      .get(paymentId);
    return row !== undefined;
  }

  deliver(paymentId: string, at: number): boolean {
    try {
      const done = this.#db
        .prepare(`UPDATE tabgate_exact_payments SET state = 'delivered', updated_at = ? WHERE payment_id = ? AND state = 'settled'`)
        .run(at, paymentId);
      return Number(done.changes) === 1;
    } catch (e) {
      // The transaction already paid for another delivered call (the partial unique index).
      if ((e as { errcode?: unknown }).errcode === 2067 || /UNIQUE constraint failed/.test(String((e as Error).message))) return false;
      throw e;
    }
  }

  forget(paymentId: string): void {
    this.#db.prepare(`DELETE FROM tabgate_exact_payments WHERE payment_id = ? AND state = 'pending'`).run(paymentId);
  }

  close(): void {
    this.#db.close();
  }
}

function fromRow(row: Record<string, SQLOutputValue>): ExactDeliveryRecord {
  const text = (v: SQLOutputValue): string | null => (typeof v === 'string' ? v : null);
  return {
    paymentId: String(row['payment_id']),
    state: String(row['state']) as ExactDeliveryState,
    transaction: text(row['tx_hash'] ?? null),
    settlement: text(row['settlement'] ?? null),
    updatedAt: Number(row['updated_at']),
    binding: text(row['binding'] ?? null),
  };
}
