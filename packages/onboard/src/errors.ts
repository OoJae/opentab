/**
 * Onboarding errors. Every refusal carries a snake_case code that callers (the CLI, the
 * registration scripts) print and match on.
 */
export const ONBOARD_ERROR_CODES = [
  'invalid_input',
  'wallet_is_owner',
  'wrong_network',
  'mcp_mismatch',
  'card_invalid',
  'badge_invalid',
  'dry_run_failed',
  'tx_failed',
  'tx_unexpected',
  'tx_expired',
  'key_taken',
  'key_mismatch',
  'not_owner',
  'step_blocked',
  'too_many_attempts',
  'plan_invalid',
  'chain_unavailable',
  'no_account',
] as const;

export type OnboardErrorCode = (typeof ONBOARD_ERROR_CODES)[number];

export class OnboardError extends Error {
  override readonly name = 'OnboardError';
  readonly code: OnboardErrorCode;

  constructor(code: OnboardErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** The code of an {@link OnboardError}, or `error` for anything else. */
export function errorCode(err: unknown): string {
  return err instanceof OnboardError ? err.code : 'error';
}

/** A one-line message for any thrown value. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
