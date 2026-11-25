// @vitest-environment jsdom
import type { WalletApi } from '@concordium/browser-wallet-api-helpers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserWallet } from '../src/wallet/browserWallet.js';
import { toWalletError, WalletError } from '../src/wallet/port.js';
import { BUREAU_INDEX, NOW, OWNER, sponsoredJson, TESTNET_GENESIS } from './fakes.js';

type Calls = { name: string; args: unknown[] }[];

function install(overrides: Partial<Record<keyof WalletApi, (...args: unknown[]) => unknown>> = {}): Calls {
  const calls: Calls = [];
  const record =
    (name: string, answer: (...args: unknown[]) => unknown) =>
    async (...args: unknown[]) => {
      calls.push({ name, args });
      return answer(...args);
    };
  const api = {
    requestAccounts: record('requestAccounts', () => [OWNER]),
    getSelectedChain: record('getSelectedChain', () => TESTNET_GENESIS),
    sendTransaction: record('sendTransaction', () => 'ab'.repeat(32)),
    sendSponsoredTransaction: record('sendSponsoredTransaction', () => 'cd'.repeat(32)),
    requestVerifiablePresentationV1: record('requestVerifiablePresentationV1', () => ({ toJSON: () => ({ type: ['VerifiablePresentation'], n: 1 }) })),
    ...Object.fromEntries(Object.entries(overrides).map(([k, f]) => [k, record(k, f)])),
  };
  (window as unknown as { concordium: unknown }).concordium = api;
  return calls;
}

afterEach(() => {
  (window as unknown as { concordium: unknown }).concordium = undefined;
});

describe('createBrowserWallet', () => {
  it('connects and reads the selected chain', async () => {
    install();
    const wallet = createBrowserWallet();
    await expect(wallet.connect()).resolves.toEqual([OWNER]);
    await expect(wallet.selectedChain()).resolves.toBe(TESTNET_GENESIS);
  });

  it('reports a locked wallet as a null chain', async () => {
    install({ getSelectedChain: () => undefined });
    await expect(createBrowserWallet().selectedChain()).resolves.toBeNull();
  });

  it('reports a missing extension', async () => {
    const wallet = createBrowserWallet({ detectTimeoutMs: 5 });
    await expect(wallet.connect()).rejects.toMatchObject({ code: 'not_installed' });
  });

  it('maps a declined prompt to a rejection', async () => {
    install({
      requestAccounts: () => {
        throw new Error('Connection rejected by user');
      },
    });
    await expect(createBrowserWallet().connect()).rejects.toMatchObject({ code: 'rejected' });
  });

  it('sends a raw parameter through a ByteArray schema', async () => {
    const calls = install();
    const hash = await createBrowserWallet().sendUpdate(OWNER, {
      contract: { index: 12801n, subindex: 0n },
      receiveName: 'CIS-8.registerExternalKey',
      parameter: Uint8Array.of(1, 2, 255),
      maxEnergy: 30_000n,
    });
    expect(hash).toBe('ab'.repeat(32));
    const [sender, type, payload, params, schema] = calls.find((c) => c.name === 'sendTransaction')?.args ?? [];
    expect(String(sender)).toBe(OWNER);
    expect(type).toBe(2);
    expect((payload as { receiveName: { value: string } }).receiveName.value).toBe('CIS-8.registerExternalKey');
    expect(String((payload as { amount: { microCcdAmount: bigint } }).amount.microCcdAmount)).toBe('0');
    expect(params).toBe('0102ff');
    expect(schema).toEqual({ type: 'parameter', value: btoa(String.fromCharCode(30, 3, 0, 0, 0)) });
  });

  it('turns the facilitator JSON into a signable transaction for sendSponsoredTransaction', async () => {
    const calls = install();
    const json = sponsoredJson({ sender: OWNER, contract: { index: BUREAU_INDEX.toString(), subindex: '0' }, entrypoint: 'openLine', parameter: '0102ff' }, Math.floor(NOW / 1000));
    await expect(createBrowserWallet().sendSponsored(OWNER, json)).resolves.toBe('cd'.repeat(32));
    const [sender, signable, ...rest] = calls.find((c) => c.name === 'sendSponsoredTransaction')?.args ?? [];
    // A base58 string: Browser Wallet checks it with connectedAccounts.includes(sender).
    expect(sender).toBe(OWNER);
    expect(rest).toEqual([]);
    const tx = signable as { version: number; payload: { receiveName: { value: string }; message: { buffer: Uint8Array } } };
    expect(tx.version).toBe(1);
    expect(tx.payload.receiveName.value).toBe('tab_bureau.openLine');
    expect([...tx.payload.message.buffer]).toEqual([1, 2, 255]);
  });

  it('returns the presentation as plain JSON', async () => {
    install();
    const wallet = createBrowserWallet();
    const request = {
      type: 'ConcordiumVerificationRequestV1',
      context: {
        type: 'ConcordiumUnfilledContextInformationV1',
        given: [
          { label: 'Nonce', context: 'ab'.repeat(32) },
          { label: 'ConnectionID', context: 'opentab-web-x' },
          { label: 'ResourceID', context: 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:abc' },
          { label: 'ContextString', context: 'cd'.repeat(32) },
        ],
        requested: ['BlockHash'],
      },
      subjectClaims: [
        {
          type: 'identity',
          source: ['accountCredential'],
          statements: [{ type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper: '20081120' }],
          issuers: ['did:ccd:testnet:idp:0'],
        },
      ],
      transactionRef: 'ef'.repeat(32),
    };
    await expect(wallet.requestPresentation(request)).resolves.toEqual({ type: ['VerifiablePresentation'], n: 1 });
  });
});

describe('toWalletError', () => {
  it('classifies wallet failures, keeping the wallet’s words out of the title', () => {
    expect(toWalletError(new Error('User denied')).code).toBe('rejected');
    expect(toWalletError('cancelled').code).toBe('rejected');
    expect(toWalletError(new Error('wallet is locked')).code).toBe('locked');
    const other = toWalletError(new Error('internal stack trace with secrets'));
    expect(other.code).toBe('failed');
    expect(other.message).not.toContain('secrets');
    expect(other.walletMessage).toBe('internal stack trace with secrets');
    expect(toWalletError(new Error('x'.repeat(500))).walletMessage).toHaveLength(200);
    expect(toWalletError(new Error('')).walletMessage).toBeNull();
    const same = new WalletError('not_installed', 'x');
    expect(toWalletError(same)).toBe(same);
  });
});

vi.setConfig({ testTimeout: 20_000 });
