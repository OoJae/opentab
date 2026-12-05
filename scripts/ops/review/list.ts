/**
 * `review.ts list`: the review requests stored in the indexer's `indexer.reviews` table
 * (docs/runbooks/review.md, section 2), read-only. By default the open ones, oldest first (the order
 * to answer them in); `--all` lists every status, newest first. At most 500 are listed, and the
 * output says when there were more. Each entry is the id, when it was received and how long ago, the status, the
 * standing key and, once decided, the decision's transaction. The requester's `contact` is personal
 * data: the list says only whether one was given, never what it is. The free-text `reason` is
 * printed only with `--reasons`.
 *
 * The database is read with a read-only session (`default_transaction_read_only`), so the listing
 * cannot change a request; the runbook's SQL closes one.
 */

/**
 * The database URL `list` connects to. Under `railway run --service Postgres --` Railway sets both
 * DATABASE_PUBLIC_URL (the proxy a laptop can reach) and DATABASE_URL (the private
 * postgres.railway.internal, which only Railway's own network resolves), so the public one comes
 * first; DATABASE_URL alone is used where it is the only one (inside Railway, or set by hand).
 */
export function listDatabaseUrl(env: Readonly<Record<string, string | undefined>>): string | null {
  for (const name of ['DATABASE_PUBLIC_URL', 'DATABASE_URL'] as const) {
    const url = env[name];
    if (url !== undefined && url !== '') return url;
  }
  return null;
}

/** The query port: the indexer's `Queryable` shape (rows out, parameters in). */
export interface ReviewQueryable {
  query<T>(text: string, params?: readonly unknown[]): Promise<T[]>;
}

export interface ListOptions {
  /** Every status, not only `open`. */
  readonly all: boolean;
  /** Include the free-text reason. */
  readonly reasons: boolean;
  readonly nowMs: number;
  /** At most this many requests (default {@link LIST_LIMIT}). */
  readonly limit?: number;
}

/** The most requests one listing prints. */
export const LIST_LIMIT = 500;

export interface ReviewEntry {
  readonly id: string;
  readonly received: string;
  /** Hours since it was received, one decimal. */
  readonly ageHours: number;
  readonly status: string;
  readonly standingKey: string;
  /** The decision's transaction, once the request is closed with one (null otherwise, or before the column exists). */
  readonly txHash: string | null;
  /** Whether the requester left a contact (never the contact itself). */
  readonly contactGiven: boolean;
  readonly reason?: string;
}

interface Row {
  readonly id: string;
  readonly standing_key: string;
  readonly created_at_ms: string;
  readonly status: string;
  readonly has_contact: boolean;
  readonly tx_hash?: string | null;
  readonly reason?: string;
}

export interface ReviewList {
  readonly requests: readonly ReviewEntry[];
  /** `open`: oldest first, the order to answer them in; `all`: newest first. */
  readonly order: 'oldest first' | 'newest first';
  /** More requests matched than the limit: the ones past it are not listed. */
  readonly truncated: boolean;
}

/** The listing's SELECT: no `contact` column, only whether it is set. */
export function listSql(o: { readonly all: boolean; readonly reasons: boolean; readonly txHash: boolean }): string {
  const columns = [
    'id::text AS id',
    'standing_key',
    'created_at_ms::text AS created_at_ms',
    'status',
    "(contact IS NOT NULL AND contact <> '') AS has_contact",
    ...(o.txHash ? ['tx_hash'] : []),
    ...(o.reasons ? ['reason'] : []),
  ];
  const order = o.all ? 'ORDER BY created_at_ms DESC, id DESC' : 'ORDER BY created_at_ms, id';
  return `SELECT ${columns.join(', ')} FROM reviews${o.all ? '' : " WHERE status = 'open'"} ${order} LIMIT $1`;
}

/** The open requests oldest first, or (`all`) every request newest first, up to the limit. */
export async function listReviews(q: ReviewQueryable, o: ListOptions): Promise<ReviewList> {
  // tx_hash came with the indexer's migration 004; a database not yet migrated has no such column.
  const cols = await q.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'reviews'");
  const txHash = cols.some((c) => c.column_name === 'tx_hash');
  const limit = o.limit ?? LIST_LIMIT;
  // One row more than the limit tells whether any were left out.
  const rows = await q.query<Row>(listSql({ all: o.all, reasons: o.reasons, txHash }), [limit + 1]);
  const requests = rows.slice(0, limit).map((r) => {
    const at = Number(r.created_at_ms);
    return {
      id: r.id,
      received: new Date(at).toISOString(),
      ageHours: Math.round((o.nowMs - at) / 360_000) / 10,
      status: r.status,
      standingKey: r.standing_key,
      txHash: r.tx_hash ?? null,
      contactGiven: r.has_contact === true,
      ...(o.reasons && r.reason !== undefined ? { reason: r.reason } : {}),
    };
  });
  return { requests, order: o.all ? 'newest first' : 'oldest first', truncated: rows.length > limit };
}
