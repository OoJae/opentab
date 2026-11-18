/**
 * Strict parsers for Concordium Verify & Access V1 JSON (verification requests and presentations)
 * and the context checks that bind a proof to a line's terms.
 *
 * The shapes follow @concordium/web-sdk 12.0.2 (`VerificationRequestV1.JSON`,
 * `VerifiablePresentationV1.JSON`) and credential-verification-service 0.3.1. Objects are strict:
 * an unknown field rejects instead of being stripped, because the audit anchor hashes the record
 * exactly as presented. Only account-based credentials are accepted, since the attestor must find
 * the credential on the owner account.
 */
import { VerifiablePresentationV1, VerificationRequestV1 } from '@concordium/web-sdk';
import { z } from 'zod';
import { refuse, VerifierError } from './errors.js';
import { ATTRIBUTE_TAGS, type PresentedStatement, type RequestedClaim, type RequestedStatement } from './policy.js';

const CONTEXT_LABELS = ['Nonce', 'PaymentHash', 'BlockHash', 'ConnectionID', 'ResourceID', 'ContextString'] as const;
export type ContextLabel = (typeof CONTEXT_LABELS)[number];

const attributeTag = z.enum(ATTRIBUTE_TAGS);
const attributeValue = z.string().max(64);
const valueSet = z.array(attributeValue).min(1).max(64);
const hex32 = z.string().regex(/^[0-9a-f]{64}$/, 'expected 32 bytes of lowercase hex');
const hexBytes = (maxChars: number) => z.string().max(maxChars).regex(/^(?:[0-9a-f]{2})*$/, 'expected lowercase hex');
const timestamp = z.string().min(1).max(64);
const idpDidSchema = z.string().regex(/^did:ccd:testnet:idp:(?:0|[1-9][0-9]{0,8})$/, 'expected a testnet identity provider DID');
const credDidSchema = z.string().regex(/^did:ccd:testnet:cred:[0-9a-f]{96}$/, 'expected a testnet account credential DID');

const inSet = z.strictObject({ type: z.literal('AttributeInSet'), attributeTag, set: valueSet });
const notInSet = z.strictObject({ type: z.literal('AttributeNotInSet'), attributeTag, set: valueSet });
const inRange = z.strictObject({ type: z.literal('AttributeInRange'), attributeTag, lower: attributeValue, upper: attributeValue });

const requestedStatement: z.ZodType<RequestedStatement> = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('RevealAttribute'), attributeTag }),
  inSet,
  notInSet,
  inRange,
]);

const presentedStatement: z.ZodType<PresentedStatement> = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('AttributeValue'), attributeTag, attributeValue }),
  inSet,
  notInSet,
  inRange,
]);

const contextItem = z.strictObject({ label: z.enum(CONTEXT_LABELS), context: z.string().max(1024) });
export type ContextItem = z.infer<typeof contextItem>;

const requestedClaim: z.ZodType<RequestedClaim> = z.strictObject({
  type: z.literal('identity'),
  source: z.array(z.enum(['identityCredential', 'accountCredential'])).min(1).max(2),
  statements: z.array(requestedStatement).min(1).max(16),
  issuers: z.array(idpDidSchema).min(1).max(32),
});

export const verificationRequestSchema = z.strictObject({
  type: z.literal('ConcordiumVerificationRequestV1'),
  context: z.strictObject({
    type: z.literal('ConcordiumUnfilledContextInformationV1'),
    given: z.array(contextItem).max(8),
    requested: z.array(z.enum(CONTEXT_LABELS)).max(8),
  }),
  subjectClaims: z.array(requestedClaim).min(1).max(4),
  transactionRef: hex32,
});
export type VerificationRequestJson = z.infer<typeof verificationRequestSchema>;

const accountCredential = z.strictObject({
  type: z.tuple([
    z.literal('VerifiableCredential'),
    z.literal('ConcordiumVerifiableCredentialV1'),
    z.literal('ConcordiumAccountBasedCredential'),
  ]),
  credentialSubject: z.strictObject({ id: credDidSchema, statement: z.array(presentedStatement).min(1).max(16) }),
  issuer: idpDidSchema,
  proof: z.strictObject({ type: z.literal('ConcordiumZKProofV4'), created: timestamp, proofValue: hexBytes(262_144) }),
});
export type AccountCredentialJson = z.infer<typeof accountCredential>;

export const presentationSchema = z.strictObject({
  type: z.tuple([z.literal('VerifiablePresentation'), z.literal('ConcordiumVerifiablePresentationV1')]),
  presentationContext: z.strictObject({
    type: z.literal('ConcordiumContextInformationV1'),
    given: z.array(contextItem).max(8),
    requested: z.array(contextItem).max(8),
  }),
  verifiableCredential: z.array(accountCredential).min(1).max(4),
  proof: z.strictObject({ type: z.literal('ConcordiumWeakLinkingProofV1'), created: timestamp, proofValue: hexBytes(65_536) }),
});
export type PresentationJson = z.infer<typeof presentationSchema>;

