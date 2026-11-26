/**
 * The line consent flow (a Human Consent Request preview):
 *
 *   1. proveEligibility: the attestor builds a V1 verification request bound to the terms
 *      (ContextString = terms hash, ResourceID = buyer token), the wallet answers it, the attestor
 *      verifies the presentation and signs ConsentAttestationV1. Each answer is checked here
 *      against the terms before the next step.
 *   2. openLine: OpenLineParams are encoded with the codec, the facilitator builds the sponsored
 *      transaction, it is checked byte for byte, and the wallet signs and sends it.
 *
 * Ports are injected; nothing here touches a key.
 */
import {
  type ConsentAttestationV1,
  bytesEqual,
  contractAddressEqual,
  DOMAIN_TAGS,
  decodeConsentAttestationV1,
  ed25519Verify,
  encodeOpenLineParams,
  type ExternalKeyId,
  fromHex,
  type LineTermsV1,
  termsHash,
  toHex,
} from '@opentab/codec';
import { z } from 'zod';
import type { FacilitatorClient } from '../api/facilitator.js';
import type { CredentialType, Tier, VerifierClient, VerifierConfig } from '../api/verifier.js';
import type { WalletPort } from '../wallet/port.js';
import { hash32 } from './schemas.js';
import type { SponsoredSummary } from './sponsored.js';
import { sponsoredCall } from './sponsoredCall.js';
import { buyerResourceId, termsHex } from './terms.js';

export type ConsentErrorCode =
  | 'request_mismatch'
  | 'request_expired'
  | 'attestation_mismatch'
  | 'attestation_signature'
  | 'unknown_attestor'
  | 'attestation_expired';

/** A service answered with something that does not bind to these terms. The flow stops. */
export class ConsentError extends Error {
  override readonly name = 'ConsentError';
  readonly code: ConsentErrorCode;

