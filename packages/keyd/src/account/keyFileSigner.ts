/**
 * An {@link AccountTxSigner} backed by an exported Browser Wallet key file, for dev and CI. It signs
 * web-sdk 12 transactions as the sender or, for Protocol 10 sponsored AccountTransactionV1s, as the
 * sponsor, and returns detached signatures without mutating the transaction.
 */
import type { AccountTransactionSignature } from '@concordium/web-sdk';
import { toHex } from '@opentab/codec';
import { KeydError } from '../errors.js';
import type { AccountTxSigner, SignableTransaction, SponsoredTransaction } from '../signer.js';
import { assertRole, transactionDigest, type TxRole } from './transaction.js';
import { destroyWallet, type LoadedWallet, loadWalletExport, type WalletLoadOptions } from './walletExport.js';

export class KeyFileAccountSigner implements AccountTxSigner {
  readonly address: string;
  readonly #wallet: LoadedWallet;

  constructor(wallet: LoadedWallet) {
    this.#wallet = wallet;
    this.address = wallet.address;
  }

  /** Loads the export at `file` (owner-only, outside the repo; the path is supplied at runtime). */
  static async fromFile(file: string, opts: WalletLoadOptions = {}): Promise<KeyFileAccountSigner> {
    return new KeyFileAccountSigner(await loadWalletExport(file, opts));
  }

  signAsSender(tx: SignableTransaction): Promise<AccountTransactionSignature> {
    return this.#sign(tx, 'sender');
  }

  signAsSponsor(tx: SponsoredTransaction): Promise<AccountTransactionSignature> {
    return this.#sign(tx, 'sponsor');
  }

  /** Wipes the keys from memory; the signer is unusable afterwards. */
  destroy(): void {
    destroyWallet(this.#wallet);
  }

  async #sign(tx: SignableTransaction, role: TxRole): Promise<AccountTransactionSignature> {
    const budget = assertRole(tx, role, this.address);
    if (BigInt(this.#wallet.keys.length) > budget) {
      throw new KeydError(
        'invalid_message',
        `the transaction allows ${budget} ${role} signature(s) but the export holds ${this.#wallet.keys.length} keys`,
      );
    }
    const digest = transactionDigest(tx);
    const out: AccountTransactionSignature = {};
    for (const k of this.#wallet.keys) {
      const cred = (out[k.credential] ??= {});
      cred[k.key] = toHex(k.secret.sign(digest));
    }
    return out;
  }
}
