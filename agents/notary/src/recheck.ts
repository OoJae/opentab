/**
 * `POST /v1/recheck/:token` (free): after the owner hosted the repaired bytes and signed
 * setAgentURI, lint the registered card again (local recomputation) and ask the hosted
 * check-badge. The hosted verdict is reported next to the local one; it never decides.
 */
import { type AgentView, agentBadge } from '@opentab/registry';
import { type LintReport, lintSubject } from './lint.js';
import { resolveSubject, type SubjectDeps } from './subject.js';

/** The hosted check-badge (`network=testnet`). */
export type HostedBadgeCheck = (badge: string) => Promise<{ readonly badgeValid: boolean; readonly issues: readonly string[] }>;

export interface RecheckResult {
  readonly token: string;
  readonly lint: Pick<LintReport, 'pass' | 'failed' | 'warnings' | 'card'>;
  readonly hosted: { readonly badgeValid: boolean; readonly issues: readonly string[] } | null;
  /** Why the hosted check is missing, when it is. */
  readonly hostedError: string | null;
}

/** `agent`: the token's registry record when the caller has just read it (not read again). */
export async function recheck(token: bigint, deps: SubjectDeps & { readonly hosted: HostedBadgeCheck | null }, agent?: AgentView | null): Promise<RecheckResult> {
  const report = lintSubject(await resolveSubject({ token: token.toString() }, deps, agent === undefined ? {} : { agent }));
  let hosted: RecheckResult['hosted'] = null;
  let hostedError: string | null = deps.hosted === null ? 'not configured' : null;
  if (deps.hosted !== null) {
    try {
      const v = await deps.hosted(agentBadge(token));
      hosted = { badgeValid: v.badgeValid, issues: v.issues.slice(0, 32).map((i) => i.slice(0, 500)) };
    } catch (e) {
      hostedError = e instanceof Error && e.name === 'RateLimitedError' ? 'rate limited; try again later' : 'the hosted check-badge did not answer';
    }
  }
  return { token: token.toString(), lint: { pass: report.pass, failed: report.failed, warnings: report.warnings, card: report.card }, hosted, hostedError };
}
