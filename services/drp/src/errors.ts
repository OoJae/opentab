/**
 * Errors of the DRP-1 builder, verifier and HTTP handler. `code` is a stable snake_case string;
 * messages never contain personal data (no account addresses, credential ids or AR shares).
 */
export const DRP_ERROR_STATUS = Object.freeze({
  invalid_case: 400,
  invalid_pack: 400,
  invalid_key: 400,
  unauthorized: 401,
  claimant_mismatch: 403,
  not_claimant_tab: 403,
  replayed: 409,
  unknown_seller: 422,
  unknown_tab: 422,
  unknown_line: 422,
  report_not_found: 422,
  no_malpractice_pattern: 422,
  chain_unavailable: 503,
  replay_store_full: 503,
  anchor_failed: 502,
} as const);

export type DrpErrorCode = keyof typeof DRP_ERROR_STATUS;

export class DrpError extends Error {
  override readonly name = 'DrpError';
  readonly code: DrpErrorCode;

  constructor(code: DrpErrorCode, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.code = code;
  }

  /** The HTTP status the handler answers with. */
  get status(): number {
    return DRP_ERROR_STATUS[this.code];
  }
}
