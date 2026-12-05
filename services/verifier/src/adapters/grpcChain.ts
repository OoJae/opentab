/**
 * The real {@link ChainPort}: web-sdk 12.0.2 gRPC for anchors and presentation verification, and
 * @opentab/registry for account evidence and CIS-8004 reads. Read-only.
 */
import {
  AccountAddress,
  type ConcordiumGRPCClient,
  CredentialStatus,
  isRpcError,
  VerifiablePresentationV1,
  type VerificationAuditRecordV1,
  type VerificationRequestV1,
} from '@concordium/web-sdk';
import type { AccountEvidence, AgentView, RegistryReader } from '@opentab/registry';
import { type AnchorOutcome, auditAnchorHash, checkAnchor, type FinalityWait, requestAnchorHash } from '../anchors.js';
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

/** Told about each node or registry read that ends in `chain_unavailable`, before the refusal. */
export type ChainReadFailure = (read: 'agentOf' | 'accountEvidence' | 'verifyPresentation' | 'accountBalance', error: unknown) => void;

/** Primitive log fields for a failed read: the error's class, gRPC code and message (no payloads). */
export function chainFailureFields(read: string, error: unknown): Record<string, string> {
  const e = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  return {
    read,
    error: typeof e?.name === 'string' ? e.name : typeof error,
    code: typeof e?.code === 'string' || typeof e?.code === 'number' ? String(e.code) : '',
    message: typeof e?.message === 'string' ? e.message.slice(0, 300) : '',
  };
}

/**
 * Anchors are waited for up to 60 s, polled every 2 s: the web app allows `/consent/attest` 120 s,
 * and both anchors may still be finalizing when it is called.
 */
export const ANCHOR_FINALITY_WAIT: FinalityWait = Object.freeze({ timeoutMs: 60_000, pollMs: 2_000 });

export class GrpcChain implements ChainPort {
  readonly #grpc: ConcordiumGRPCClient;
  readonly #registry: Pick<RegistryReader, 'accountEvidence' | 'agentOf'>;
  readonly #anchorAccount: string;
  readonly #finality: FinalityWait;
  readonly #onFailure: ChainReadFailure;

  /** `anchorAccount` is the base58 address of the verifier's anchor account. */
  constructor(
    grpc: ConcordiumGRPCClient,
    registry: Pick<RegistryReader, 'accountEvidence' | 'agentOf'>,
    anchorAccount: string,
    finality: FinalityWait = ANCHOR_FINALITY_WAIT,
    onFailure: ChainReadFailure = () => {},
  ) {
    this.#grpc = grpc;
    this.#registry = registry;
    this.#anchorAccount = anchorAccount;
    this.#finality = finality;
    this.#onFailure = onFailure;
  }

  checkRequestAnchor(request: VerificationRequestV1.Type): Promise<AnchorOutcome> {
    return checkAnchor(this.#grpc, request.transactionRef.toJSON(), 'CCDVRA', requestAnchorHash(request), this.#anchorAccount, this.#finality);
  }

  checkAuditAnchor(record: VerificationAuditRecordV1.Type, txHex: string): Promise<AnchorOutcome> {
    return checkAnchor(this.#grpc, txHex, 'CCDVAA', auditAnchorHash(record), this.#anchorAccount, this.#finality);
  }

  async verifyPresentation(presentation: VerifiablePresentationV1.Type): Promise<PresentationVerification> {
    try {
      const result = await VerifiablePresentationV1.verifyWithNode(presentation, this.#grpc, 'Testnet');
      if (result.type === 'failed') return { ok: false };
      return { ok: true, statuses: result.result.credentialsStatus.map((s) => STATUS_NAMES[s]) };
    } catch (e) {
      // Metadata lookups throw for unknown or initial credentials; node errors are not a verdict.
      if (isRpcError(e) && e.code !== 'NOT_FOUND') {
        this.#onFailure('verifyPresentation', e);
        throw unavailable();
      }
      return { ok: false };
    }
  }

  async accountEvidence(address: string): Promise<AccountEvidence> {
    try {
      return await this.#registry.accountEvidence(address);
    } catch (e) {
      if (isRpcError(e) && e.code === 'NOT_FOUND') throw refuse('owner_not_found', 'the owner account does not exist');
      this.#onFailure('accountEvidence', e);
      throw unavailable();
    }
  }

  async accountBalance(address: string): Promise<bigint> {
    try {
      const info = await this.#grpc.getAccountInfo(AccountAddress.fromBase58(address));
      return info.accountAvailableBalance.microCcdAmount;
    } catch (e) {
      this.#onFailure('accountBalance', e);
      throw unavailable();
    }
  }

  async agentOf(tokenId: bigint): Promise<AgentView | null> {
    try {
      return await this.#registry.agentOf(tokenId);
    } catch (e) {
      // Includes RegistryChangedError: tab_bureau would refuse openLine with RegistryChanged too.
      this.#onFailure('agentOf', e);
      throw unavailable();
    }
  }
}
