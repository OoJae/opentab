/**
 * x402 `exact` payment bodies for the facilitator tests: a sponsored CCD (or PLT) transfer signed
 * by a TEST-ONLY account, with the requirements it accepts and a fresh payment id.
 */
import {
  AccountAddress,
  buildBasicAccountSigner,
  Cbor,
  CborAccountAddress,
  CcdAmount,
  Energy,
  SequenceNumber,
  TokenAmount,
  TokenId,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import { TESTNET_CAIP2 } from '@opentab/codec';
import { jsonSafe } from '../../src/tx/wire.js';
import type { TestAccount } from './accounts.js';
import { accounts, SELLER_TOKEN, type Harness } from './harness.js';

export interface PaymentOptions {
  readonly sender?: TestAccount;
  readonly payTo?: string;
  readonly to?: string;
  readonly amount?: bigint;
  readonly sponsor?: string;
  readonly paymentId?: string | null;
  readonly expirySeconds?: number;
  readonly executionEnergy?: bigint;
  readonly nonce?: bigint;
  readonly asset?: string;
  readonly network?: string;
  readonly extra?: Record<string, unknown>;
  readonly signWith?: TestAccount;
}

let counter = 0;
function freshId(): string {
  counter += 1;
  return `pay_test_${counter.toString().padStart(12, '0')}`;
}

/** The body of `POST /verify` and `POST /settle` for one exact payment. */
export async function payment(h: Harness, o: PaymentOptions = {}) {
  const sender = o.sender ?? accounts.buyer;
  const payTo = o.payTo ?? accounts.seller.address;
  const to = o.to ?? payTo;
  const amount = o.amount ?? 50_000n;
  const asset = o.asset ?? 'CCD';
  const requirements = {
    scheme: 'exact',
    network: o.network ?? TESTNET_CAIP2,
    asset,
    amount: amount.toString(),
    payTo,
    maxTimeoutSeconds: 300,
    extra: o.extra ?? { feePayer: accounts.sponsor.address, sellerToken: SELLER_TOKEN.toString() },
  };
  const metadata = {
    sender: AccountAddress.fromBase58(sender.address),
    nonce: SequenceNumber.create(o.nonce ?? h.chain.nonceOf(sender.address)),
    expiry: TransactionExpiry.fromEpochSeconds(Math.floor(Date.now() / 1000) + (o.expirySeconds ?? 250)),
  };
  const sponsor = AccountAddress.fromBase58(o.sponsor ?? accounts.sponsor.address);
  let signable: Transaction.Signable =
    asset === 'CCD'
      ? Transaction.transfer({ toAddress: AccountAddress.fromBase58(to), amount: CcdAmount.fromMicroCcd(amount) })
          .addMetadata(metadata)
          .addSponsor(sponsor)
          .build()
      : Transaction.tokenUpdate({
          tokenId: TokenId.fromString(asset),
          operations: Cbor.encode([
            {
              transfer: {
                amount: TokenAmount.create(amount, 6),
                recipient: CborAccountAddress.fromAccountAddress(AccountAddress.fromBase58(to)),
                memo: undefined,
              },
            },
          ]),
        })
          .addMetadata(metadata)
          .addSponsor(sponsor)
          .build();
  if (o.executionEnergy !== undefined) {
    signable = { ...signable, header: { ...signable.header, executionEnergyAmount: Energy.create(o.executionEnergy) } };
  }
  const signed = await Transaction.sign(signable, buildBasicAccountSigner((o.signWith ?? sender).seedHex));
  const paymentId = o.paymentId === undefined ? freshId() : o.paymentId;
  const paymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: { signedTransaction: jsonSafe(Transaction.toJSON(signed)) },
    ...(paymentId === null ? {} : { extensions: { 'payment-identifier': { info: { required: true, id: paymentId } } } }),
  };
  return { x402Version: 2, paymentPayload, paymentRequirements: requirements };
}
