/**
 * `POST /consent/attest`: re-checks a line's eligibility proof end to end and signs
 * `ConsentAttestationV1`.
 *
 * Checks, cheapest first; the first failure decides the refusal code:
 *  1. terms: decode, this network and bureau, not expired;
 *  2. key choice: production or flagged CI key (mode.ts);
 *  3. the verification request is one this attestor anchored, for these terms, still live, verified
 *     through this attestor (same VAA and audit record id), in the same key mode, for a tier it
 *     still offers;
 *  4. the request context binds the terms (ContextString = hex(terms_hash), ResourceID = buyer token)
 *     and its claims are exactly the policy's claims for the type and tier;
 *  5. the presentation answers that request: same given context, one account credential, the
 *     requested statements, an allowed identity provider;
 *  6. the CCDVRA anchor is finalized, RegisterData, from the anchor account, matches, and is the
 *     block the presentation names;
 *  7. the proofs verify against the chain and the credential is Active (`verifyWithNode` alone
 *     accepts Expired);
 *  8. the CCDVAA anchor is finalized, RegisterData, from the anchor account, and matches the audit
 *     record of this request and presentation;
 *  9. the buyer agent is Active and owned by the owner, and the owner account is not an
 *     identity's initial account;
 * 10. the credential is a normal credential on the owner account, from the identity provider the
 *     presentation names.
 * Then, for T1/T2, the subject key is derived from the revealed values (which are then dropped),
 * and the attestation is built with the codec, signed, self-verified, stored and audited.
 */
import { createHash } from 'node:crypto';
import { VerificationAuditRecordV1 } from '@concordium/web-sdk';
import {
  ATTESTOR_KEY_NAMESPACE,
  attestationHash,
  type ConsentAttestationV1,
  ConsentAttestationV1Codec,
  decodeConsentAttestationV1,
  encodeConsentAttestationV1,
  fromHex,
  jcs,
  KEY_TYPE_ED25519,
  toHex,
  zeroHash,
} from '@opentab/codec';
import type { AttestBody } from '../api.js';
import type { AuditEntry } from '../audit.js';
import type { VerifierDeps } from '../deps.js';
import { refuse, VerifierError } from '../errors.js';
import { resolveMode } from '../mode.js';
import { checkPresentedStatements, checkRequestedClaims, idpsFor, revealedValues, type TierNumber } from '../policy.js';
import type { AttestorSigner } from '../signer.js';
import type { StoredAttestation } from '../store.js';
import { checkTerms, decodeTerms } from '../terms.js';
import {
  checkPresentationContext,
  checkRequestContext,
  credIdFromDid,
  idpFromDid,
  parsePresentation,
  parseVerificationRequest,
  singleCredential,
} from '../v1.js';
import { checkOffered, checkOwnership, liveRequest, statementsHashHex } from './common.js';

export interface AttestResult {
  /** hex(ConsentAttestationV1), domain tag included: the signed bytes. */
  readonly attestation: string;
  /** hex of the fields after the tag: `OpenLineParams.attestation`. */
  readonly attestationBody: string;
  /** hex(64-byte ed25519 signature): `OpenLineParams.attestation_sig`. */
  readonly signature: string;
  /** hex(32-byte key): `OpenLineParams.attestor_key`. */
  readonly attestorKey: string;
  readonly attestorKeyId: { readonly namespace: string; readonly keyType: string; readonly publicKey: string };
  /** True when the flagged CI attestor signed (the line is excluded from metrics). */
  readonly ci: boolean;
  readonly tier: TierNumber;
  /** `valid_until` in milliseconds, decimal. */
  readonly validUntil: string;
  readonly termsHash: string;
  readonly statementsHash: string;
  readonly vraTx: string;
  readonly vaaTx: string;
}

type Trail = { -readonly [K in keyof AuditEntry]?: AuditEntry[K] };

