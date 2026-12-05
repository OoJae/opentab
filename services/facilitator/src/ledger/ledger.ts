/**
 * The EUR ledger: one row per sponsored, built or relayed transaction, with daily limits over
 * scopes of rows (per owner account, per fee payer, per kind), idempotency by request key, and the
 * paid calls each transaction settled.
 *
 * Budget checks and reservations are serialized in-process, so the service runs as one replica.
 */
import { canonicalAccount } from '../account.js';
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
  /** Milliseconds since the row last changed, by the database clock, when it was read. */
  readonly ageMs: number;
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

/**
 * The rows a daily limit counts: today's rows that are not released and match every field given.
 * `owner` matches every alias of the owner's account (the first 29 bytes of the address).
 */
export interface SpendScope {
  readonly owner?: string;
  readonly feePayer?: string;
  readonly kinds?: readonly TxKind[];
  readonly entrypoints?: readonly string[];
}

/** One daily microEUR limit {@link Ledger.reserve} enforces. */
export interface Limit {
  /** The 429 code a reservation that would pass the limit gets. */
  readonly code: 'owner_budget_exceeded' | 'global_cap_exceeded';
  /** The message of that 429. */
  readonly message: string;
  readonly microEur: bigint;
  readonly scope: SpendScope;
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
  /**
   * `/sponsor/build` rows: signed for a wallet to submit. The facilitator never learns whether the
   * wallet submitted them, so they are not in the on-chain counts or fees above; each counts against
   * the budgets of its day at its estimate.
   */
  readonly built: bigint;
  /** The estimates of today's built rows, microEUR (part of `todayMicroEur`). */
  readonly builtTodayMicroEur: bigint;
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
  age_ms: string;
}

const COLUMNS = `id::text, kind, request_key, request_hash, owner, sender, fee_payer, entrypoint, tx_hash, block_hash,
  status, energy_limit::text, energy_used::text, cost_micro_ccd::text, cost_micro_eur::text, amount_micro_ccd::text,
  paid_calls::text, error_code, response, day::text,
  GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - updated_at)) * 1000))::bigint::text AS age_ms`;

/** Rows that count against a budget (everything except released reservations). */
const COUNTED = "status <> 'released'";

