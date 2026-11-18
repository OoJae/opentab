/**
 * Refusals and failures with a stable snake_case code and an HTTP status.
 *
 * Messages are written for operators and clients. They never contain revealed attribute values,
 * presentation contents or key material, because they are returned in responses and logged.
 */

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 502 | 503 | 504;

export class VerifierError extends Error {
  override readonly name = 'VerifierError';
  /** Machine-readable reason, e.g. `credential_not_active`. */
  readonly code: string;
  readonly status: ErrorStatus;
  /** The verification service's own error or failure code, when the refusal came from it. */
  readonly upstreamCode: string | undefined;

  constructor(code: string, status: ErrorStatus, message: string, upstreamCode?: string) {
    super(message);
    this.code = code;
    this.status = status;
    this.upstreamCode = upstreamCode;
  }
}

/** Shorthand for a 422 refusal: the input is well formed but fails a check. */
export function refuse(code: string, message: string): VerifierError {
  return new VerifierError(code, 422, message);
}
