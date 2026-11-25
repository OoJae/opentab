/**
 * Connecting the wallet for a page that needs one specific account: the wallet must be on
 * Concordium testnet and the expected account must be among the connected ones.
 */
import { TESTNET_GENESIS_HEX } from '@opentab/codec';
import { useCallback, useState } from 'react';
import { UserFacingError } from '../lib/errors.js';
import type { WalletPort } from './port.js';
import { WalletError } from './port.js';

export type ConnectState =
  | { readonly status: 'idle' }
  | { readonly status: 'running' }
  | { readonly status: 'done'; readonly account: string }
  | { readonly status: 'error'; readonly error: unknown };

/** Connects and checks the chain and the account. Throws a describable error otherwise. */
export async function connectOwner(wallet: WalletPort, expected: string, what: string): Promise<string> {
  const accounts = await wallet.connect();
  const chain = await wallet.selectedChain();
  if (chain === null) throw new WalletError('locked', 'The wallet is locked. Unlock it and try again.');
  if (chain.toLowerCase() !== TESTNET_GENESIS_HEX) throw new UserFacingError('Switch Browser Wallet to Concordium testnet, then connect again.');
  if (!accounts.includes(expected)) {
    // Browser Wallet connects a site per account; a page cannot ask for one more account.
    throw new UserFacingError(
      `Connect the account that ${what}: ${expected}. In Browser Wallet, select that account; if the wallet’s header says “Not connected” for this site, use Connect there (or remove this site under Connected sites and connect again, choosing that account). Then connect again here.`,
    );
  }
  return expected;
}

export function useOwnerWallet(wallet: WalletPort, expected: string, what: string): { state: ConnectState; connect: () => Promise<void> } {
  const [state, setState] = useState<ConnectState>({ status: 'idle' });
  const connect = useCallback(async () => {
    setState({ status: 'running' });
    try {
      setState({ status: 'done', account: await connectOwner(wallet, expected, what) });
    } catch (error) {
      setState({ status: 'error', error });
    }
  }, [wallet, expected, what]);
  return { state, connect };
}