/** Whether `row` is one of the rows `scope` counts (the day aside). */
function inScope(row: LedgerRow, scope: SpendScope): boolean {
  return (
    (scope.owner === undefined || canonicalAccount(row.owner) === canonicalAccount(scope.owner)) &&
    (scope.feePayer === undefined || row.feePayer === scope.feePayer) &&
    (scope.kinds === undefined || scope.kinds.includes(row.kind)) &&
    (scope.entrypoints === undefined || (row.entrypoint !== null && scope.entrypoints.includes(row.entrypoint)))
  );
}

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
    ageMs: Number(r.age_ms),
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
  /** Rows this process reserved that are not settled or released yet. */
  readonly #mine = new Set<string>();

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

  /** microEUR counted today over the rows `scope` selects. */
  async spentToday(scope: SpendScope): Promise<bigint> {
    const params: unknown[] = [utcDay(this.#now())];
    let where = `day = $1::date AND ${COUNTED}`;
    const placeholders = (values: readonly string[]): string =>
      values
        .map((v) => {
          params.push(v);
          return `$${params.length}`;
        })
        .join(', ');
    if (scope.owner !== undefined) {
      // Every alias of the account; a row without owner_key (written before migration 002, or by an
      // older process during a deploy) counts under its raw owner string.
      const [key, raw] = placeholders([canonicalAccount(scope.owner), scope.owner]).split(', ');
      where += ` AND (owner_key = ${key} OR (owner_key IS NULL AND owner = ${raw}))`;
    }
    if (scope.feePayer !== undefined) where += ` AND fee_payer = ${placeholders([scope.feePayer])}`;
    if (scope.kinds !== undefined) where += scope.kinds.length === 0 ? ' AND false' : ` AND kind IN (${placeholders(scope.kinds)})`;
    if (scope.entrypoints !== undefined) {
      where += scope.entrypoints.length === 0 ? ' AND false' : ` AND entrypoint IN (${placeholders(scope.entrypoints)})`;
    }
    const res = await this.#sql.query<{ total: string }>(
      `SELECT COALESCE(SUM(cost_micro_eur), 0)::text AS total FROM sponsored_tx WHERE ${where}`,
      params,
    );
    return BigInt(res.rows[0]?.total ?? '0');
  }

  /**
   * Throws the limit's 429 when `costMicroEur` more would pass any of `limits`. `replaced` is a row
   * the new one replaces (it no longer counts).
   */
  async checkLimits(limits: readonly Limit[], costMicroEur: bigint, replaced: LedgerRow | null = null): Promise<void> {
    const today = utcDay(this.#now());
    for (const limit of limits) {
      const counted = replaced !== null && replaced.status !== 'released' && replaced.day === today && inScope(replaced, limit.scope);
      const spent = (await this.spentToday(limit.scope)) - (counted ? replaced.costMicroEur : 0n);
      if (spent + costMicroEur > limit.microEur) throw new FacilitatorError(limit.code, 429, limit.message);
    }
  }

  /**
   * Checks the daily limits and inserts a `reserved` row (or, for `status = 'built'`, a built row).
   * A released row with the same key is replaced; any other row with the same key is a 409.
   * Throws the 429 of the first limit the reservation would pass.
   */
  reserve(r: Reservation, limits: readonly Limit[], status: 'reserved' | 'built' = 'reserved'): Promise<bigint> {
    return this.#budgetLock.run('budget', async () => {
      const existing = await this.find(r.requestKey);
      if (existing !== null && existing.status !== 'released' && !(status === 'built' && existing.status === 'built')) {
        throw new FacilitatorError('duplicate_request', 409, `request ${r.requestKey} is already recorded`);
      }
      // A replaced build of the same (sender, nonce) no longer counts: only one of them can execute.
      await this.checkLimits(limits, r.costMicroEur, existing?.status === 'built' ? existing : null);
      if (existing !== null) await this.#sql.query('DELETE FROM sponsored_tx WHERE id = $1', [existing.id.toString()]);
      const res = await this.#sql.query<{ id: string }>(
        `INSERT INTO sponsored_tx (kind, request_key, request_hash, owner, owner_key, sender, fee_payer, entrypoint, status,
           energy_limit, cost_micro_ccd, cost_micro_eur, amount_micro_ccd, paid_calls, day)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::date) RETURNING id::text`,
        [
          r.kind,
          r.requestKey,
          r.requestHash,
          r.owner,
          canonicalAccount(r.owner),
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
      if (status === 'reserved') this.#mine.add(id);
      return BigInt(id);
    });
  }

  /**
   * Whether this process reserved the row and has not settled or released it. A `reserved` row
   * another process wrote may still be in that process's hands (during a deploy the old process
   * keeps serving until the new one is healthy).
   */
  isMine(id: bigint): boolean {
    return this.#mine.has(id.toString());
  }

  /**
   * Records the hash of a reserved transaction just before it is sent (the row stays `reserved`).
   * If the process stops after the node took the transaction, a retry or the recovery at start
   * finds the hash and asks the node, instead of losing the transaction.
   *
   * Returns false when the row is no longer `reserved` (another process released it, for example
   * a recovery that ran while this one was still preparing): the caller must not send.
   */
  async sending(id: bigint, txHash: string): Promise<boolean> {
    const res = await this.#sql.query<{ id: string }>(
      `UPDATE sponsored_tx SET tx_hash = $2, updated_at = now() WHERE id = $1 AND status = 'reserved' RETURNING id::text`,
      [id.toString(), txHash],
    );
    if (res.rows.length > 0) return true;
    this.#mine.delete(id.toString());
    return false;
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

  /** Records that the reserved transaction was sent (or that the node has it). */
  async submitted(id: bigint, txHash: string): Promise<void> {
    await this.#sql.query(
      `UPDATE sponsored_tx SET status = 'submitted', tx_hash = $2, updated_at = now() WHERE id = $1`,
      [id.toString(), txHash],
    );
  }

  /** Records the on-chain outcome and the actual fee; the response is replayed to retries. */
  async settle(id: bigint, outcome: Outcome): Promise<void> {
    this.#mine.delete(id.toString());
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
   * recorded hash); it stops counting against any budget. Only a row still `reserved` is released,
   * and, when `txHash` is given (null included), only while the hash it records is still that one:
   * a row whose owner recorded a hash since the caller read it (it is about to send it, see
   * {@link sending}) is left alone. Returns whether the row was released.
   */
  async release(id: bigint, errorCode: string, txHash?: string | null): Promise<boolean> {
    this.#mine.delete(id.toString());
    const params: unknown[] = [id.toString(), errorCode];
    let where = `id = $1 AND status = 'reserved'`;
    if (txHash !== undefined) {
      params.push(txHash);
      where += ` AND tx_hash IS NOT DISTINCT FROM $3`;
    }
    const res = await this.#sql.query<{ id: string }>(
      `UPDATE sponsored_tx SET status = 'released', error_code = $2, updated_at = now() WHERE ${where} RETURNING id::text`,
      params,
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
      built: string;
      built_today: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('finalized', 'rejected'))::text AS on_chain,
         COUNT(*) FILTER (WHERE status = 'rejected')::text AS rejected,
         COALESCE(SUM(cost_micro_ccd) FILTER (WHERE status IN ('finalized', 'rejected')), 0)::text AS ccd,
         COALESCE(SUM(cost_micro_eur) FILTER (WHERE status IN ('finalized', 'rejected')), 0)::text AS eur,
         COALESCE(SUM(paid_calls) FILTER (WHERE status = 'finalized'), 0)::text AS calls,
         COALESCE(SUM(cost_micro_eur) FILTER (WHERE day = $1::date AND ${COUNTED}), 0)::text AS today,
         COUNT(*) FILTER (WHERE status = 'built')::text AS built,
         COALESCE(SUM(cost_micro_eur) FILTER (WHERE status = 'built' AND day = $1::date), 0)::text AS built_today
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
      built: BigInt(r.built),
      builtTodayMicroEur: BigInt(r.built_today),
    };
  }

  /** Cheap connectivity check for /healthz. */
  async ping(): Promise<void> {
    await this.#sql.query('SELECT 1');
  }
}
