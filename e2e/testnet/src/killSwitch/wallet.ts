/**
 * The owner's wallet for the web app's own `closeLine` (apps/web/src/lib/closeLine.ts, what the
 * `/close/<lineId>` page runs), backed by a key file instead of Browser Wallet: it does what Browser
 * Wallet's `sendSponsoredTransaction` does with the facilitator's sponsor-signed build (adds the
 * sender's signature, finalizes and sends it) and nothing else. The key file is read by path when it
 * signs, and the signer is wiped right after.
 */
import { Transaction, TransactionHash } from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { KeyFileAccountSigner } from '@opentab/keyd';
import type { WalletPort } from '../../../../apps/web/src/wallet/port.js';

/** Only `sendSponsored` is used by `closeLine`; every other wallet request is refused. */
export function keyFileSponsoredWallet(o: { readonly grpc: Pick<ConcordiumGRPCNodeClient, 'sendTransaction'>; readonly keyFile: string; readonly account: string }): WalletPort {
  const refuse = (what: string) => (): never => {
    throw new Error(`the key-file wallet does not ${what}`);
  };
  return {
    connect: async () => [o.account],
    selectedChain: refuse('report a chain'),
    requestPresentation: refuse('make presentations'),
    sendUpdate: refuse('send unsponsored updates'),
    async sendSponsored(sender, sponsoredTransaction) {
      if (sender !== o.account) throw new Error(`the key-file wallet holds ${o.account}, not ${sender}`);
      const signable = Transaction.signableFromJSON(sponsoredTransaction as Parameters<typeof Transaction.signableFromJSON>[0]);
      const signer = await KeyFileAccountSigner.fromFile(o.keyFile);
      try {
        if (signer.address !== o.account) throw new Error(`the key file is not ${o.account}'s`);
        const finalized = Transaction.finalize(Transaction.addSignature(signable, await signer.signAsSender(signable)));
        return TransactionHash.toHexString(await o.grpc.sendTransaction(finalized));
      } finally {
        signer.destroy();
      }
    },
  };
}
