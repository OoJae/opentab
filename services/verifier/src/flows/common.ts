/** Checks shared by the request, verify and attest flows. */
import type { AccountEvidence } from '@opentab/registry';
import { statementsHash, toHex } from '@opentab/codec';
import type { VerifierDeps } from '../deps.js';
import { refuse, VerifierError } from '../errors.js';
import type { RequestedClaim } from '../policy.js';
import type { PendingRequest } from '../store.js';
import type { DecodedTerms } from '../terms.js';

/**
 * The buyer agent is Active and owned by the terms' owner, and the owner account is not an
 * identity's initial account. Returns the owner's credential evidence.
 */
export async function checkOwnership(deps: VerifierDeps, t: DecodedTerms): Promise<AccountEvidence> {
  const agent = await deps.chain.agentOf(t.terms.buyerToken);
  if (agent === null || agent.status !== 'Active' || agent.ownerAccount !== t.owner) {
    throw refuse('agent_not_owned', 'the buyer agent is not an active agent of the owner account');
  }
  const evidence = await deps.chain.accountEvidence(t.owner);
  if (evidence.isInitialAccount) {
    throw refuse('initial_account', "the owner account is the identity's initial account; use an account you created");
  }
  return evidence;
}

/** `statements_hash = H(JCS(subjectClaims))` over the claims exactly as anchored. */
export function statementsHashHex(claims: readonly RequestedClaim[]): string {
  return toHex(statementsHash(claims));
}

/** Spends one unit of the daily anchor budget, or refuses with `anchor_budget_exhausted` (429). */
export function takeAnchorBudget(deps: VerifierDeps): void {
  if (!deps.anchorBudget.take('anchors')) {
    throw new VerifierError('anchor_budget_exhausted', 429, 'the daily anchoring budget is used up; try again tomorrow');
  }
}

/** The stored verification request for `vraTx`, still within its time to live. */
export function liveRequest(deps: VerifierDeps, vraTx: string): PendingRequest {
  const rec = deps.store.getRequest(vraTx);
  if (rec === null) throw new VerifierError('unknown_request', 404, 'this attestor did not create that verification request');
  if (rec.expiresAt <= deps.now()) throw new VerifierError('request_expired', 409, 'the verification request has expired; create a new one');
  return rec;
}
