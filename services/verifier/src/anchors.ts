/**
 * CCDVRA / CCDVAA anchor checks.
 *
 * An anchor is a finalized `RegisterData` transaction, sent by the verifier's anchor account, whose
 * CBOR payload decodes as the expected anchor type with a hash equal to the SDK's hash of the
 * request (VRA) or the audit record (VAA). The hashes come from @concordium/web-sdk 12.0.2
 * (`VerificationRequestV1.computeAnchorHash`, `VerificationAuditRecordV1.computeAnchorHash`), the
 * same Rust code the verification service uses to build the anchors.
 *
 * Unlike the SDK's `verifyAnchor`, this also checks the sender, so an anchor that someone else
 * registered for a weaker request is refused.
 */
import {
  AccountAddress,
  type BlockItemStatus,
  type ConcordiumGRPCClient,
  isKnown,
  isRpcError,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  VerificationAuditRecordV1,
  VerificationRequestV1,
} from '@concordium/web-sdk';
import { bytesEqual, fromHex } from '@opentab/codec';
import { refuse, VerifierError } from './errors.js';

export type AnchorKind = 'CCDVRA' | 'CCDVAA';

/** The one gRPC call anchor checks need. */
export type AnchorGrpc = Pick<ConcordiumGRPCClient, 'getBlockItemStatus'>;

export interface AnchorOutcome {
  /** Hash of the block the anchor was finalized in, lowercase hex. */
  readonly blockHash: string;
}

/** The VRA hash of a verification request. */
export function requestAnchorHash(request: VerificationRequestV1.Type): Uint8Array {
  return VerificationRequestV1.computeAnchorHash(request.context, request.subjectClaims);
}

/** The VAA hash of an audit record. */
export function auditAnchorHash(record: VerificationAuditRecordV1.Type): Uint8Array {
  return VerificationAuditRecordV1.computeAnchorHash(record);
}

function decodeAnchorHash(kind: AnchorKind, data: Uint8Array): Uint8Array {
  try {
    return kind === 'CCDVRA' ? VerificationRequestV1.decodeAnchor(data).hash : VerificationAuditRecordV1.decodeAnchor(data).hash;
  } catch {
    throw refuse('anchor_mismatch', `the ${kind} anchor payload does not decode`);
  }
}

async function fetchStatus(grpc: AnchorGrpc, txHex: string, kind: AnchorKind): Promise<BlockItemStatus> {
  try {
    return await grpc.getBlockItemStatus(TransactionHash.fromHexString(txHex));
  } catch (e) {
    if (isRpcError(e) && e.code === 'NOT_FOUND') throw refuse('anchor_not_found', `the ${kind} anchor transaction does not exist`);
    throw new VerifierError('chain_unavailable', 503, 'the node could not be queried');
  }
}

/**
 * How long {@link checkAnchor} waits for a received or committed anchor to finalize. A consent
 * attestation follows its CCDVRA anchor by seconds (the wallet prompt) and its CCDVAA anchor by
 * less than one, and testnet finalization can take longer than that.
 */
export interface FinalityWait {
  /** The longest wait in milliseconds; 0 checks once. */
  readonly timeoutMs: number;
  /** The delay between status polls in milliseconds. */
  readonly pollMs: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Check once, no waiting. */
export const NO_FINALITY_WAIT: FinalityWait = Object.freeze({ timeoutMs: 0, pollMs: 0 });

/**
 * Checks one anchor and returns the block it finalized in, waiting up to `wait.timeoutMs` for an
 * anchor the node already knows to finalize.
 * Refusals: `anchor_not_found`, `anchor_not_finalized` (409), `anchor_wrong_type`,
 * `anchor_wrong_sender`, `anchor_mismatch`.
 */
export async function checkAnchor(
  grpc: AnchorGrpc,
  txHex: string,
  kind: AnchorKind,
  expectedHash: Uint8Array,
  anchorAccount: string,
  wait: FinalityWait = NO_FINALITY_WAIT,
): Promise<AnchorOutcome> {
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + wait.timeoutMs;
  let status = await fetchStatus(grpc, txHex, kind);
  while (status.status !== TransactionStatusEnum.Finalized && wait.timeoutMs > 0 && wait.pollMs > 0 && now() + wait.pollMs <= deadline) {
    await sleep(wait.pollMs);
    status = await fetchStatus(grpc, txHex, kind);
  }
  if (status.status !== TransactionStatusEnum.Finalized) {
    throw new VerifierError('anchor_not_finalized', 409, `the ${kind} anchor is not finalized yet; retry shortly`);
  }
  const { summary, blockHash } = status.outcome;
  if (
    !isKnown(summary) ||
    summary.type !== TransactionSummaryType.AccountTransaction ||
    summary.transactionType !== TransactionKindString.RegisterData
  ) {
    throw refuse('anchor_wrong_type', `the ${kind} anchor is not a RegisterData transaction`);
  }
  if (AccountAddress.toBase58(summary.sender) !== anchorAccount) {
    throw refuse('anchor_wrong_sender', `the ${kind} anchor was not sent by the verifier's anchor account`);
  }
  let data: Uint8Array;
  try {
    data = fromHex(summary.dataRegistered.data);
  } catch {
    throw refuse('anchor_mismatch', `the ${kind} anchor payload is not hex`);
  }
  if (!bytesEqual(decodeAnchorHash(kind, data), expectedHash)) {
    throw refuse('anchor_mismatch', `the ${kind} anchor does not match`);
  }
  return { blockHash: blockHash.toJSON() };
}
