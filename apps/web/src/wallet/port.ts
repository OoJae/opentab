/**
 * The wallet as the pages use it. The real adapter (browserWallet.ts) talks to Concordium Browser
 * Wallet; tests use a fake. The page never sees, asks for or handles a key or a recovery phrase:
 * every signature happens inside the wallet after the person approves it there.
 */

/** A contract update the wallet signs and pays for itself (onboarding steps that are not sponsored). */
export interface WalletUpdate {
  readonly contract: { readonly index: bigint; readonly subindex: bigint };
  /** `<contract name>.<entrypoint>`. */
  readonly receiveName: string;
  /** Raw parameter bytes, exactly as the codec encodes them. */
  readonly parameter: Uint8Array;
  readonly maxEnergy: bigint;
}

export interface WalletPort {
  /** Asks the wallet to connect; resolves with the connected account addresses (base58). */
  connect(): Promise<string[]>;
  /** Genesis hash (hex) of the chain selected in the wallet, or null when it is locked. */
  selectedChain(): Promise<string | null>;
  /** Asks for a V1 presentation answering `verificationRequest` (its JSON); resolves with the presentation JSON. */
  requestPresentation(verificationRequest: unknown): Promise<unknown>;
  /** Asks the wallet to sign and send a sponsor-signed transaction (web-sdk JSON); resolves with the tx hash. */
  sendSponsored(sender: string, sponsoredTransaction: unknown): Promise<string>;
  /** Asks the wallet to sign, pay for and send a contract update; resolves with the tx hash. */
  sendUpdate(sender: string, update: WalletUpdate): Promise<string>;
}

export type WalletErrorCode = 'not_installed' | 'rejected' | 'locked' | 'failed';

export class WalletError extends Error {
  override readonly name = 'WalletError';
  readonly code: WalletErrorCode;

  constructor(code: WalletErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Maps whatever the wallet threw to a WalletError without echoing wallet internals. */
export function toWalletError(e: unknown): WalletError {
  if (e instanceof WalletError) return e;
  const message = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  if (/reject|denied|declin|cancel|closed/i.test(message)) return new WalletError('rejected', 'You declined the request in the wallet.');
  if (/lock/i.test(message)) return new WalletError('locked', 'The wallet is locked. Unlock it and try again.');
  return new WalletError('failed', 'The wallet could not complete the request.');
}
