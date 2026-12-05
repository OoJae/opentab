/**
 * `FacilitatorConcordiumSigner` (@x402/concordium 2.31.0) over the chain port and the sponsor's
 * `AccountTxSigner`, instead of the package's own key-in-memory signer. It also keeps the
 * finalized outcome of each settlement so the ledger can record the actual fee.
 *
 * The x402 scheme co-signs and submits inside its own `settle`. A settlement that runs through
 * {@link SponsorFacilitatorSigner.submitting} has its transaction hash (SHA-256 of the block item,
 * `transactionHash`) handed to the caller before the transaction is sent, so the ledger holds it
 * ahead of submission, as for every other sponsored transaction (`Pipeline.run`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Transaction, type AccountInfo } from '@concordium/web-sdk';
import type { FacilitatorConcordiumSigner, SignableV1Transaction, TransactionInfo } from '@x402/concordium';
import type { Network } from '@x402/core/types';
import type { ChainPort, TxOutcome } from '../chain/port.js';
import type { AccountTxSigner } from '../signer.js';
import { transactionHash } from '../tx/wire.js';

/** One settlement's submission, as {@link SponsorFacilitatorSigner.submitting} sees it. */
export interface Submission {
  /**
   * Records the hash before the transaction is sent (the ledger writes it ahead). When it throws,
   * nothing is sent: the error is kept in {@link Submission.refused}.
   */
  readonly beforeSubmit: (txHash: string) => Promise<void>;
  /** The hash of the transaction, once it was recorded and is about to be sent. */
  txHash: string | null;
  /** Why `beforeSubmit` refused the submission (nothing was sent), else undefined. */
  refused?: unknown;
  /**
   * Set when the node answered the submission with an error and then could not say whether it has
   * the transaction: it may be on chain, so its reservation must not be released.
   */
  uncertain: boolean;
}

/** Outcomes kept for the ledger before they are taken; bounds memory if one is never taken. */
const MAX_KEPT_OUTCOMES = 1024;

export class SponsorFacilitatorSigner implements FacilitatorConcordiumSigner {
  readonly #chain: ChainPort;
  readonly #sponsor: AccountTxSigner;
  readonly #network: Network;
  readonly #outcomes = new Map<string, TxOutcome>();
  readonly #submission = new AsyncLocalStorage<Submission>();

  constructor(chain: ChainPort, sponsor: AccountTxSigner, network: Network) {
    this.#chain = chain;
    this.#sponsor = sponsor;
    this.#network = network;
  }

  getAddress(): string {
    return this.#sponsor.address;
  }

  getNetwork(): Network {
    return this.#network;
  }

  getAccountInfo(address: string): Promise<AccountInfo> {
    return this.#chain.getAccountInfo(address);
  }

  async addSponsorSignature(tx: SignableV1Transaction): Promise<Transaction.JSON> {
    const signable = Transaction.signableFromJSON(tx);
    if (signable.version !== 1 || signable.header.sponsor?.account.address !== this.#sponsor.address) {
      throw new Error('transaction is not sponsored by this facilitator');
    }
    const signature = await this.#sponsor.signAsSponsor(signable);
    return Transaction.toJSON(Transaction.addSponsorSignature(signable, signature));
  }

  /**
   * Runs one x402 settlement with `submission` in scope: its transaction hash goes to
   * `submission.beforeSubmit` before the transaction is sent.
   */
  submitting<T>(submission: Submission, settle: () => Promise<T>): Promise<T> {
    return this.#submission.run(submission, settle);
  }

  async submitTransaction(signedTxJSON: Transaction.JSON): Promise<string> {
    const finalized = Transaction.finalize(Transaction.signableFromJSON(signedTxJSON));
    const txHash = transactionHash(finalized);
    const submission = this.#submission.getStore();
    if (submission !== undefined) {
      try {
        await submission.beforeSubmit(txHash);
      } catch (e) {
        submission.refused = e;
        throw e;
      }
      submission.txHash = txHash;
    }
    try {
      return await this.#chain.sendTransaction(finalized);
    } catch (e) {
      // The node may have taken it although the call failed (a lost answer): ask before failing.
      let status;
      try {
        status = this.#chain.transactionStatus === undefined ? 'unknown' : await this.#chain.transactionStatus(txHash);
      } catch {
        if (submission !== undefined) submission.uncertain = true;
        throw e;
      }
      if (status !== 'unknown') return txHash;
      throw e;
    }
  }

  async waitForFinalization(txHash: string, timeoutMs?: number): Promise<TransactionInfo> {
    const outcome = await this.#chain.waitForFinalization(txHash, timeoutMs ?? 60_000);
    this.#outcomes.set(txHash, outcome);
    while (this.#outcomes.size > MAX_KEPT_OUTCOMES) {
      const oldest = this.#outcomes.keys().next().value;
      if (oldest === undefined) break;
      this.#outcomes.delete(oldest);
    }
    if (!outcome.ok) throw new Error(`Transaction ${txHash} failed on-chain: ${outcome.rejectReason ?? 'rejected'}`);
    const info: TransactionInfo = { txHash, status: 'finalized', sender: outcome.sender };
    if (outcome.transfer !== null) {
      info.recipient = outcome.transfer.to;
      info.amount = outcome.transfer.amount.toString();
      info.asset = outcome.transfer.asset;
    }
    return info;
  }

  async getTokenBalance(address: string, tokenId: string): Promise<bigint | undefined> {
    return (await this.#chain.getAccountTokenState(address, tokenId))?.balance;
  }

  async getTokenDecimals(tokenId: string): Promise<number> {
    const state = await this.#chain.getTokenState(tokenId);
    if (state === null) throw new Error(`unknown token ${tokenId}`);
    return state.decimals;
  }

  /** The finalized outcome of `txHash`, removed from the cache; undefined if never finalized here. */
  takeOutcome(txHash: string): TxOutcome | undefined {
    const outcome = this.#outcomes.get(txHash);
    this.#outcomes.delete(txHash);
    return outcome;
  }
}