export async function attest(deps: VerifierDeps, body: AttestBody, authorization: string | undefined): Promise<AttestResult> {
  const trail: Trail = { vraTx: body.vraTx, vaaTx: body.vaaTx, auditRecordId: body.auditRecordId };
  try {
    const result = await runChecksAndSign(deps, body, authorization, trail);
    deps.audit.record({ ...trail, event: 'attest', outcome: 'issued', code: 'ok' });
    deps.metrics.inc('attestations_total', { outcome: 'issued', ci: String(result.ci) });
    deps.logger.info('attestation_issued', { vraTx: body.vraTx, tier: result.tier, ci: result.ci });
    return result;
  } catch (e) {
    const code = e instanceof VerifierError ? e.code : 'internal_error';
    deps.audit.record({ ...trail, event: 'attest', outcome: 'refused', code });
    deps.metrics.inc('attestations_total', { outcome: 'refused', code });
    deps.logger.warn('attestation_refused', { vraTx: body.vraTx, code });
    throw e;
  }
}

async function runChecksAndSign(deps: VerifierDeps, body: AttestBody, authorization: string | undefined, trail: Trail): Promise<AttestResult> {
  const { settings, chain } = deps;
  const now = deps.now();

  // 1. Terms.
  const t = decodeTerms(body.terms);
  trail.termsHash = t.contextString;
  trail.owner = t.owner;
  checkTerms(t, settings, now);

  // 2. Key choice.
  const ci = resolveMode(authorization, t.owner, settings.ci, deps.signers.ci !== null) === 'ci';
  trail.ci = ci;

  // 3. Our own request record.
  const rec = liveRequest(deps, body.vraTx);
  if (rec.termsHash !== t.contextString) throw refuse('terms_mismatch', 'the verification request was made for other terms');
  if (rec.ci !== ci) throw new VerifierError('mode_mismatch', 403, 'the verification request was made under the other attestor key');
  if (rec.vaaTx === null || rec.auditRecordId === null) {
    throw new VerifierError('not_verified', 409, 'verify the presentation through this attestor first');
  }
  if (rec.vaaTx !== body.vaaTx || rec.auditRecordId !== body.auditRecordId) {
    throw refuse('audit_mismatch', 'the audit references differ from the verification this attestor recorded');
  }
  trail.tier = rec.tier;
  trail.credentialType = rec.credentialType;
  checkOffered(deps, rec.tier);

  // 4. Request binding and statements.
  const vr = parseVerificationRequest(JSON.parse(rec.requestJson));
  checkRequestContext(vr.json, t);
  checkRequestedClaims(vr.json.subjectClaims, settings.policy, rec.credentialType, rec.tier, Number(t.terms.validUntil), now);
  const statementsHash = statementsHashHex(vr.json.subjectClaims);
  trail.statementsHash = statementsHash;

  // 5. The presentation answers the request.
  const p = parsePresentation(body.presentation);
  trail.presentationHash = createHash('sha256').update(jcs(p.json)).digest('hex');
  const presentedBlock = checkPresentationContext(vr.json, p.json);
  const cred = singleCredential(p.json);
  const [claim] = vr.json.subjectClaims;
  if (claim === undefined) throw refuse('statements_mismatch', 'the verification request has no claims');
  checkPresentedStatements(claim.statements, cred.credentialSubject.statement);
  const allowedIdps = idpsFor(settings.policy, rec.credentialType);
  const idp = idpFromDid(cred.issuer);
  if (!claim.issuers.includes(cred.issuer) || !allowedIdps.includes(idp)) {
    throw refuse('issuer_not_allowed', 'the credential was issued by an identity provider this tier does not accept');
  }
  const credId = credIdFromDid(cred.credentialSubject.id);
  trail.credId = credId;

  // 6. The request anchor, and the block the presentation was made against.
  const vra = await chain.checkRequestAnchor(vr.sdk);
  if (vra.blockHash !== presentedBlock) throw refuse('context_mismatch', 'the presentation names a block other than the request anchor block');

  // 7. Proofs and credential status.
  const verdict = await chain.verifyPresentation(p.sdk);
  if (!verdict.ok) throw refuse('proof_invalid', 'the presentation proofs do not verify');
  if (verdict.statuses.length !== 1 || verdict.statuses.some((s) => s !== 'Active')) {
    throw refuse('credential_not_active', 'the credential is not active (revoked, expired or not yet valid)');
  }

  // 8. The audit anchor of exactly this request and presentation.
  await chain.checkAuditAnchor(VerificationAuditRecordV1.create(body.auditRecordId, vr.sdk, p.sdk), body.vaaTx);

  // 9 and 10. The owner owns the buyer agent; the credential is on the owner account.
  const evidence = await checkOwnership(deps, t);
  const onAccount = evidence.credentials.find((c) => c.credId === credId);
  if (onAccount === undefined) throw refuse('credential_not_on_owner', 'the credential is not one of the owner account credentials');
  if (onAccount.type !== 'normal') throw refuse('initial_account', 'an initial credential cannot be used');
  if (onAccount.ipIdentity !== idp) throw refuse('issuer_not_allowed', 'the credential issuer does not match the account credential');

  // Subject key: the revealed values exist only for this call.
  const subjectKey =
    rec.tier === 0 ? zeroHash() : deps.subjectKeys.derive(rec.tier, revealedValues(cred.credentialSubject.statement, rec.tier));
  if (rec.tier !== 0) trail.subjectKey = toHex(subjectKey);

  const validUntil = minBig(t.terms.expiry, BigInt(now + settings.attestationTtlMs));
  const attestation: ConsentAttestationV1 = {
    genesis: t.terms.genesis,
    bureau: settings.bureau,
    owner: t.terms.owner,
    termsHash: t.termsHash,
    vraTx: fromHex(body.vraTx, 32),
    vaaTx: fromHex(body.vaaTx, 32),
    statementsHash: fromHex(statementsHash, 32),
    tier: rec.tier,
    subjectKey,
    validUntil,
  };
  const signer = ci ? deps.signers.ci : deps.signers.production;
  if (signer === null) throw new VerifierError('ci_disabled', 403, 'CI attestation is not enabled');
  const stored = await signOnce(deps, body.vraTx, signer, attestation);
  const result = toResult(stored, ci, body);
  trail.attestationHash = toHex(attestationHash(decodeConsentAttestationV1(fromHex(stored.attestationHex))));
  trail.attestorKey = stored.attestorKeyHex;
  return result;
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/** Signs and stores, or returns the attestation already stored for this request (retries are idempotent). */
async function signOnce(deps: VerifierDeps, vraTx: string, signer: AttestorSigner, attestation: ConsentAttestationV1): Promise<StoredAttestation> {
  const existing = deps.store.getAttestation(vraTx);
  if (existing !== null) return existing;
  const publicKey = await signer.publicKey();
  const signature = await signer.signAttestation(attestation);
  if (!ConsentAttestationV1Codec.verify(attestation, signature, publicKey)) {
    throw new VerifierError('signer_failed', 500, 'the attestor signature did not verify');
  }
  return deps.store.saveAttestation(vraTx, {
    attestationHex: toHex(encodeConsentAttestationV1(attestation)),
    signatureHex: toHex(signature),
    attestorKeyHex: toHex(publicKey),
  });
}

function toResult(stored: StoredAttestation, ci: boolean, body: AttestBody): AttestResult {
  const attestation = decodeConsentAttestationV1(fromHex(stored.attestationHex));
  const tier = attestation.tier;
  if (tier !== 0 && tier !== 1 && tier !== 2) throw new VerifierError('internal_error', 500, 'stored attestation is corrupt');
  return {
    attestation: stored.attestationHex,
    attestationBody: toHex(ConsentAttestationV1Codec.encodeBody(attestation)),
    signature: stored.signatureHex,
    attestorKey: stored.attestorKeyHex,
    attestorKeyId: { namespace: ATTESTOR_KEY_NAMESPACE, keyType: KEY_TYPE_ED25519, publicKey: stored.attestorKeyHex },
    ci,
    tier,
    validUntil: attestation.validUntil.toString(),
    termsHash: toHex(attestation.termsHash),
    statementsHash: toHex(attestation.statementsHash),
    vraTx: body.vraTx,
    vaaTx: body.vaaTx,
  };
}
