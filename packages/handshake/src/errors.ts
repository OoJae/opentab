/**
 * Error codes of the ccd-agent-auth/v1-lite handshake.
 *
 * Responder codes carry the HTTP status the seller answers with; the body is
 * `{ error: <code>, message }`. Initiator codes are raised by the buyer before or after the
 * exchange and never travel on the wire.
 */

/** Codes the seller (responder) sends, with their HTTP status. */
export const RESPONDER_ERRORS = Object.freeze({
  method_not_allowed: 405,
  unsupported_media_type: 415,
  body_too_large: 413,
  rate_limited: 429,
  malformed_json: 400,
  non_canonical_json: 400,
  invalid_hello: 400,
  invalid_window: 400,
  expired: 401,
  iat_in_future: 401,
  bad_signature: 401,
  wrong_audience_badge: 403,
  wrong_audience_url: 403,
  replayed_nonce: 409,
  line_not_found: 403,
  key_mismatch: 403,
  badge_line_mismatch: 403,
  line_not_active: 403,
  line_expired: 403,
  owner_defaulted: 403,
  agent_revoked: 403,
  owner_changed: 403,
  key_revoked_or_displaced: 403,
  badge_invalid: 403,
  owner_credential_expired: 403,
  url_not_in_card: 403,
  same_owner: 403,
  tier_too_low: 403,
  standing_too_low: 403,
  lanes_out_of_range: 422,
  cycle_out_of_range: 422,
  limit_out_of_range: 422,
  line_full: 422,
  daily_budget_exhausted: 429,
  replay_cache_full: 503,
  replay_store_unavailable: 503,
  chain_unavailable: 503,
  registry_changed: 503,
  card_unavailable: 503,
  card_signature_invalid: 503,
  seller_not_registered: 503,
  seller_key_mismatch: 503,
  seller_key_not_bound: 503,
  seller_not_active: 503,
  seller_owner_changed: 503,
  seller_wallet_changed: 503,
  internal_error: 500,
} as const);

export type ResponderErrorCode = keyof typeof RESPONDER_ERRORS;

/** Codes only the buyer (initiator) raises. */
export const INITIATOR_ERROR_CODES = Object.freeze([
  'invalid_request',
  'invalid_url',
  'signer_key_invalid',
  'signer_failed',
  'seller_key_invalid',
  'seller_agent_not_active',
  'seller_badge_invalid',
  'seller_card_signature_invalid',
  'pay_to_mismatch',
  'price_above_cap',
  'transport_error',
  'seller_rejected',
  'invalid_accept',
  'hello_hash_mismatch',
  'bad_accept_signature',
  'accept_time_invalid',
  'invalid_agreement',
  'bad_agreement_signature',
  'agreement_mismatch',
] as const);

export type InitiatorErrorCode = (typeof INITIATOR_ERROR_CODES)[number];
export type HandshakeErrorCode = ResponderErrorCode | InitiatorErrorCode;

/** What a seller answered when it refused a hello (initiator side, code `seller_rejected`). */
export interface RemoteError {
  readonly status: number;
  /** The seller's snake_case code, or `null` when its error body was unreadable. */
  readonly code: string | null;
  readonly message: string | null;
}

export interface HandshakeErrorOptions {
  readonly remote?: RemoteError;
  /** Optional link the seller adds to `owner_defaulted` (an explanation page). */
  readonly explain?: string;
  /** For `rate_limited`: when to retry, sent as `Retry-After`. */
  readonly retryAfterSec?: number;
  readonly cause?: unknown;
}

/** Every handshake failure, on either side. */
export class HandshakeError extends Error {
  override readonly name = 'HandshakeError';
  readonly code: HandshakeErrorCode;
  readonly remote: RemoteError | undefined;
  readonly explain: string | undefined;
  readonly retryAfterSec: number | undefined;

  constructor(code: HandshakeErrorCode, message: string, options: HandshakeErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.remote = options.remote;
    this.explain = options.explain;
    this.retryAfterSec = options.retryAfterSec;
  }

  /** The HTTP status a responder answers with; 500 for initiator-only codes. */
  get httpStatus(): number {
    return isResponderCode(this.code) ? RESPONDER_ERRORS[this.code] : 500;
  }
}

export function isResponderCode(code: string): code is ResponderErrorCode {
  return Object.hasOwn(RESPONDER_ERRORS, code);
}
