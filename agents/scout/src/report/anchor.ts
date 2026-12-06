/**
 * Anchoring the report hash on chain: a RegisterData transaction whose data is
 * `"OTRPT1" ‖ sha256(canonical public report)` (38 bytes), sent and paid by Scout's wallet. Anyone
 * can recompute the hash from the published report.json and find it in the transaction.
 */
import {
  AccountAddress,
  type BlockItemSummaryInBlock,
  type ConcordiumGRPCClient,
  DataBlob,
  Transaction,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import { ascii, concatBytes, fromHex } from '@opentab/codec';
import type { AccountTxSigner } from '@opentab/keyd';
import type { AnchorOutcome, AnchorSigner, SentAnchor } from '../ports.js';

/** Domain tag of a Scout report anchor. */
export const REPORT_ANCHOR_TAG = 'OTRPT1';

/** The RegisterData payload for a report hash (64 hex characters). */
export function reportAnchorData(hashHex: string): Uint8Array {
  return concatBytes(ascii(REPORT_ANCHOR_TAG), fromHex(hashHex, 32));
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/** The gRPC calls the anchor needs. */
export type AnchorGrpc = Pick<ConcordiumGRPCClient, 'getNextAccountNonce' | 'sendTransaction' | 'waitForTransactionFinalization' | 'getBlockItemStatus'>;

/** Whether a finalized block item is a successful account transaction (a RegisterData that took effect). */
function succeeded(outcome: BlockItemSummaryInBlock): boolean {
  const summary = outcome.summary;
  return summary !== null && summary.type === TransactionSummaryType.AccountTransaction && summary.transactionType !== TransactionKindString.Failed;
}

export interface RegisterDataAnchorOptions {
  readonly grpc: AnchorGrpc;
  /** Scout's wallet: it signs as sender and pays the fee. */
  readonly wallet: AccountTxSigner;
  readonly now?: () => number;
  /** Seconds the transaction stays valid. Default 300. */
  readonly expirySeconds?: number;
  /** How long to wait for finalization, ms. Default 120 000. */
  readonly finalizationTimeoutMs?: number;
  /**
   * Runs the nonce read, the signature and the send with the wallet to themselves (Scout's
   * settlement gate: no settleTab from the same wallet takes the nonce meanwhile). The wait for
   * finalization runs after it: once the node has the transaction, the next nonce it answers is
   * past this one. Default: no coordination.
   */
  readonly exclusive?: <R>(task: () => Promise<R>) => Promise<R>;
}

/** {@link AnchorSigner} that sends a RegisterData transaction from the wallet. */
export class RegisterDataAnchor implements AnchorSigner {
  readonly #o: RegisterDataAnchorOptions;

  constructor(opts: RegisterDataAnchorOptions) {
    this.#o = opts;
  }

  async anchor(data: Uint8Array, opts: { readonly onSent?: (sent: SentAnchor) => Promise<void> | void } = {}): Promise<{ txHash: string }> {
    const o = this.#o;
    const exclusive = o.exclusive ?? (<R>(task: () => Promise<R>) => task());
    const sender = AccountAddress.fromBase58(o.wallet.address);
    const now = o.now ?? Date.now;
    const expirySeconds = Math.floor(now() / 1000) + (o.expirySeconds ?? 300);
    const hash = await exclusive(async () => {
      const { nonce } = await o.grpc.getNextAccountNonce(sender);
      const signable = Transaction.registerData({ data: new DataBlob(arrayBuffer(data)) })
        .addMetadata({ sender, nonce, expiry: TransactionExpiry.fromEpochSeconds(BigInt(expirySeconds)) })
        .build();
      const signature = await o.wallet.signAsSender(signable);
      return o.grpc.sendTransaction(Transaction.finalize(Transaction.addSignature(signable, signature)));
    });
    const txHash = TransactionHash.toHexString(hash);
    await opts.onSent?.({ txHash, expiresAt: expirySeconds * 1000 });
    const outcome = await o.grpc.waitForTransactionFinalization(hash, o.finalizationTimeoutMs ?? 120_000);
    if (!succeeded(outcome)) throw new Error('the RegisterData transaction was rejected');
    return { txHash };
  }

  async outcome(txHash: string): Promise<AnchorOutcome> {
    let status;
    try {
      status = await this.#o.grpc.getBlockItemStatus(TransactionHash.fromHexString(txHash));
    } catch (e) {
      // gRPC NOT_FOUND: the node has never seen this transaction (or dropped it).
      if ((e as { code?: unknown } | null)?.code === 'NOT_FOUND') return 'absent';
      throw e;
    }
    if (status.status !== TransactionStatusEnum.Finalized) return 'pending';
    return succeeded(status.outcome) ? 'finalized' : 'failed';
  }
}
