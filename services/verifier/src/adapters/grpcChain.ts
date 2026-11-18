/**
 * The real {@link ChainPort}: web-sdk 12.0.2 gRPC for anchors and presentation verification, and
 * @opentab/registry for account evidence and CIS-8004 reads. Read-only.
 */
import {
  type ConcordiumGRPCClient,
  CredentialStatus,
  isRpcError,
  VerifiablePresentationV1,
  type VerificationAuditRecordV1,
  type VerificationRequestV1,
} from '@concordium/web-sdk';
import type { AccountEvidence, AgentView, RegistryReader } from '@opentab/registry';
import { type AnchorOutcome, auditAnchorHash, checkAnchor, requestAnchorHash } from '../anchors.js';
import { refuse, VerifierError } from '../errors.js';
import type { ChainPort, CredentialStatusName, PresentationVerification } from '../ports.js';

const STATUS_NAMES: Record<CredentialStatus, CredentialStatusName> = {
  [CredentialStatus.Active]: 'Active',
  [CredentialStatus.Revoked]: 'Revoked',
  [CredentialStatus.Expired]: 'Expired',
  [CredentialStatus.NotActivated]: 'NotActivated',
};

function unavailable(): VerifierError {
  return new VerifierError('chain_unavailable', 503, 'the node or a registry could not be read');
}

export class GrpcChain implements ChainPort {
  readonly #grpc: ConcordiumGRPCClient;
  readonly #registry: Pick<RegistryReader, 'accountEvidence' | 'agentOf'>;
  readonly #anchorAccount: string;

  /** `anchorAccount` is the base58 address of the verifier's anchor account. */
  constructor(grpc: ConcordiumGRPCClient, registry: Pick<RegistryReader, 'accountEvidence' | 'agentOf'>, anchorAccount: string) {
    this.#grpc = grpc;
    this.#registry = registry;
    this.#anchorAccount = anchorAccount;
  }

  checkRequestAnchor(request: VerificationRequestV1.Type): Promise<AnchorOutcome> {
    return checkAnchor(this.#grpc, request.transactionRef.toJSON(), 'CCDVRA', requestAnchorHash(request), this.#anchorAccount);
  }

  checkAuditAnchor(record: VerificationAuditRecordV1.Type, txHex: string): Promise<AnchorOutcome> {
    return checkAnchor(this.#grpc, txHex, 'CCDVAA', auditAnchorHash(record), this.#anchorAccount);
  }

  async verifyPresentation(presentation: VerifiablePresentationV1.Type): Promise<PresentationVerification> {
    try {
      const result = await VerifiablePresentationV1.verifyWithNode(presentation, this.#grpc, 'Testnet');
      if (result.type === 'failed') return { ok: false };
      return { ok: true, statuses: result.result.credentialsStatus.map((s) => STATUS_NAMES[s]) };
    } catch (e) {
      // Metadata lookups throw for unknown or initial credentials; node errors are not a verdict.
      if (isRpcError(e) && e.code !== 'NOT_FOUND') throw unavailable();
      return { ok: false };
    }
  }

  async accountEvidence(address: string): Promise<AccountEvidence> {
    try {
      return await this.#registry.accountEvidence(address);
    } catch (e) {
      if (isRpcError(e) && e.code === 'NOT_FOUND') throw refuse('owner_not_found', 'the owner account does not exist');
      throw unavailable();
    }
  }

  async agentOf(tokenId: bigint): Promise<AgentView | null> {
    try {
      return await this.#registry.agentOf(tokenId);
    } catch {
      // Includes RegistryChangedError: tab_bureau would refuse openLine with RegistryChanged too.
      throw unavailable();
    }
  }
}
