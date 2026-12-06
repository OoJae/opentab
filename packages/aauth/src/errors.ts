/** Why an AAuth token or signature was not accepted, or a token could not be had. */
export const AAUTH_ERROR_CODES = [
  // the request's signature headers
  'missing_signature',
  'malformed_signature',
  'unsupported_scheme',
  'missing_components',
  'unsupported_component',
  'stale_signature',
  'digest_mismatch',
  'bad_signature',
  // the agent token
  'malformed_token',
  'unsupported_token',
  'unknown_issuer',
  'unknown_key',
  'bad_token_signature',
  'token_expired',
  'token_not_yet_valid',
  'bad_claims',
  // the provider
  'provider_unavailable',
  'provider_metadata_invalid',
  'enrol_refused',
  'signer_refused',
] as const;

export type AAuthErrorCode = (typeof AAUTH_ERROR_CODES)[number];

export class AAuthError extends Error {
  override readonly name = 'AAuthError';
  readonly code: AAuthErrorCode;
  /** The provider's answer to a refused enrolment: its HTTP status and `reason`, when it gave one. */
  readonly status: number | undefined;
  readonly reason: string | undefined;

  constructor(code: AAuthErrorCode, message: string, extra: { readonly status?: number; readonly reason?: string } = {}) {
    super(message);
    this.code = code;
    this.status = extra.status;
    this.reason = extra.reason;
  }
}

/** The AAuth error code of `e`, or `internal` for anything else. */
export function aauthErrorCode(e: unknown): AAuthErrorCode | 'internal' {
  return e instanceof AAuthError ? e.code : 'internal';
}
