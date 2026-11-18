/**
 * `FacilitatorConcordiumSigner` (@x402/concordium 2.31.0) over the chain port and the sponsor's
 * `AccountTxSigner`, instead of the package's own key-in-memory signer. It also keeps the
 * finalized outcome of each settlement so the ledger can record the actual fee.
 */
import { Transaction, type AccountInfo } from '@concordium/web-sdk';
import type { FacilitatorConcordiumSigner, SignableV1Transaction, TransactionInfo } from '@x402/concordium';
import type { Network } from '@x402/core/types';
import type { ChainPort, TxOutcome } from '../chain/port.js';
import type { AccountTxSigner } from '../signer.js';

/** Outcomes kept for the ledger before they are taken; bounds memory if one is never taken. */
const MAX_KEPT_OUTCOMES = 1024;

export class SponsorFacilitatorSigner implements FacilitatorConcordiumSigner {
  readonly #chain: ChainPort;
  readonly #sponsor: AccountTxSigner;
  readonly #network: Network;
  readonly #outcomes = new Map<string, TxOutcome>();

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

  submitTransaction(signedTxJSON: Transaction.JSON): Promise<string> {
    return this.#chain.sendTransaction(Transaction.finalize(Transaction.signableFromJSON(signedTxJSON)));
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
