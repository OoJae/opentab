/**
 * Errors the buyer SDK raises. Each carries a snake_case code; refusals that came from a seller or
 * the facilitator also carry the HTTP status and the error body's details.
 */
export class ClientError extends Error {
  override readonly name = 'ClientError';
  readonly code: string;
  /** HTTP status of the remote answer that caused it, when there was one. */
  readonly status: number | null;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, opts: { status?: number; details?: Record<string, unknown>; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.code = code;
    this.status = opts.status ?? null;
    this.details = opts.details ?? {};
  }
}
