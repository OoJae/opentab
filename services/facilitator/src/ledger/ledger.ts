/**
 * The EUR ledger: one row per sponsored, built or relayed transaction, with daily budgets per
 * owner and per fee payer, idempotency by request key, and the paid-calls counter.
 *
 * Budget checks and reservations are serialized in-process, so the service runs as one replica.
 */
import { FacilitatorError } from '../errors.js';
import { KeyedQueue } from '../queue.js';
import type { SqlClient } from './sql.js';

export type TxKind = 'exact' | 'redeem' | 'sponsor_submit' | 'sponsor_build' | 'relay';
export type TxStatus = 'reserved' | 'submitted' | 'finalized' | 'rejected' | 'built' | 'released';

export interface LedgerRow {
  readonly id: bigint;
  readonly kind: TxKind;
  readonly requestKey: string;
  readonly requestHash: string;
  readonly owner: string;
  readonly sender: string;
  readonly feePayer: string;
  readonly entrypoint: string | null;
  readonly txHash: string | null;
  readonly blockHash: string | null;
  readonly status: TxStatus;
  readonly energyLimit: bigint;
  readonly energyUsed: bigint | null;
  readonly costMicroCcd: bigint;
  readonly costMicroEur: bigint;
  readonly amountMicroCcd: bigint;
  readonly paidCalls: bigint;
  readonly errorCode: string | null;
  /** JSON text of the response an idempotent retry gets. */
  readonly response: string | null;
  readonly day: string;
}

/** A new row: the cost fields are the worst-case estimate until the outcome is recorded. */
export interface Reservation {
  readonly kind: TxKind;
  readonly requestKey: string;
  readonly requestHash: string;
  readonly owner: string;
  readonly sender: string;
  readonly feePayer: string;
  readonly entrypoint: string | null;
  readonly energyLimit: bigint;
  readonly costMicroCcd: bigint;
  readonly costMicroEur: bigint;
  readonly amountMicroCcd: bigint;
  readonly paidCalls: bigint;
}

/** Daily microEUR caps checked by {@link Ledger.reserve}. */
export interface Caps {
  /** Per budget owner per UTC day. */
  readonly ownerMicroEur: bigint;
  /** Per fee payer per UTC day: the global sponsor cap, or the relay cap. */
  readonly feePayerMicroEur: bigint;
}

/** The recorded result of a submitted transaction. */
export interface Outcome {
  readonly status: 'finalized' | 'rejected';
  readonly blockHash: string;
  readonly energyUsed: bigint;
  readonly costMicroCcd: bigint;
  readonly costMicroEur: bigint;
  readonly errorCode: string | null;
  readonly response: string;
}

/** Aggregates for /metrics. */
export interface LedgerTotals {
  readonly onChain: bigint;
  readonly rejected: bigint;
  readonly costMicroCcd: bigint;
  readonly costMicroEur: bigint;
  readonly paidCalls: bigint;
  readonly todayMicroEur: bigint;
}

interface RawRow {
  id: string;
  kind: TxKind;
  request_key: string;
  request_hash: string;
  owner: string;
  sender: string;
  fee_payer: string;
  entrypoint: string | null;
  tx_hash: string | null;
  block_hash: string | null;
  status: TxStatus;
  energy_limit: string;
  energy_used: string | null;
  cost_micro_ccd: string;
  cost_micro_eur: string;
  amount_micro_ccd: string;
  paid_calls: string;
  error_code: string | null;
  response: string | null;
  day: string;
}

const COLUMNS = `id::text, kind, request_key, request_hash, owner, sender, fee_payer, entrypoint, tx_hash, block_hash,
  status, energy_limit::text, energy_used::text, cost_micro_ccd::text, cost_micro_eur::text, amount_micro_ccd::text,
  paid_calls::text, error_code, response, day::text`;

/** Rows that count against a budget (everything except released reservations). */
const COUNTED = "status <> 'released'";

function toRow(r: RawRow): LedgerRow {
  return {
    id: BigInt(r.id),
    kind: r.kind,
    requestKey: r.request_key,
    requestHash: r.request_hash,
    owner: r.owner,
    sender: r.sender,
    feePayer: r.fee_payer,
    entrypoint: r.entrypoint,
    txHash: r.tx_hash,
    blockHash: r.block_hash,
    status: r.status,
    energyLimit: BigInt(r.energy_limit),
    energyUsed: r.energy_used === null ? null : BigInt(r.energy_used),
    costMicroCcd: BigInt(r.cost_micro_ccd),
    costMicroEur: BigInt(r.cost_micro_eur),
    amountMicroCcd: BigInt(r.amount_micro_ccd),
    paidCalls: BigInt(r.paid_calls),
    errorCode: r.error_code,
    response: r.response,
    day: r.day,
  };
}

