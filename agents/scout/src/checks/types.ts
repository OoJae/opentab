/**
 * The shape every readiness check returns. `facts` are short sentences Scout writes itself (never
 * text copied from a card or a seller), so they can go into reports and model prompts as they are.
 */
export type CheckStatus = 'pass' | 'warn' | 'fail' | 'unknown' | 'n/a';

export const CHECK_IDS = [
  'badge_valid',
  'pay_to_wallet',
  'cis8_binding',
  'recent_changes',
  'agent_uri_safety',
  'a2a_conformance',
  'credential_valid_to',
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export interface CheckResult {
  readonly id: CheckId;
  readonly status: CheckStatus;
  readonly facts: readonly string[];
}
