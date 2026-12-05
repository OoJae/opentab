/**
 * Ports: everything the attestor reads from the chain or the verification service goes through
 * these interfaces, so the flows can be tested with fakes. The real adapters live in `adapters/`.
 */
import type { VerifiablePresentationV1, VerificationAuditRecordV1, VerificationRequestV1 } from '@concordium/web-sdk';
import type { AccountEvidence, AgentView } from '@opentab/registry';
import type { AnchorOutcome } from './anchors.js';
import type { RequestedClaim } from './policy.js';

export type CredentialStatusName = 'Active' | 'Revoked' | 'Expired' | 'NotActivated';

/** Result of the SDK's `verifyWithNode`: the proofs verify, with one status per credential. */
export type PresentationVerification =
  | { readonly ok: true; readonly statuses: readonly CredentialStatusName[] }
  | { readonly ok: false };

export interface ChainPort {
  /** Checks the request's CCDVRA anchor (finalized, RegisterData, sent by the anchor account, hash). */
  checkRequestAnchor(request: VerificationRequestV1.Type): Promise<AnchorOutcome>;
  /** Checks the CCDVAA anchor `txHex` of an audit record. */
  checkAuditAnchor(record: VerificationAuditRecordV1.Type, txHex: string): Promise<AnchorOutcome>;
  /** Verifies the presentation's proofs against the chain (`VerifiablePresentationV1.verifyWithNode`). */
  verifyPresentation(presentation: VerifiablePresentationV1.Type): Promise<PresentationVerification>;
  /** Credential evidence of an account (`getAccountInfo`). */
  accountEvidence(address: string): Promise<AccountEvidence>;
  /** CIS-8004 `agentOf`; null for an unknown token. */
  agentOf(tokenId: bigint): Promise<AgentView | null>;
  /** An account's available balance in microCCD (`getAccountInfo`), for the ANCHOR float check. */
  accountBalance(address: string): Promise<bigint>;
}

/** Body of credential-verification-service `POST /verifiable-presentations/create-verification-request`. */
export interface CreateVerificationRequestBody {
  connectionId: string;
  resourceId: string;
  contextString: string;
  requestedClaims: RequestedClaim[];
}

/** Body of credential-verification-service `POST /verifiable-presentations/verify`. */
export interface VerifyPresentationBody {
  auditRecordId: string;
  presentation: unknown;
  verificationRequest: unknown;
}

/** The self-hosted credential-verification-service 0.3.1. Responses are returned unparsed. */
export interface VerificationServicePort {
  createVerificationRequest(body: CreateVerificationRequestBody): Promise<unknown>;
  verifyPresentation(body: VerifyPresentationBody): Promise<unknown>;
  /** Resolves when the service answers its health check; throws when it does not. */
  health(): Promise<void>;
}
