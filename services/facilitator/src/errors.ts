/**
 * The one error type every route maps to `{ error: "<snake_case_code>", message }`.
 */

/** HTTP status codes this service answers errors with. */
export type ErrorStatus = 400 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 502 | 503 | 504;

/** A rejection with a stable snake_case code; `status` is the HTTP status the route answers with. */
export class FacilitatorError extends Error {
  readonly code: string;
  readonly status: ErrorStatus;
  /** Extra JSON fields for the response body (for example a reject code or a transaction hash). */
  readonly details: Readonly<Record<string, string | number | null>>;

  constructor(code: string, status: ErrorStatus, message: string, details: Record<string, string | number | null> = {}) {
    super(message);
    this.name = 'FacilitatorError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** Shorthand for a 400 rejection of a malformed or disallowed request. */
export function badRequest(code: string, message: string): FacilitatorError {
  return new FacilitatorError(code, 400, message);
}

/** Shorthand for a 403 policy rejection (the request is well formed but we will not sponsor it). */
export function forbidden(code: string, message: string): FacilitatorError {
  return new FacilitatorError(code, 403, message);
}

/** The message of any thrown value, for logs and error bodies. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