/** UTC calendar day of `date`, `YYYY-MM-DD`. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export class Ledger {
  readonly #sql: SqlClient;
  readonly #now: () => Date;
  /** Serializes budget check + insert. */
  readonly #budgetLock = new KeyedQueue(Number.MAX_SAFE_INTEGER);

  constructor(sql: SqlClient, now: () => Date = () => new Date()) {
    this.#sql = sql;
    this.#now = now;
  }

  async find(requestKey: string): Promise<LedgerRow | null> {
    const res = await this.#sql.query<RawRow>(`SELECT ${COLUMNS} FROM sponsored_tx WHERE request_key = $1`, [requestKey]);
    const row = res.rows[0];
    return row === undefined ? null : toRow(row);
  }

  async findByTxHash(txHash: string): Promise<LedgerRow | null> {
    const res = await this.#sql.query<RawRow>(`SELECT ${COLUMNS} FROM sponsored_tx WHERE tx_hash = $1`, [txHash]);
    const row = res.rows[0];
    return row === undefined ? null : toRow(row);
  }

  /** microEUR counted today for an owner and/or fee payer. */
  async spentToday(filter: { owner?: string; feePayer?: string }): Promise<bigint> {
    const params: unknown[] = [utcDay(this.#now())];
    let where = `day = $1::date AND ${COUNTED}`;
    if (filter.owner !== undefined) {
      params.push(filter.owner);
      where += ` AND owner = $${params.length}`;
    }
    if (filter.feePayer !== undefined) {
      params.push(filter.feePayer);
      where += ` AND fee_payer = $${params.length}`;
    }
    const res = await this.#sql.query<{ total: string }>(
      `SELECT COALESCE(SUM(cost_micro_eur), 0)::text AS total FROM sponsored_tx WHERE ${where}`,
      params,
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  /**
   * Checks the daily caps and inserts a `reserved` row (or, for `status = 'built'`, a built row).
   * A released row with the same key is replaced; any other row with the same key is a 409.
   * Throws 429 `owner_budget_exceeded` or `global_cap_exceeded`.
   */
  reserve(r: Reservation, caps: Caps, status: 'reserved' | 'built' = 'reserved'): Promise<bigint> {
    return this.#budgetLock.run('budget', async () => {
      const existing = await this.find(r.requestKey);
      if (existing !== null && existing.status !== 'released' && !(status === 'built' && existing.status === 'built')) {
        throw new FacilitatorError('duplicate_request', 409, `request ${r.requestKey} is already recorded`);
      }
      // A replaced build of the same (sender, nonce) no longer counts: only one of them can execute.
      const replacedCost = existing !== null && existing.status === 'built' ? existing.costMicroEur : 0n;
      const owner = (await this.spentToday({ owner: r.owner })) - (existing?.owner === r.owner ? replacedCost : 0n);
      if (owner + r.costMicroEur > caps.ownerMicroEur) {
        throw new FacilitatorError('owner_budget_exceeded', 429, `daily sponsorship budget of ${r.owner} is used up`);
      }
      const payer = (await this.spentToday({ feePayer: r.feePayer })) - (existing?.feePayer === r.feePayer ? replacedCost : 0n);
      if (payer + r.costMicroEur > caps.feePayerMicroEur) {
        throw new FacilitatorError('global_cap_exceeded', 429, `daily cap of fee payer ${r.feePayer} is used up`);
      }
      if (existing !== null) await this.#sql.query('DELETE FROM sponsored_tx WHERE id = $1', [existing.id.toString()]);
      const res = await this.#sql.query<{ id: string }>(
        `INSERT INTO sponsored_tx (kind, request_key, request_hash, owner, sender, fee_payer, entrypoint, status,
           energy_limit, cost_micro_ccd, cost_micro_eur, amount_micro_ccd, paid_calls, day)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::date) RETURNING id::text`,
        [
          r.kind,
          r.requestKey,
          r.requestHash,
          r.owner,
          r.sender,
          r.feePayer,
          r.entrypoint,
          status,
          r.energyLimit.toString(),
          r.costMicroCcd.toString(),
          r.costMicroEur.toString(),
          r.amountMicroCcd.toString(),
          r.paidCalls.toString(),
          utcDay(this.#now()),
        ],
      );
      const id = res.rows[0]?.id;
      if (id === undefined) throw new Error('ledger insert returned no id');
      return BigInt(id);
    });
  }

  /**
   * Records the hash of a reserved transaction just before it is sent (the row stays `reserved`).
   * If the process stops after the node took the transaction, a retry or the recovery at start
   * finds the hash and asks the node, instead of losing the transaction.
   */
  async sending(id: bigint, txHash: string): Promise<void> {
    await this.#sql.query(`UPDATE sponsored_tx SET tx_hash = $2, updated_at = now() WHERE id = $1 AND status = 'reserved'`, [
      id.toString(),
      txHash,
    ]);
  }

  /** Rows of `kinds` that are `reserved` or `submitted` (a stopped process may have left them), oldest first. */
  async unfinished(kinds: readonly TxKind[]): Promise<LedgerRow[]> {
    if (kinds.length === 0) return [];
    const placeholders = kinds.map((_, i) => `$${i + 1}`).join(', ');
    const res = await this.#sql.query<RawRow>(
      `SELECT ${COLUMNS} FROM sponsored_tx WHERE status IN ('reserved', 'submitted') AND kind IN (${placeholders}) ORDER BY id`,
      [...kinds],
    );
    return res.rows.map(toRow);
  }

  /** Records that the reserved transaction was sent. */
  async submitted(id: bigint, txHash: string): Promise<void> {
    await this.#sql.query(
      `UPDATE sponsored_tx SET status = 'submitted', tx_hash = $2, updated_at = now() WHERE id = $1`,
      [id.toString(), txHash],
    );
  }

  /** Records the on-chain outcome and the actual fee; the response is replayed to retries. */
  async settle(id: bigint, outcome: Outcome): Promise<void> {
    await this.#sql.query(
      `UPDATE sponsored_tx SET status = $2, block_hash = $3, energy_used = $4, cost_micro_ccd = $5, cost_micro_eur = $6,
         error_code = $7, response = $8, updated_at = now() WHERE id = $1`,
      [
        id.toString(),
        outcome.status,
        outcome.blockHash,
        outcome.energyUsed.toString(),
        outcome.costMicroCcd.toString(),
        outcome.costMicroEur.toString(),
        outcome.errorCode,
        outcome.response,
      ],
    );
  }

  /** Stores the response of a built transaction (a retry of the same build gets it back). */
  async saveResponse(id: bigint, response: string): Promise<void> {
    await this.#sql.query(`UPDATE sponsored_tx SET response = $2, updated_at = now() WHERE id = $1`, [id.toString(), response]);
  }

  /**
   * Releases a reservation that never reached the chain (never sent, or the node does not know its
   * recorded hash); it stops counting against any budget.
   */
  async release(id: bigint, errorCode: string): Promise<void> {
    await this.#sql.query(
      `UPDATE sponsored_tx SET status = 'released', error_code = $2, updated_at = now() WHERE id = $1 AND status = 'reserved'`,
      [id.toString(), errorCode],
    );
  }

  /** Adds paid calls to a sponsored transaction (tab-gate reports calls it served). False if unknown. */
  async addPaidCalls(txHash: string, calls: bigint): Promise<boolean> {
    const res = await this.#sql.query<{ id: string }>(
      `UPDATE sponsored_tx SET paid_calls = paid_calls + $2, updated_at = now()
       WHERE tx_hash = $1 AND status IN ('finalized', 'rejected') RETURNING id::text`,
      [txHash, calls.toString()],
    );
    return res.rows.length > 0;
  }

  async totals(): Promise<LedgerTotals> {
    const res = await this.#sql.query<{
      on_chain: string;
      rejected: string;
      ccd: string;
      eur: string;
      calls: string;
      today: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('finalized', 'rejected'))::text AS on_chain,
         COUNT(*) FILTER (WHERE status = 'rejected')::text AS rejected,
         COALESCE(SUM(cost_micro_ccd) FILTER (WHERE status IN ('finalized', 'rejected')), 0)::text AS ccd,
         COALESCE(SUM(cost_micro_eur) FILTER (WHERE status IN ('finalized', 'rejected')), 0)::text AS eur,
         COALESCE(SUM(paid_calls) FILTER (WHERE status = 'finalized'), 0)::text AS calls,
         COALESCE(SUM(cost_micro_eur) FILTER (WHERE day = $1::date AND ${COUNTED}), 0)::text AS today
       FROM sponsored_tx`,
      [utcDay(this.#now())],
    );
    const r = res.rows[0];
    if (r === undefined) throw new Error('ledger totals returned no row');
    return {
      onChain: BigInt(r.on_chain),
      rejected: BigInt(r.rejected),
      costMicroCcd: BigInt(r.ccd),
      costMicroEur: BigInt(r.eur),
      paidCalls: BigInt(r.calls),
      todayMicroEur: BigInt(r.today),
    };
  }

  /** Cheap connectivity check for /healthz. */
  async ping(): Promise<void> {
    await this.#sql.query('SELECT 1');
  }
}
