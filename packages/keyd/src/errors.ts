/**
 * Machine-readable keyd error codes (snake_case). The core throws them, the daemon returns them in
 * `error.data.error`, and the client rethrows them as the same {@link KeydError}.
 */
export const KEYD_ERROR_CODES = [
  // request shape
  'invalid_params',
  'invalid_message',
  'unknown_key',
  'role_forbidden',
  'ci_key_misuse',
  // a method the key's type does not sign (a secp256k1 buyer key and signCard)
  'key_type_unsupported',
  // message context
  'wrong_network',
  'wrong_bureau',
  'clock_skew',
  'expired',
  // voucher and close policy
  'tab_unknown',
  'lane_out_of_range',
  'lane_unsynced',
  'seq_not_next',
  'acked_mismatch',
  'prev_receipt_mismatch',
  'over_tab_limit',
  'over_cycle_budget',
  'over_price_cap',
  'over_limit_cap',
  'cycle_closed',
  'cycle_out_of_range',
  'close_mismatch',
  'close_incomplete',
  'close_total_mismatch',
  // limit raises
  'not_tab_seller',
  // a method this keyd was not configured to serve (signCard on a daemon without KEYD_SIGN_CARDS=1)
  'method_disabled',
  // resync
  'receipt_bad_signature',
  'receipt_mismatch',
  'stale_receipt',
  // durability and files
  'persist_failed',
  'audit_failed',
  'state_corrupt',
  'audit_corrupt',
  'key_file_invalid',
  'insecure_permissions',
  // transport
  'message_too_large',
  'too_many_requests',
  'unavailable',
  'internal',
] as const;

export type KeydErrorCode = (typeof KEYD_ERROR_CODES)[number];

const CODES: ReadonlySet<string> = new Set(KEYD_ERROR_CODES);

export function isKeydErrorCode(code: unknown): code is KeydErrorCode {
  return typeof code === 'string' && CODES.has(code);
}

export class KeydError extends Error {
  readonly code: KeydErrorCode;

  constructor(code: KeydErrorCode, message: string) {
    super(message);
    this.name = 'KeydError';
    this.code = code;
  }
}

/** Throws `KeydError(code, message)` unless `condition` holds. */
export function ensure(condition: boolean, code: KeydErrorCode, message: string): asserts condition {
  if (!condition) throw new KeydError(code, message);
}
