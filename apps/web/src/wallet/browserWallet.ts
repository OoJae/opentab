/**
 * WalletPort over Concordium Browser Wallet (@concordium/browser-wallet-api-helpers 3.3.0).
 *
 * The Concordium SDK (with its WebAssembly) is imported only when a wallet call needs it, so pages
 * without wallet prompts stay small. JSON from the services becomes SDK objects here, and the
 * wallet's presentation becomes plain JSON again before it leaves this module.
 */
import { detectConcordiumProvider, type WalletApi } from '@concordium/browser-wallet-api-helpers';
import type { VerificationRequestV1 as VerificationRequest } from '@concordium/web-sdk';
import { toHex } from '@opentab/codec';
import { byteArrayTypeSchema, toBase64 } from './rawParameter.js';
import { toWalletError, WalletError, type WalletPort, type WalletUpdate } from './port.js';

/** Largest presentation accepted from the wallet (the attestor caps bodies at 512 KiB). */
const MAX_PRESENTATION_CHARS = 512 * 1024;

/** AccountTransactionType.Update in the wallet API. */
const UPDATE_CONTRACT = 2;

export interface BrowserWalletOptions {
  /** How long to wait for the extension to inject its API. */
  readonly detectTimeoutMs?: number;
}

function plainJson(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined || text.length > MAX_PRESENTATION_CHARS) throw new WalletError('failed', 'The wallet returned an unusable presentation.');
  return JSON.parse(text) as unknown;
}

export function createBrowserWallet(options: BrowserWalletOptions = {}): WalletPort {
  let provider: Promise<WalletApi> | null = null;
  const getProvider = (): Promise<WalletApi> => {
    provider ??= detectConcordiumProvider(options.detectTimeoutMs ?? 3_000).catch(() => {
      provider = null;
      throw new WalletError('not_installed', 'Concordium Browser Wallet was not found in this browser.');
    });
    return provider;
  };
  const call = async <T>(fn: (p: WalletApi) => Promise<T>): Promise<T> => {
    const p = await getProvider();
    try {
      return await fn(p);
    } catch (e) {
      throw toWalletError(e);
    }
  };

  return {
    connect: () => call((p) => p.requestAccounts()),
    selectedChain: () => call(async (p) => (await p.getSelectedChain()) ?? null),
    requestPresentation: (verificationRequest) =>
      call(async (p) => {
        const { VerificationRequestV1 } = await import('@concordium/web-sdk');
        const request = VerificationRequestV1.fromJSON(verificationRequest as VerificationRequest.JSON);
        return plainJson(await p.requestVerifiablePresentationV1(request));
      }),
    sendSponsored: (sender, sponsoredTransaction) =>
      call(async (p) => {
        const { Transaction } = await import('@concordium/web-sdk');
        // The sender goes as the base58 string. Browser Wallet 2.12 forwards it to its background
        // unconverted (unlike sendTransaction) and checks it with `connectedAccounts.includes(sender)`
        // against base58 strings, so an AccountAddress object is refused before any prompt. No
        // schema: the wallet reads one only as a module schema, and the prompt works without it.
        return p.sendSponsoredTransaction(sender, Transaction.signableFromJSON(sponsoredTransaction));
      }),
    sendUpdate: (sender, update: WalletUpdate) =>
      call(async (p) => {
        const { AccountAddress, CcdAmount, ContractAddress, Energy, ReceiveName } = await import('@concordium/web-sdk');
        const payload = {
          amount: CcdAmount.zero(),
          address: ContractAddress.create(update.contract.index, update.contract.subindex),
          receiveName: ReceiveName.fromString(update.receiveName),
          maxContractExecutionEnergy: Energy.create(update.maxEnergy),
        };
        if (update.parameter.length === 0) return p.sendTransaction(AccountAddress.fromBase58(sender), UPDATE_CONTRACT, payload);
        return p.sendTransaction(AccountAddress.fromBase58(sender), UPDATE_CONTRACT, payload, toHex(update.parameter), {
          type: 'parameter',
          value: toBase64(byteArrayTypeSchema(update.parameter.length)),
        });
      }),
  };
}
