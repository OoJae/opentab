/**
 * Errors the seller SDK reports to buyers. Each carries a snake_case code, the HTTP status tab-gate
 * answers with, and optional JSON details (a corrective lane snapshot, a NoGo reason, ...).
 */
import { SPEND_NOGO_REASONS, type SpendNoGoReason } from '@opentab/codec';

/** HTTP statuses the SDK uses. */
export type SellerErrorStatus = 400 | 401 | 402 | 403 | 404 | 409 | 413 | 502 | 503;

export class SellerError extends Error {
  override readonly name = 'SellerError';
  readonly code: string;
  readonly status: SellerErrorStatus;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(status: SellerErrorStatus, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  /** The JSON error body: `{ error, message, ...details }`. */
  toJSON(): Record<string, unknown> {
    return { error: this.code, message: this.message, ...this.details };
  }
}

/** `OwnerDefaulted` -> `owner_defaulted`. */
export function snakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** A check_spend NoGo as a 403 refusal carrying the reason name and code. */
export function noGoError(reason: SpendNoGoReason): SellerError {
  const code = Number(Object.entries(SPEND_NOGO_REASONS).find(([, name]) => name === reason)?.[0]);
  return new SellerError(403, snakeCase(reason), `check_spend refused this tab: ${reason}`, { reason, reasonCode: code });
}
