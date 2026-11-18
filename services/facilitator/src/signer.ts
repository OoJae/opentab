/**
 * Account-transaction signing: `AccountTxSigner` and its two transaction types come from
 * `@opentab/keyd` (`packages/keyd/src/signer.ts`), whose key-file and ccd-signer implementations
 * the service runs with.
 *
 * The facilitator only ever signs transactions it has fully validated: a client-signed sponsored
 * transaction as the sponsor, or a transaction it built itself as the sender (relay) or as the
 * sponsor (Browser Wallet builds).
 */
import type { AccountTransactionSignature } from '@concordium/web-sdk';

export type { AccountTxSigner, SignableTransaction, SponsoredTransaction } from '@opentab/keyd';

/** Number of signatures in an account signature map. */
export function countSignatures(signature: AccountTransactionSignature): number {
  let n = 0;
  for (const credential of Object.values(signature)) n += Object.keys(credential).length;
  return n;
}