  constructor(code: ConsentErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type ProofStage = 'request' | 'wallet' | 'verify' | 'attest';

export interface EligibilityInput {
  readonly terms: LineTermsV1;
  readonly credentialType: CredentialType;
  readonly tier: Tier;
  /** Identifies this page session in the request context (printable ASCII). */
  readonly connectionId: string;
  readonly verifierConfig: VerifierConfig;
  readonly nowMs: () => number;
  readonly onStage?: (stage: ProofStage) => void;
}

/** A checked attestation, ready for OpenLineParams. */
export interface Eligibility {
  readonly attestation: ConsentAttestationV1;
  readonly attestationSig: Uint8Array;
  readonly attestorKey: Uint8Array;
  /** Signed by the flagged CI attestor (its line is left out of the dashboard's line, tab, settlement and default figures). */
  readonly ci: boolean;
  readonly vraTx: string;
  readonly vaaTx: string;
}

const contextItem = z.object({ label: z.string().max(32), context: z.string().max(1024) });

/** The parts of a verification request that bind it to the terms (the rest is forwarded untouched). */
const requestBinding = z.object({
  type: z.literal('ConcordiumVerificationRequestV1'),
  context: z.object({
    type: z.literal('ConcordiumUnfilledContextInformationV1'),
    given: z.array(contextItem).max(8),
    requested: z.array(z.string().max(32)).max(8),
  }),
  subjectClaims: z.array(z.unknown()).min(1).max(4),
  transactionRef: hash32,
});

function single(items: readonly { label: string; context: string }[], label: string): string | null {
  const hits = items.filter((i) => i.label === label);
  return hits.length === 1 && hits[0] !== undefined ? hits[0].context : null;
}

/** Checks that a verification request is bound to these terms; returns its CCDVRA transaction. */
export function checkVerificationRequest(
  request: unknown,
  expected: { readonly termsHash: string; readonly resourceId: string; readonly connectionId: string },
): string {
  const parsed = requestBinding.safeParse(request);
  if (!parsed.success) throw new ConsentError('request_mismatch', 'The verification request is malformed.');
  const { given, requested } = parsed.data.context;
  if (single(given, 'ContextString') !== expected.termsHash) {
    throw new ConsentError('request_mismatch', 'The verification request is not bound to the hash of these terms.');
  }
  if (single(given, 'ResourceID') !== expected.resourceId) {
    throw new ConsentError('request_mismatch', 'The verification request names another agent.');
  }
  if (single(given, 'ConnectionID') !== expected.connectionId) {
    throw new ConsentError('request_mismatch', 'The verification request belongs to another session.');
  }
  if (requested.length !== 1 || requested[0] !== 'BlockHash') {
    throw new ConsentError('request_mismatch', 'The verification request asks for unexpected context.');
  }
  return parsed.data.transactionRef;
}

const CONSENT_TAG_LENGTH = DOMAIN_TAGS.consent.length;

/** Checks the attestor's answer against the terms and the attestor keys it publishes. */
export function checkAttestation(
  answer: {
    readonly attestation: string;
    readonly attestationBody: string;
    readonly signature: string;
    readonly attestorKey: string;
    readonly ci: boolean;
  },
  expected: {
    readonly terms: LineTermsV1;
    readonly tier: Tier;
    readonly vraTx: string;
    readonly vaaTx: string;
    readonly verifierConfig: VerifierConfig;
    readonly nowMs: number;
  },
): Eligibility {
  let attestation: ConsentAttestationV1;
  const bytes = fromHex(answer.attestation);
  try {
    attestation = decodeConsentAttestationV1(bytes);
  } catch {
    throw new ConsentError('attestation_mismatch', 'The attestation does not decode as ConsentAttestationV1.');
  }
  if (toHex(bytes.subarray(CONSENT_TAG_LENGTH)) !== answer.attestationBody) {
    throw new ConsentError('attestation_mismatch', 'The attestation body differs from the signed attestation.');
  }
  const { terms } = expected;
  const mismatch = (what: string): never => {
    throw new ConsentError('attestation_mismatch', `The attestation names another ${what}.`);
  };
  if (!bytesEqual(attestation.genesis, terms.genesis)) mismatch('network');
  if (!contractAddressEqual(attestation.bureau, terms.bureau)) mismatch('bureau');
  if (!bytesEqual(attestation.owner, terms.owner)) mismatch('owner');
  if (!bytesEqual(attestation.termsHash, termsHash(terms))) mismatch('set of terms');
  if (toHex(attestation.vraTx) !== expected.vraTx) mismatch('verification request anchor');
  if (toHex(attestation.vaaTx) !== expected.vaaTx) mismatch('verification audit anchor');
  if (attestation.tier !== expected.tier) mismatch('tier');
  if (attestation.validUntil <= BigInt(expected.nowMs)) {
    throw new ConsentError('attestation_expired', 'The attestation has already expired; prove eligibility again.');
  }

  const { attestorKey, ciAttestorKey } = expected.verifierConfig;
  const isProduction = answer.attestorKey === attestorKey;
  const isCi = ciAttestorKey !== null && answer.attestorKey === ciAttestorKey;
  if (!isProduction && !isCi) throw new ConsentError('unknown_attestor', 'The attestation is signed by a key the attestor does not publish.');
  if (isCi !== answer.ci) throw new ConsentError('attestation_mismatch', 'The attestation mislabels its attestor key.');

  const key = fromHex(answer.attestorKey, 32);
  const signature = fromHex(answer.signature, 64);
  if (!ed25519Verify(signature, bytes, key)) {
    throw new ConsentError('attestation_signature', 'The attestation signature does not verify.');
  }
  return { attestation, attestationSig: signature, attestorKey: key, ci: isCi, vraTx: expected.vraTx, vaaTx: expected.vaaTx };
}

/** Step 1: the V1 eligibility proof bound to the terms, then the attestor's signature. */
export async function proveEligibility(
  ports: { readonly verifier: VerifierClient; readonly wallet: WalletPort },
  input: EligibilityInput,
): Promise<Eligibility> {
  const hex = termsHex(input.terms);
  const hashHex = toHex(termsHash(input.terms));
  const resourceId = buyerResourceId(input.terms.buyerToken);

  input.onStage?.('request');
  const created = await ports.verifier.createRequest({
    terms: hex,
    credentialType: input.credentialType,
    tier: input.tier,
    connectionId: input.connectionId,
  });
  if (created.termsHash !== hashHex || created.resourceId !== resourceId || created.tier !== input.tier || created.credentialType !== input.credentialType) {
    throw new ConsentError('request_mismatch', 'The attestor prepared a request for other terms.');
  }
  const vraTx = checkVerificationRequest(created.verificationRequest, { termsHash: hashHex, resourceId, connectionId: input.connectionId });
  if (created.expiresAt <= input.nowMs()) throw new ConsentError('request_expired', 'The verification request has expired; start the proof again.');

  input.onStage?.('wallet');
  const presentation = await ports.wallet.requestPresentation(created.verificationRequest);

  input.onStage?.('verify');
  const verified = await ports.verifier.verify({ presentation, verificationRequest: created.verificationRequest });

  input.onStage?.('attest');
  const attested = await ports.verifier.attest({
    terms: hex,
    presentation,
    vraTx,
    vaaTx: verified.anchorTransactionHash,
    auditRecordId: verified.auditRecordId,
  });
  if (attested.termsHash !== hashHex || attested.vraTx !== vraTx || attested.vaaTx !== verified.anchorTransactionHash) {
    throw new ConsentError('attestation_mismatch', 'The attestor answered for other terms.');
  }
  return checkAttestation(attested, {
    terms: input.terms,
    tier: input.tier,
    vraTx,
    vaaTx: verified.anchorTransactionHash,
    verifierConfig: input.verifierConfig,
    nowMs: input.nowMs(),
  });
}

export interface OpenLineInput {
  readonly terms: LineTermsV1;
  readonly sessionKey: ExternalKeyId;
  readonly eligibility: Eligibility;
  /** The owner account (base58), the wallet account that signs. */
  readonly sender: string;
  readonly nowMs: number;
  readonly onBuilt?: (summary: SponsoredSummary) => void;
}

/** The exact `openLine` parameter bytes (hex). */
export function openLineParameterHex(terms: LineTermsV1, sessionKey: ExternalKeyId, eligibility: Eligibility): string {
  return toHex(
    encodeOpenLineParams({
      terms,
      sessionKey,
      attestation: eligibility.attestation,
      attestorKey: eligibility.attestorKey,
      attestationSig: eligibility.attestationSig,
    }),
  );
}

/** Step 2: `tab_bureau.openLine` as a sponsored transaction signed in the wallet. */
export function openLine(
  ports: { readonly facilitator: FacilitatorClient; readonly wallet: WalletPort },
  input: OpenLineInput,
): Promise<{ txHash: string; summary: SponsoredSummary }> {
  return sponsoredCall(ports, {
    sender: input.sender,
    bureau: input.terms.bureau,
    entrypoint: 'openLine',
    parameterHex: openLineParameterHex(input.terms, input.sessionKey, input.eligibility),
    nowSeconds: Math.floor(input.nowMs / 1000),
    ...(input.onBuilt === undefined ? {} : { onBuilt: input.onBuilt }),
  });
}
