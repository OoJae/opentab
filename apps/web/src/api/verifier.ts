/**
 * The Bureau attestor (services/verifier) as the consent page uses it:
 * `GET /config`, `POST /verifiable-presentations/create-verification-request`,
 * `POST /verifiable-presentations/verify` and `POST /consent/attest`.
 *
 * The verification request and the presentation are forwarded exactly as received (the attestor
 * requires them unchanged), so they stay `unknown` here; consent.ts checks the parts that bind
 * them to the terms.
 */
import { z } from 'zod';
import { type FetchFn, joinUrl, requestJson } from '../lib/http.js';
import { accountAddress, hash32, hexBytes, u64String } from '../lib/schemas.js';

export type CredentialType = 'individual' | 'company';
export type Tier = 0 | 1 | 2;

const tier = z.union([z.literal(0), z.literal(1), z.literal(2)]);

/**
 * `GET /config`. Only the fields the page uses are read; any other field is dropped (verifiers
 * deployed before 29 Nov 2026 also sent `reownProjectId`, a WalletConnect id the page never used).
 * `tiers` is what the attestor offers: the consent page offers no other proof.
 */
export const verifierConfigSchema = z.object({
  network: z.literal('testnet'),
  bureau: z.object({ index: u64String, subindex: u64String }),
  anchorAccount: accountAddress,
  attestorKey: hexBytes(32),
  ciAttestorKey: hexBytes(32).nullable(),
  tiers: z.object({ individual: z.array(tier).max(3), company: z.array(tier).max(3) }),
});
export type VerifierConfig = z.infer<typeof verifierConfigSchema>;

export const createRequestResultSchema = z.object({
  verificationRequest: z.unknown(),
  termsHash: hash32,
  resourceId: z.string().max(256),
  statementsHash: hash32,
  credentialType: z.enum(['individual', 'company']),
  tier,
  expiresAt: z.number().int().nonnegative(),
});
export type CreateRequestResult = z.infer<typeof createRequestResultSchema>;

export const verifyResultSchema = z.object({
  result: z.literal('verified'),
  auditRecordId: z.string().regex(/^opentab-[0-9a-f-]{36}$/),
  anchorTransactionHash: hash32,
});
export type VerifyResult = z.infer<typeof verifyResultSchema>;

export const attestResultSchema = z.object({
  /** tag ‖ body: the signed ConsentAttestationV1 bytes (267). */
  attestation: hexBytes(267),
  attestationBody: hexBytes(249),
  signature: hexBytes(64),
  attestorKey: hexBytes(32),
  ci: z.boolean(),
  tier,
  validUntil: u64String,
  termsHash: hash32,
  statementsHash: hash32,
  vraTx: hash32,
  vaaTx: hash32,
});
export type AttestResult = z.infer<typeof attestResultSchema>;

export interface CreateRequestBody {
  /** hex(LineTermsV1), tag included. */
  readonly terms: string;
  readonly credentialType: CredentialType;
  readonly tier: Tier;
  readonly connectionId: string;
}

export interface AttestBody {
  readonly terms: string;
  readonly presentation: unknown;
  readonly vraTx: string;
  readonly vaaTx: string;
  readonly auditRecordId: string;
}

export interface VerifierClient {
  config(): Promise<VerifierConfig>;
  createRequest(body: CreateRequestBody): Promise<CreateRequestResult>;
  verify(body: { presentation: unknown; verificationRequest: unknown }): Promise<VerifyResult>;
  attest(body: AttestBody): Promise<AttestResult>;
}

/** Proofs can take the attestor a while (anchors are finalized on chain). */
const SLOW_TIMEOUT_MS = 120_000;

export function httpVerifierClient(baseUrl: string, fetchFn: FetchFn = (i, init) => fetch(i, init)): VerifierClient {
  const url = (path: string): string => joinUrl(baseUrl, path);
  return {
    config: () => requestJson(fetchFn, url('/config'), verifierConfigSchema),
    createRequest: (body) =>
      requestJson(fetchFn, url('/verifiable-presentations/create-verification-request'), createRequestResultSchema, {
        method: 'POST',
        body,
        timeoutMs: SLOW_TIMEOUT_MS,
      }),
    verify: (body) =>
      requestJson(fetchFn, url('/verifiable-presentations/verify'), verifyResultSchema, { method: 'POST', body, timeoutMs: SLOW_TIMEOUT_MS }),
    attest: (body) => requestJson(fetchFn, url('/consent/attest'), attestResultSchema, { method: 'POST', body, timeoutMs: SLOW_TIMEOUT_MS }),
  };
}