export interface ParsedRequest {
  readonly json: VerificationRequestJson;
  readonly sdk: VerificationRequestV1.Type;
}

export interface ParsedPresentation {
  readonly json: PresentationJson;
  readonly sdk: VerifiablePresentationV1.Type;
}

/** Parses a verification request strictly and builds the SDK object. Throws `bad_verification_request`. */
export function parseVerificationRequest(value: unknown, status: 400 | 502 = 400): ParsedRequest {
  const parsed = verificationRequestSchema.safeParse(value);
  if (!parsed.success) throw new VerifierError('bad_verification_request', status, 'the verification request is malformed');
  try {
    return { json: parsed.data, sdk: VerificationRequestV1.fromJSON(parsed.data) };
  } catch {
    throw new VerifierError('bad_verification_request', status, 'the verification request is malformed');
  }
}

/** Parses a presentation strictly and builds the SDK object. Throws `bad_presentation`. */
export function parsePresentation(value: unknown): ParsedPresentation {
  const parsed = presentationSchema.safeParse(value);
  if (!parsed.success) throw new VerifierError('bad_presentation', 400, 'the presentation is malformed or not an account-credential presentation');
  try {
    return { json: parsed.data, sdk: VerifiablePresentationV1.fromJSON(parsed.data) };
  } catch {
    throw new VerifierError('bad_presentation', 400, 'the presentation is malformed');
  }
}

/** The value of the single context item with `label`. Throws `context_mismatch` on none or several. */
export function contextValue(items: readonly ContextItem[], label: ContextLabel): string {
  const hits = items.filter((i) => i.label === label);
  const hit = hits[0];
  if (hits.length !== 1 || hit === undefined) throw refuse('context_mismatch', `expected exactly one ${label} context item`);
  return hit.context;
}

/** What a line's verification request must be bound to. */
export interface ExpectedBinding {
  /** hex(terms_hash). */
  readonly contextString: string;
  /** CAIP-19 id of the buyer agent token. */
  readonly resourceId: string;
}

/**
 * Checks the request context: given Nonce, ConnectionID, ResourceID and ContextString once each
 * (with ContextString and ResourceID equal to the binding) and requested exactly `[BlockHash]`.
 */
export function checkRequestContext(request: VerificationRequestJson, binding: ExpectedBinding): void {
  const { given, requested } = request.context;
  const labels = given.map((g) => g.label).sort();
  const expectedLabels = ['ConnectionID', 'ContextString', 'Nonce', 'ResourceID'];
  if (labels.length !== expectedLabels.length || labels.some((l, i) => l !== expectedLabels[i])) {
    throw refuse('context_mismatch', 'the verification request context has unexpected items');
  }
  if (requested.length !== 1 || requested[0] !== 'BlockHash') {
    throw refuse('context_mismatch', 'the verification request must request exactly the block hash');
  }
  if (contextValue(given, 'ContextString') !== binding.contextString) {
    throw refuse('context_mismatch', 'the context string is not the hash of these terms');
  }
  if (contextValue(given, 'ResourceID') !== binding.resourceId) {
    throw refuse('context_mismatch', 'the resource id is not the buyer agent token');
  }
}

/**
 * Checks that the presentation answers this request's context: the same given items, and the
 * requested BlockHash filled in. Returns the presented block hash (hex).
 */
export function checkPresentationContext(request: VerificationRequestJson, presentation: PresentationJson): string {
  const rg = request.context.given;
  const pg = presentation.presentationContext.given;
  const same =
    rg.length === pg.length &&
    rg.every((r) => pg.filter((p) => p.label === r.label && p.context === r.context).length === 1);
  if (!same) throw refuse('context_mismatch', 'the presentation context does not match the verification request');
  const requested = presentation.presentationContext.requested;
  const [block] = requested;
  if (requested.length !== 1 || block === undefined || block.label !== 'BlockHash' || !/^[0-9a-f]{64}$/.test(block.context)) {
    throw refuse('context_mismatch', 'the presentation must fill in exactly the requested block hash');
  }
  return block.context;
}

/** The single account credential of a presentation. Throws `statements_mismatch` for several. */
export function singleCredential(presentation: PresentationJson): AccountCredentialJson {
  const [cred] = presentation.verifiableCredential;
  if (presentation.verifiableCredential.length !== 1 || cred === undefined) {
    throw refuse('statements_mismatch', 'the presentation must hold exactly one credential');
  }
  return cred;
}

/** The credential registration id (lowercase hex) of an account credential DID. */
export function credIdFromDid(did: string): string {
  const m = /^did:ccd:testnet:cred:([0-9a-f]{96})$/.exec(did);
  if (!m?.[1]) throw refuse('bad_presentation', 'unexpected credential DID');
  return m[1];
}

/** The identity provider index of an IdP DID. */
export function idpFromDid(did: string): number {
  const m = /^did:ccd:testnet:idp:(0|[1-9][0-9]{0,8})$/.exec(did);
  if (!m?.[1]) throw refuse('bad_presentation', 'unexpected identity provider DID');
  return Number(m[1]);
}
