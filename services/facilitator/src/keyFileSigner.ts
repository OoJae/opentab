/**
 * Loads the sponsor and relay signers from Concordium Browser Wallet key exports with keyd's
 * key-file `AccountTxSigner` (dev, CI and the testnet deployment). The export lives outside the
 * repository at an absolute path and must be owner-only (keyd refuses group or world access and
 * symlinks).
 */
import { isAbsolute } from 'node:path';
import { destroyWallet, KeyFileAccountSigner, loadWalletExport } from '@opentab/keyd';

/** Options for {@link loadKeyFileSigner}. */
export interface KeyFileOptions {
  /** Required `environment` of the export. Default `testnet`. */
  readonly environment?: string;
}

/**
 * Loads a Browser Wallet key export as keyd's {@link KeyFileAccountSigner}. The path must be
 * absolute, the export must be for `environment` (testnet by default), and the account must sign
 * with exactly one key, because every transaction this service builds or co-signs reserves energy
 * for one signature per role.
 */
export async function loadKeyFileSigner(path: string, opts: KeyFileOptions = {}): Promise<KeyFileAccountSigner> {
  if (!isAbsolute(path)) throw new Error(`key file path must be absolute: ${path}`);
  const wallet = await loadWalletExport(path, { environment: opts.environment ?? 'testnet' });
  if (wallet.keys.length !== 1) {
    destroyWallet(wallet);
    throw new Error(`key file ${path} holds ${wallet.keys.length} keys; a single-key account is required`);
  }
  return new KeyFileAccountSigner(wallet);
}
