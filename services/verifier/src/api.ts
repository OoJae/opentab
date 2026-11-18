/**
 * Request bodies of the attestor's HTTP API (strict: unknown fields reject). The presentation and
 * verification request are parsed further by v1.ts.
 */
import { z } from 'zod';

const termsHex = z.string().regex(/^[0-9a-fA-F]{368}$/, 'terms must be 184 bytes of hex');
const txHash = z.string().regex(/^[0-9a-f]{64}$/, 'expected a transaction hash (64 lowercase hex)');

/** `POST /verifiable-presentations/create-verification-request`. */
export const createRequestBody = z.strictObject({
  /** hex(LineTermsV1), tag included. */
  terms: termsHex,
  credentialType: z.enum(['individual', 'company']),
  tier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  /** The wallet connection id (e.g. the WalletConnect topic), included in the request context. */
  connectionId: z.string().min(1).max(128).regex(/^[\x20-\x7e]+$/, 'printable ASCII only'),
});
export type CreateRequestBody = z.infer<typeof createRequestBody>;

/** `POST /verifiable-presentations/verify`. */
export const verifyBody = z.strictObject({
  presentation: z.unknown(),
  verificationRequest: z.unknown(),
});
export type VerifyBody = z.infer<typeof verifyBody>;

/** `POST /consent/attest`. */
export const attestBody = z.strictObject({
  terms: termsHex,
  presentation: z.unknown(),
  /** The verification request's CCDVRA transaction (its `transactionRef`). */
  vraTx: txHash,
  /** The CCDVAA transaction returned by verify. */
  vaaTx: txHash,
  /** The audit record id returned by verify. */
  auditRecordId: z.string().regex(/^opentab-[0-9a-f-]{36}$/, 'unexpected audit record id'),
});
export type AttestBody = z.infer<typeof attestBody>;
