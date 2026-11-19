/**
 * Anchoring the report hash on chain: a RegisterData transaction whose data is
 * `"OTRPT1" ‖ sha256(canonical public report)` (38 bytes), sent and paid by Scout's wallet. Anyone
 * can recompute the hash from the published report.json and find it in the transaction.
 */
import {
  AccountAddress,
  type ConcordiumGRPCClient,
  DataBlob,
  Transaction,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import { ascii, concatBytes, fromHex } from '@opentab/codec';
import type { AccountTxSigner } from '@opentab/keyd';
import type { AnchorSigner } from '../ports.js';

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
export type AnchorGrpc = Pick<ConcordiumGRPCClient, 'getNextAccountNonce' | 'sendTransaction' | 'waitForTransactionFinalization'>;

export interface RegisterDataAnchorOptions {
  readonly grpc: AnchorGrpc;
  /** Scout's wallet: it signs as sender and pays the fee. */
  readonly wallet: AccountTxSigner;
  readonly now?: () => number;
  /** Seconds the transaction stays valid. Default 300. */
  readonly expirySeconds?: number;
  /** How long to wait for finalization, ms. Default 120 000. */
  readonly finalizationTimeoutMs?: number;
}

/** {@link AnchorSigner} that sends a RegisterData transaction from the wallet. */
export class RegisterDataAnchor implements AnchorSigner {
  readonly #o: RegisterDataAnchorOptions;

  constructor(opts: RegisterDataAnchorOptions) {
    this.#o = opts;
  }

  async anchor(data: Uint8Array): Promise<{ txHash: string }> {
    const o = this.#o;
    const sender = AccountAddress.fromBase58(o.wallet.address);
    const { nonce } = await o.grpc.getNextAccountNonce(sender);
    const now = o.now ?? Date.now;
    const signable = Transaction.registerData({ data: new DataBlob(arrayBuffer(data)) })
      .addMetadata({
        sender,
        nonce,
        expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(now() / 1000) + (o.expirySeconds ?? 300))),
      })
      .build();
    const signature = await o.wallet.signAsSender(signable);
    const hash = await o.grpc.sendTransaction(Transaction.finalize(Transaction.addSignature(signable, signature)));
    const outcome = await o.grpc.waitForTransactionFinalization(hash, o.finalizationTimeoutMs ?? 120_000);
    const summary = outcome.summary;
    if (summary === null || summary.type !== TransactionSummaryType.AccountTransaction || summary.transactionType === TransactionKindString.Failed) {
      throw new Error('the RegisterData transaction was rejected');
    }
    return { txHash: TransactionHash.toHexString(hash) };
  }
}
