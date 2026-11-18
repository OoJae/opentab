/**
 * TEST-ONLY accounts: ed25519 keys derived from public labels, never funded anywhere.
 */
import { AccountAddress, CcdAmount, SequenceNumber, type AccountInfo } from '@concordium/web-sdk';
import { ed25519PublicKey, sha256, toHex, utf8 } from '@opentab/codec';
import { KeyFileAccountSigner, parseWalletExport } from '@opentab/keyd';
import { arrayBuffer } from '../../src/tx/wire.js';

export interface TestAccount {
  readonly label: string;
  readonly address: string;
  readonly raw: Uint8Array;
  readonly seedHex: string;
  readonly publicKeyHex: string;
  readonly signer: KeyFileAccountSigner;
}

/** A deterministic TEST-ONLY account for `label`. */
export function testAccount(label: string): TestAccount {
  const seed = sha256(utf8(`opentab facilitator test-only seed: ${label}`));
  const raw = sha256(utf8(`opentab facilitator test-only address: ${label}`));
  const address = AccountAddress.fromBuffer(arrayBuffer(raw)).address;
  const seedHex = toHex(seed);
  const publicKeyHex = toHex(ed25519PublicKey(seed));
  return {
    label,
    address,
    raw,
    seedHex,
    publicKeyHex,
    signer: new KeyFileAccountSigner(parseWalletExport(walletExport(address, seedHex, publicKeyHex))),
  };
}

/** A single-key Browser Wallet export of a TEST-ONLY account. */
export function walletExport(address: string, signKey: string, verifyKey: string, environment = 'testnet'): unknown {
  return {
    type: 'concordium-browser-wallet-account',
    v: 0,
    environment,
    value: { accountKeys: { keys: { 0: { keys: { 0: { signKey, verifyKey } }, threshold: 1 } }, threshold: 1 }, address, credentials: { 0: 'aa' } },
  };
}

/** A minimal `AccountInfo` with one credential holding the account's key. */
export function accountInfo(account: TestAccount, nonce: bigint, balanceMicroCcd: bigint): AccountInfo {
  return {
    accountAddress: AccountAddress.fromBase58(account.address),
    accountNonce: SequenceNumber.create(nonce),
    accountAmount: CcdAmount.fromMicroCcd(balanceMicroCcd),
    accountAvailableBalance: CcdAmount.fromMicroCcd(balanceMicroCcd),
    accountThreshold: 1,
    accountCredentials: {
      0: {
        v: 0,
        value: {
          type: 'normal',
          contents: {
            credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: account.publicKeyHex } }, threshold: 1 },
          },
        },
      },
    },
    accountTokens: [],
  } as unknown as AccountInfo;
}
