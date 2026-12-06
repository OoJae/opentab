/** Checks shared by the request, verify and attest flows. */
import type { AccountEvidence } from '@opentab/registry';
import { statementsHash, toHex } from '@opentab/codec';
import type { VerifierDeps } from '../deps.js';
import { refuse, VerifierError } from '../errors.js';
import type { RequestedClaim, TierNumber } from '../policy.js';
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

/** The one key of the daily anchor budget: it is shared by the whole attestor. */
const ANCHOR_BUDGET_KEY = 'anchors';

const exhausted = (): VerifierError => new VerifierError('anchor_budget_exhausted', 429, 'the daily anchoring budget is used up; try again tomorrow');

/**
 * Spends one unit of the daily anchor budget for a verify call (CCDVAA), or refuses with
 * `anchor_budget_exhausted` (429). A verify needs a presentation from a real credential, so it may
 * use the whole budget.
 */
export function takeAnchorBudget(deps: VerifierDeps): void {
  if (!deps.anchorBudget.take(ANCHOR_BUDGET_KEY)) throw exhausted();
}

/**
 * Spends one unit of the daily anchor budget for a verification request (CCDVRA) naming `owner`,
 * or refuses with `anchor_budget_exhausted` (429). The terms are unsigned, so anyone can ask for
 * requests: they stop at the budget less the part kept for owners with no request anchored today,
 * and an owner's first request of the day may use that part.
 */
export function takeCreateAnchor(deps: VerifierDeps, owner: string): void {
  const { reserved, owners } = deps.newOwnerAnchors;
  const ceiling = owners.remaining(owner) > 0 ? deps.anchorBudget.limit : deps.anchorBudget.limit - reserved;
  if (!deps.anchorBudget.take(ANCHOR_BUDGET_KEY, ceiling)) throw exhausted();
  owners.take(owner);
}

/** Anchors the daily budget has left (`/healthz` raises `anchor_budget_exhausted` at 0). */
export function anchorsLeftToday(deps: Pick<VerifierDeps, 'anchorBudget'>): number {
  return deps.anchorBudget.remaining(ANCHOR_BUDGET_KEY);
}

/** Refuses a tier this attestor does not offer (`tier_not_offered`, 422). */
export function checkOffered(deps: VerifierDeps, tier: TierNumber): void {
  if (!deps.settings.offeredTiers.includes(tier)) {
    throw refuse('tier_not_offered', `tier T${tier} is not offered by this attestor`);
  }
}

/**
 * Spends one verification request of the terms' and of the owner's hourly quotas from `client`, or
 * refuses with `rate_limited` (429). The terms' quota is taken first, so a refusal for one line does
 * not spend the owner's quota for the others. Both are keyed on the client too: the terms are not
 * signed by the owner, so requests from other addresses naming an owner never spend that owner's
 * own quota.
 */
export function takeCreateQuotas(deps: VerifierDeps, owner: string, termsHash: string, client: string): void {
  if (!deps.createQuotas.perTerms.take(`${client} ${termsHash}`)) {
    throw new VerifierError('rate_limited', 429, 'too many verification requests for these line terms; try again later');
  }
  if (!deps.createQuotas.perOwner.take(`${client} ${owner}`)) {
    throw new VerifierError('rate_limited', 429, 'too many verification requests for this owner account; try again later');
  }
}

/** The stored verification request for `vraTx`, still within its time to live. */
export function liveRequest(deps: VerifierDeps, vraTx: string): PendingRequest {
  const rec = deps.store.getRequest(vraTx);
  if (rec === null) throw new VerifierError('unknown_request', 404, 'this attestor did not create that verification request');
  if (rec.expiresAt <= deps.now()) throw new VerifierError('request_expired', 409, 'the verification request has expired; create a new one');
  return rec;
}
