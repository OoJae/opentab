import { AccountTransactionType, AccountTransactionV0, AccountTransactionV1, Parameter, ReceiveName } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { energyWithMargin, signSelfPaidUpdate, signSponsoredUpdate } from '../src/index.js';
import { BUREAU, SPONSOR, testWallet } from './helpers.js';

const WALLET = testWallet('buyer wallet');

describe('signSponsoredUpdate', () => {
  it('builds the API.md wire form: sponsored V1 UpdateContract, sender-signed, sponsor slot empty', async () => {
    const hex = await signSponsoredUpdate({
      sender: WALLET,
      sponsor: SPONSOR.address,
      bureau: BUREAU,
      entrypoint: 'settleTab',
      parameter: Uint8Array.of(1, 2, 3),
      amount: 4_000n,
      executionEnergy: 3_600n,
      nonce: 7n,
      expiry: 1_800_000_000n,
    });
    expect(hex).toMatch(/^[0-9a-f]+$/);
    const tx = AccountTransactionV1.deserialize(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
    expect(Buffer.from(AccountTransactionV1.serialize(tx)).toString('hex')).toBe(hex);
    expect(tx.header.sender.address).toBe(WALLET.address);
    expect(tx.header.sponsor?.address).toBe(SPONSOR.address);
    expect(tx.header.nonce.value).toBe(7n);
    expect(tx.header.expiry.expiryEpochSeconds).toBe(1_800_000_000n);
    expect(tx.signatures.sponsor === undefined || Object.keys(tx.signatures.sponsor).length === 0).toBe(true);
    expect(Object.keys(tx.signatures.sender)).toEqual(['0']);
    if (tx.payload.type !== AccountTransactionType.Update) throw new Error('not an update');
    expect(ReceiveName.toString(tx.payload.receiveName)).toBe('tab_bureau.settleTab');
    expect(tx.payload.amount.microCcdAmount).toBe(4_000n);
    expect(tx.payload.address.index).toBe(BUREAU.index);
    expect(Uint8Array.from(Parameter.toBuffer(tx.payload.message))).toEqual(Uint8Array.of(1, 2, 3));
  });

  it('refuses to sign for a sender that is not the wallet', async () => {
    const other = testWallet('someone else');
    await expect(
      signSponsoredUpdate({
        sender: { address: other.address, signAsSender: (t) => WALLET.signAsSender(t), signAsSponsor: (t) => WALLET.signAsSponsor(t) },
        sponsor: SPONSOR.address,
        bureau: BUREAU,
        entrypoint: 'openTab',
        parameter: new Uint8Array(),
        amount: 0n,
        executionEnergy: 1n,
        nonce: 1n,
        expiry: 1n,
      }),
    ).rejects.toThrow();
  });
});

describe('signSelfPaidUpdate', () => {
  it('builds a version 0 UpdateContract with no sponsor, signed by the sender alone', async () => {
    const hex = await signSelfPaidUpdate({
      sender: WALLET,
      bureau: BUREAU,
      entrypoint: 'settleTab',
      parameter: Uint8Array.of(9, 8, 7),
      amount: 5_000n,
      executionEnergy: 3_600n,
      nonce: 11n,
      expiry: 1_800_000_000n,
    });
    const tx = AccountTransactionV0.deserialize(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
    expect(Buffer.from(AccountTransactionV0.serialize(tx)).toString('hex')).toBe(hex);
    expect(tx.header.sender.address).toBe(WALLET.address);
    expect(tx.header.nonce.value).toBe(11n);
    expect(tx.header.expiry.expiryEpochSeconds).toBe(1_800_000_000n);
    expect(Object.keys(tx.signature)).toEqual(['0']);
    if (tx.payload.type !== AccountTransactionType.Update) throw new Error('not an update');
    expect(ReceiveName.toString(tx.payload.receiveName)).toBe('tab_bureau.settleTab');
    expect(tx.payload.amount.microCcdAmount).toBe(5_000n);
    expect(Uint8Array.from(Parameter.toBuffer(tx.payload.message))).toEqual(Uint8Array.of(9, 8, 7));
    // Not a sponsored (version 1) transaction.
    expect(() => AccountTransactionV1.deserialize(Uint8Array.from(Buffer.from(hex, 'hex')).buffer)).toThrow();
  });
});

describe('energyWithMargin', () => {
  it('is ceil(used × (100 + margin) / 100)', () => {
    expect(energyWithMargin(3_000n, 20)).toBe(3_600n);
    expect(energyWithMargin(2_871n, 20)).toBe(3_446n);
    expect(energyWithMargin(1n, 20)).toBe(2n);
    expect(energyWithMargin(0n, 20)).toBe(0n);
  });
});
