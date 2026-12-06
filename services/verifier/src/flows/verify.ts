/**
 * `POST /verifiable-presentations/verify`: forwards a presentation for one of this attestor's
 * verification requests to the verification service, which verifies it and anchors the audit
 * record (CCDVAA). The attestor picks the audit record id and forwards its stored copy of the
 * request, so a caller cannot anchor records for requests it made elsewhere. Attempts per request
 * are capped, and a request already verified returns its existing references.
 */
import { randomUUID } from 'node:crypto';
import { jcsString } from '@opentab/codec';
import { z } from 'zod';
import type { VerifyBody } from '../api.js';
import type { VerifierDeps } from '../deps.js';
import { refuse, VerifierError } from '../errors.js';
import { checkPresentationContext, parsePresentation, parseVerificationRequest, singleCredential } from '../v1.js';
import { checkOffered, liveRequest, takeAnchorBudget } from './common.js';

export interface VerifyResult {
  readonly result: 'verified';
  /** Pass to `/consent/attest` as `auditRecordId`. */
  readonly auditRecordId: string;
  /** The CCDVAA transaction; pass to `/consent/attest` as `vaaTx`. */
  readonly anchorTransactionHash: string;
}

const verifyResponse = z.object({
  result: z.union([
    z.literal('verified'),
    z.strictObject({ failed: z.object({ code: z.unknown(), message: z.unknown() }) }),
  ]),
  anchorTransactionHash: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
});

function failureCode(code: unknown): string | undefined {
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : undefined;
}

export async function verifyPresentation(deps: VerifierDeps, body: VerifyBody): Promise<VerifyResult> {
  const vr = parseVerificationRequest(body.verificationRequest);
  const vraTx = vr.json.transactionRef;
  const rec = liveRequest(deps, vraTx);
  if (jcsString(vr.json) !== jcsString(JSON.parse(rec.requestJson))) {
    throw refuse('request_mismatch', 'the verification request differs from the one this attestor created');
  }
  if (rec.vaaTx !== null && rec.auditRecordId !== null) {
    return { result: 'verified', auditRecordId: rec.auditRecordId, anchorTransactionHash: rec.vaaTx };
  }
  // A request made while its tier was offered anchors nothing more once it is withdrawn.
  checkOffered(deps, rec.tier);
  const p = parsePresentation(body.presentation);
  checkPresentationContext(vr.json, p.json);
  singleCredential(p.json);

  if (deps.inFlight.has(vraTx)) throw new VerifierError('verification_in_progress', 409, 'this request is already being verified');
  if (!deps.store.claimVerifyAttempt(vraTx, deps.settings.maxVerifyAttempts)) {
    throw new VerifierError('too_many_attempts', 429, 'this verification request has used all its attempts; create a new one');
  }
  takeAnchorBudget(deps);
  deps.inFlight.add(vraTx);
  try {
    const auditRecordId = `opentab-${randomUUID()}`;
    let raw: unknown;
    try {
      raw = await deps.cvs.verifyPresentation({ auditRecordId, presentation: p.json, verificationRequest: vr.json });
    } catch (e) {
      if (e instanceof VerifierError && e.code === 'upstream_rejected') {
        throw new VerifierError('presentation_rejected', 422, 'the verification service rejected the presentation', e.upstreamCode);
      }
      throw e;
    }
    const parsed = verifyResponse.safeParse(raw);
    if (!parsed.success) throw new VerifierError('upstream_inconsistent', 502, 'the verification service returned an unexpected answer');
    const { result, anchorTransactionHash } = parsed.data;
    if (result !== 'verified') {
      deps.metrics.inc('verifications_total', { outcome: 'failed' });
      throw new VerifierError('presentation_rejected', 422, 'the presentation did not verify', failureCode(result.failed.code));
    }
    if (anchorTransactionHash === null || anchorTransactionHash === undefined) {
      throw new VerifierError('upstream_inconsistent', 502, 'the verification service verified without anchoring');
    }
    deps.store.setVerified(vraTx, auditRecordId, anchorTransactionHash);
    const stored = deps.store.getRequest(vraTx);
    if (stored?.vaaTx == null || stored.auditRecordId === null) throw new VerifierError('internal_error', 500, 'verification was not recorded');
    deps.metrics.inc('verifications_total', { outcome: 'verified' });
    deps.logger.info('presentation_verified', { vraTx, vaaTx: stored.vaaTx });
    return { result: 'verified', auditRecordId: stored.auditRecordId, anchorTransactionHash: stored.vaaTx };
  } finally {
    deps.inFlight.delete(vraTx);
  }
}
