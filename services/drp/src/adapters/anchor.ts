/**
 * {@link AnchorSigner} over web-sdk 12: a plain (unsponsored) RegisterData transaction from the
 * anchor account, signed by an account signer (keyd's `KeyFileAccountSigner` or
 * `CcdSignerAccountSigner` fit the {@link AnchorAccountSigner} shape), sent over gRPC and awaited
 * until finalized. The anchor account pays the fee.
 */
import {
  AccountAddress,
  type AccountTransactionSignature,
  type ConcordiumGRPCClient,
  DataBlob,
  isKnown,
  Transaction,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import type { AnchorSigner } from '../ports.js';

/** Signs a web-sdk transaction as its sender (detached signature). */
export interface AnchorAccountSigner {
  /** Base58check address of the anchor account. */
  readonly address: string;
  signAsSender(tx: Transaction.Signable): Promise<AccountTransactionSignature>;
}

export type AnchorGrpcClient = Pick<ConcordiumGRPCClient, 'getNextAccountNonce' | 'sendTransaction' | 'waitForTransactionFinalization'>;

export interface GrpcAnchorSignerOptions {
  /** Seconds the transaction stays valid. Default 300. */
  readonly expirySeconds?: number;
  /** How long to wait for finalization, ms. Default 120 000. */
  readonly finalizationTimeoutMs?: number;
  readonly now?: () => number;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

export class GrpcAnchorSigner implements AnchorSigner {
  readonly #client: AnchorGrpcClient;
  readonly #signer: AnchorAccountSigner;
  readonly #expiry: number;
  readonly #timeout: number;
  readonly #now: () => number;

  constructor(client: AnchorGrpcClient, signer: AnchorAccountSigner, opts: GrpcAnchorSignerOptions = {}) {
    this.#client = client;
    this.#signer = signer;
    this.#expiry = opts.expirySeconds ?? 300;
    this.#timeout = opts.finalizationTimeoutMs ?? 120_000;
    this.#now = opts.now ?? Date.now;
  }

  async registerData(payload: Uint8Array): Promise<{ readonly txHash: string }> {
    const sender = AccountAddress.fromBase58(this.#signer.address);
    const { nonce } = await this.#client.getNextAccountNonce(sender);
    const signable = Transaction.registerData({ data: new DataBlob(arrayBuffer(payload)) })
      .addMetadata({ sender, nonce, expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(this.#now() / 1000) + this.#expiry)) })
      .build();
    const signature = await this.#signer.signAsSender(signable);
    const hash = await this.#client.sendTransaction(Transaction.finalize(Transaction.addSignature(signable, signature)));
    const outcome = await this.#client.waitForTransactionFinalization(hash, this.#timeout);
    const summary = outcome.summary;
    if (!isKnown(summary) || summary.type !== TransactionSummaryType.AccountTransaction || summary.transactionType !== TransactionKindString.RegisterData) {
      throw new Error('the anchor transaction did not register data');
    }
    return { txHash: TransactionHash.toHexString(hash) };
  }
}
