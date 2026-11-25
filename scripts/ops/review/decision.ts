/**
 * The operator's decision record for a human review (docs/runbooks/review.md). Its SHA-256, over
 * the exact file bytes, is the `evidence_hash` that `clearFlag` and `resolveDefault` put on chain
 * in `FlagCleared`, so anyone shown the record later can check it is the one the decision rested
 * on. The record stays with the operator, outside the repository: it is not published, and it must
 * not hold the requester's contact details or identity data (the review request's id points to
 * those in the indexer).
 *
 * Parsed strictly by hand: the scripts do not resolve zod (it is no root dependency), and the
 * record is small. Unknown fields are refused, because the hash covers them.
 */
import { createHash } from 'node:crypto';

export const DECISION_FORMAT = 'opentab-review-decision/v1';

/** The admin calls a review can end in (no_change ends in no call at all). */
export const DECISION_ACTIONS = ['clear_flag', 'resolve_default'] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];

export interface Decision {
  readonly format: typeof DECISION_FORMAT;
  readonly network: 'testnet';
  /** The bureau instance, `<index,subindex>`. */
  readonly bureau: string;
  /** The review request's id (the indexer's `reviews.id`), or the Bureau review skill's reference. */
  readonly reviewId: string;
  readonly action: DecisionAction;
  /** The standing key under review: the owner account (T0, base58) or the subject key (T1/T2, hex). */
  readonly standingKey: string;
  /** resolve_default only: the Defaulted tab returned to Active (decimal). */
  readonly tabId?: string;
  /** ISO 8601 UTC time of the decision. */
  readonly decidedAt: string;
  /** Who decided, as a role or initials: never a full name or contact. */
  readonly reviewer: string;
  /** Why, in the operator's words. */
  readonly reasons: string;
  /** Transactions the decision rests on (report, settlements), as 64-hex hashes. */
  readonly transactions: readonly string[];
}

export class DecisionError extends Error {
  override readonly name = 'DecisionError';
}

const U64 = /^(0|[1-9][0-9]{0,19})$/;
const ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const HEX32 = /^[0-9a-f]{64}$/;
const BUREAU = /^<\d{1,20},\d{1,20}>$/;
const REVIEW_ID = /^[A-Za-z0-9-]{1,64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const FIELDS = new Set(['format', 'network', 'bureau', 'reviewId', 'action', 'standingKey', 'tabId', 'decidedAt', 'reviewer', 'reasons', 'transactions']);

/**
 * What {@link decisionTemplate} writes where only the operator can write. A record that still
 * carries it was never filled in, and its hash must not go on chain as a decision. Matched in
 * capitals only, so ordinary prose ("asked us to fill in a form") is not refused.
 */
export const PLACEHOLDER = 'FILL IN';
const unfilled = (s: string): boolean => s.includes(PLACEHOLDER);

function text(o: Record<string, unknown>, field: string, ok: (s: string) => boolean, what: string): string {
  const v = o[field];
  if (typeof v !== 'string' || !ok(v)) throw new DecisionError(`${field}: ${what}`);
  return v;
}

/** Parses a decision record strictly (UTF-8 JSON, at most 64 KiB, no unknown field). */
export function parseDecision(bytes: Uint8Array): Decision {
  if (bytes.length > 64 * 1024) throw new DecisionError('the decision record is larger than 64 KiB');
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new DecisionError('the decision record is not UTF-8 JSON');
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new DecisionError('the decision record is not a JSON object');
  const o = json as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !FIELDS.has(k));
  if (unknown.length > 0) throw new DecisionError(`unknown field ${unknown[0]}`);
  text(o, 'format', (s) => s === DECISION_FORMAT, `must be ${DECISION_FORMAT}`);
  text(o, 'network', (s) => s === 'testnet', 'must be testnet');
  const action = text(o, 'action', (s) => (DECISION_ACTIONS as readonly string[]).includes(s), `one of ${DECISION_ACTIONS.join(', ')}`) as DecisionAction;
  const tabId = o.tabId === undefined ? undefined : text(o, 'tabId', (s) => U64.test(s) && BigInt(s) < 1n << 64n, 'a u64 decimal string');
  if (action === 'resolve_default' && tabId === undefined) throw new DecisionError('tabId: resolve_default names the tab');
  if (action === 'clear_flag' && tabId !== undefined) throw new DecisionError('tabId: clear_flag names no tab');
  const txs = o.transactions;
  if (!Array.isArray(txs) || txs.length > 64 || !txs.every((t) => typeof t === 'string' && HEX32.test(t))) {
    throw new DecisionError('transactions: at most 64 transaction hashes of 64 lowercase hex digits');
  }
  const decidedAt = text(o, 'decidedAt', (s) => ISO_UTC.test(s) && !Number.isNaN(Date.parse(s)), 'an ISO 8601 UTC time');
  for (const field of ['reviewer', 'reasons'] as const) {
    const v = o[field];
    if (typeof v === 'string' && unfilled(v)) throw new DecisionError(`${field}: still the template's "${PLACEHOLDER}" text; write the decision's own`);
  }
  return {
    format: DECISION_FORMAT,
    network: 'testnet',
    bureau: text(o, 'bureau', (s) => BUREAU.test(s), '`<index,subindex>`'),
    reviewId: text(o, 'reviewId', (s) => REVIEW_ID.test(s), 'letters, digits and dashes, at most 64'),
    action,
    standingKey: text(o, 'standingKey', (s) => ACCOUNT.test(s) || HEX32.test(s), 'a base58 account or 64 lowercase hex digits'),
    ...(tabId === undefined ? {} : { tabId }),
    decidedAt,
    reviewer: text(o, 'reviewer', (s) => s.trim().length > 0 && s.length <= 64, '1 to 64 characters (a role or initials)'),
    reasons: text(o, 'reasons', (s) => s.trim().length > 0 && s.length <= 4000, '1 to 4000 characters'),
    transactions: txs as string[],
  };
}

/** `evidence_hash`: SHA-256 of the exact bytes of the record file. */
export function evidenceHash(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash('sha256').update(bytes).digest());
}

/**
 * A record to fill in: the reasons and reviewer are the operator's to write ({@link parseDecision}
 * refuses the placeholder reasons), and `decidedAt` is the time the template was made, which the
 * operator sets to the time of the decision.
 */
export function decisionTemplate(o: {
  readonly bureau: string;
  readonly reviewId: string;
  readonly action: DecisionAction;
  readonly standingKey: string;
  readonly tabId?: string;
  readonly now: Date;
}): string {
  const record: Record<string, unknown> = {
    format: DECISION_FORMAT,
    network: 'testnet',
    bureau: o.bureau,
    reviewId: o.reviewId,
    action: o.action,
    standingKey: o.standingKey,
    ...(o.tabId === undefined ? {} : { tabId: o.tabId }),
    decidedAt: o.now.toISOString(),
    reviewer: 'OPERATOR',
    reasons: `${PLACEHOLDER}: what the request said, what the chain shows, and why this action.`,
    transactions: [],
  };
  return `${JSON.stringify(record, null, 2)}\n`;
}
