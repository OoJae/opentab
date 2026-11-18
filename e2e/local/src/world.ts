/**
 * TEST-ONLY identities for the local loop: accounts, agents and session keys derived from public
 * labels, so anyone can recompute them. They are never funded anywhere and must never be used for
 * anything real.
 */
import { AccountAddress, CcdAmount, SequenceNumber, type AccountInfo } from '@concordium/web-sdk';
import { ed25519PublicKey, sha256, toHex, utf8 } from '@opentab/codec';
import { KeyFileAccountSigner, parseWalletExport } from '@opentab/keyd';

/** A deterministic TEST-ONLY 32-byte seed for `label`. */
export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab e2e TEST-ONLY seed: ${label}`));
}

export interface TestAccount {
  readonly label: string;
  /** Base58check address. */
  readonly address: string;
  /** The 32 address bytes. */
  readonly raw: Uint8Array;
  readonly publicKeyHex: string;
  /** keyd's key-file account signer over an in-memory Browser Wallet export. */
  readonly signer: KeyFileAccountSigner;
}

/** A deterministic TEST-ONLY single-key account. */
export function testAccount(label: string): TestAccount {
  const seed = testSeed(`account ${label}`);
  const raw = sha256(utf8(`opentab e2e TEST-ONLY address: ${label}`));
  const copy = new Uint8Array(32);
  copy.set(raw);
  const address = AccountAddress.fromBuffer(copy.buffer).address;
  const publicKeyHex = toHex(ed25519PublicKey(seed));
  const exported = {
    type: 'concordium-browser-wallet-account',
    v: 0,
    environment: 'testnet',
    value: {
      accountKeys: { keys: { 0: { keys: { 0: { signKey: toHex(seed), verifyKey: publicKeyHex } }, threshold: 1 } }, threshold: 1 },
      address,
      credentials: { 0: 'aa' },
    },
  };
  return { label, address, raw, publicKeyHex, signer: new KeyFileAccountSigner(parseWalletExport(exported)) };
}

/** A minimal `AccountInfo` with one credential holding the account's key (what signature checks read). */
export function accountInfo(account: TestAccount, nonce: bigint, balance: bigint): AccountInfo {
  return {
    accountAddress: AccountAddress.fromBase58(account.address),
    accountNonce: SequenceNumber.create(nonce),
    accountAmount: CcdAmount.fromMicroCcd(balance),
    accountAvailableBalance: CcdAmount.fromMicroCcd(balance),
    accountThreshold: 1,
    accountCredentials: {
      0: {
        v: 0,
        value: {
          type: 'normal',
          contents: { credentialPublicKeys: { keys: { 0: { schemeId: 'Ed25519', verifyKey: account.publicKeyHex } }, threshold: 1 } },
        },
      },
    },
    accountTokens: [],
  } as unknown as AccountInfo;
}
