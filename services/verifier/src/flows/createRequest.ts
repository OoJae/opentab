/**
 * `POST /verifiable-presentations/create-verification-request`: builds the statements for the
 * credential type and tier, binds them to the line (ContextString = hex(terms_hash), ResourceID =
 * the buyer agent token) and asks the verification service to anchor the request (CCDVRA).
 *
 * Anchoring spends CCD, so the terms, the tier (offered by this attestor), the buyer agent's owner
 * and the owner account are checked first, then the owner's and the terms' hourly quotas from this
 * client and the daily anchor budget are spent. The terms are unsigned, so nothing a client spends
 * for an owner counts against that owner's requests from another address, and part of the anchor
 * budget is kept for owners with no request today. The service's answer is checked against what was
 * asked before it is stored.
 */
import type { CreateRequestBody } from '../api.js';
import type { VerifierDeps } from '../deps.js';
import { VerifierError } from '../errors.js';
import { resolveMode } from '../mode.js';
import { checkRequestedClaims, requestedClaims } from '../policy.js';
import { checkTerms, decodeTerms } from '../terms.js';
import { checkRequestContext, contextValue, parseVerificationRequest, type VerificationRequestJson } from '../v1.js';
import { checkOffered, checkOwnership, statementsHashHex, takeCreateAnchor, takeCreateQuotas } from './common.js';

export interface CreateRequestResult {
  /** Pass this to the wallet (`requestVerifiablePresentationV1`) and back to verify. */
  readonly verificationRequest: VerificationRequestJson;
  readonly termsHash: string;
  readonly resourceId: string;
  readonly statementsHash: string;
  readonly credentialType: CreateRequestBody['credentialType'];
  readonly tier: CreateRequestBody['tier'];
  /** Milliseconds since the epoch after which verify and attest refuse this request. */
  readonly expiresAt: number;
}

/** `client` is the caller's per-client key (its address; app.ts), which the hourly quotas are keyed on. */
export async function createVerificationRequest(
  deps: VerifierDeps,
  body: CreateRequestBody,
  authorization: string | undefined,
  client = 'local',
): Promise<CreateRequestResult> {
  const { settings } = deps;
  const now = deps.now();
  const t = decodeTerms(body.terms);
  checkTerms(t, settings, now);
  const claims = requestedClaims(settings.policy, body.credentialType, body.tier, Number(t.terms.validUntil), now);
  checkOffered(deps, body.tier);
  const mode = resolveMode(authorization, t.owner, settings.ci, deps.signers.ci !== null);
  await checkOwnership(deps, t);
  takeCreateQuotas(deps, t.owner, t.contextString, client);
  takeCreateAnchor(deps, t.owner);

  const raw = await deps.cvs.createVerificationRequest({
    connectionId: body.connectionId,
    resourceId: t.resourceId,
    contextString: t.contextString,
    requestedClaims: claims,
  });
  const vr = parseVerificationRequest(raw, 502);
  try {
    checkRequestContext(vr.json, t);
    if (contextValue(vr.json.context.given, 'ConnectionID') !== body.connectionId) throw new Error('connection id differs');
    checkRequestedClaims(vr.json.subjectClaims, settings.policy, body.credentialType, body.tier, Number(t.terms.validUntil), now);
  } catch {
    throw new VerifierError('upstream_inconsistent', 502, 'the verification service returned a request other than the one asked for');
  }

  const expiresAt = now + settings.requestTtlMs;
  const inserted = deps.store.insertRequest({
    vraTx: vr.json.transactionRef,
    termsHash: t.contextString,
    owner: t.owner,
    tier: body.tier,
    credentialType: body.credentialType,
    requestJson: JSON.stringify(vr.json),
    ci: mode === 'ci',
    createdAt: now,
    expiresAt,
  });
  if (!inserted) throw new VerifierError('upstream_inconsistent', 502, 'the verification service reused an anchor transaction');

  deps.metrics.inc('verification_requests_total', { tier: `T${body.tier}`, type: body.credentialType });
  deps.logger.info('verification_request_created', { vraTx: vr.json.transactionRef, tier: body.tier, type: body.credentialType, ci: mode === 'ci' });
  return {
    verificationRequest: vr.json,
    termsHash: t.contextString,
    resourceId: t.resourceId,
    statementsHash: statementsHashHex(vr.json.subjectClaims),
    credentialType: body.credentialType,
    tier: body.tier,
    expiresAt,
  };
}
