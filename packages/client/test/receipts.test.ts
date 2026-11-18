import {
  closeAckFor,
  CloseAckV1Codec,
  type CloseVoucherV1,
  commitmentId,
  encodeCloseAckV1,
  encodeReceiptV1,
  type ReceiptV1,
  ReceiptV1Codec,
  responseHash,
  utf8,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { ClientError, verifyCloseAck, verifyReceipt, verifySnapshotReceipt } from '../src/index.js';
import { BUREAU, GENESIS, OTHER_SEED, SELLER_PUB, SELLER_SEED, TAB_ID } from './helpers.js';

const BODY = utf8('{"ok":true}');
const voucher: VoucherV1 = {
  genesis: GENESIS,
  bureau: BUREAU,
  tabId: TAB_ID,
  lane: 1,
  seq: 4n,
  ackedCumulative: 3_000n,
  maxPrice: 1_000n,
  requestHash: zeroHash(),
  prevReceiptHash: new Uint8Array(32).fill(5),
  issuedAt: 1n,
};
const receipt: ReceiptV1 = {
  genesis: GENESIS,
  bureau: BUREAU,
  tabId: TAB_ID,
  lane: 1,
  seq: 4n,
  voucherHash: commitmentId(voucher),
  responseHash: responseHash(BODY),
  charged: 800n,
  chargedCumulative: 3_800n,
  issuedAt: 2n,
};

function check(r: ReceiptV1, opts: { seed?: Uint8Array; body?: Uint8Array } = {}) {
  return verifyReceipt({
    voucher,
    commitmentId: commitmentId(voucher),
    receipt: encodeReceiptV1(r),
    sig: ReceiptV1Codec.sign(r, opts.seed ?? SELLER_SEED),
    sellerKeys: [SELLER_PUB],
    body: opts.body ?? BODY,
  });
}

const field = (f: string) => (e: unknown) => e instanceof ClientError && e.code === 'bad_receipt' && e.details['field'] === f;

describe('verifyReceipt', () => {
  it('accepts the seller-signed receipt of exactly this voucher and body', () => {
    expect(check(receipt)).toEqual(receipt);
  });

  it.each([
    ['domain', { genesis: new Uint8Array(32) }],
    ['position', { lane: 2 }],
    ['position', { seq: 5n }],
    ['voucher_hash', { voucherHash: new Uint8Array(32) }],
    ['charged', { charged: 1_001n, chargedCumulative: 4_001n }],
    ['charged_cumulative', { chargedCumulative: 3_801n }],
  ] as const)('refuses a wrong %s', (f, over) => {
    expect(() => check({ ...receipt, ...over })).toThrow(ClientError);
    try {
      check({ ...receipt, ...over });
    } catch (e) {
      expect(field(f)(e)).toBe(true);
    }
  });

  it('refuses a receipt for another body, a foreign signature and garbage', () => {
    expect(() => check(receipt, { body: utf8('other') })).toThrow(/response_hash/);
    expect(() => check(receipt, { seed: OTHER_SEED })).toThrow(/seller key/);
    expect(() =>
      verifyReceipt({ voucher, commitmentId: commitmentId(voucher), receipt: new Uint8Array(10), sig: new Uint8Array(64), sellerKeys: [SELLER_PUB] }),
    ).toThrow(/not a ReceiptV1/);
  });

  it('skips the body check only when no body is given (a replay without a retained response)', () => {
    expect(
      verifyReceipt({ voucher, commitmentId: commitmentId(voucher), receipt: encodeReceiptV1(receipt), sig: ReceiptV1Codec.sign(receipt, SELLER_SEED), sellerKeys: [SELLER_PUB] }),
    ).toEqual(receipt);
  });
});

describe('verifySnapshotReceipt', () => {
  const scope = { genesis: GENESIS, bureau: BUREAU, tabId: TAB_ID, maxLanes: 4, sellerKeys: [SELLER_PUB] };
  const sign = (r: ReceiptV1, seed = SELLER_SEED) => [encodeReceiptV1(r), ReceiptV1Codec.sign(r, seed)] as const;

  it('accepts a receipt of this tab and lane signed by the seller key', () => {
    expect(verifySnapshotReceipt(scope, 1, ...sign(receipt))).toEqual(receipt);
  });

  it('refuses another lane, an out-of-range lane, another tab, seq 0 and a foreign key', () => {
    expect(() => verifySnapshotReceipt(scope, 2, ...sign(receipt))).toThrow(ClientError);
    expect(() => verifySnapshotReceipt({ ...scope, maxLanes: 1 }, 1, ...sign(receipt))).toThrow(ClientError);
    expect(() => verifySnapshotReceipt(scope, 1, ...sign({ ...receipt, tabId: 1n }))).toThrow(ClientError);
    expect(() => verifySnapshotReceipt(scope, 1, ...sign({ ...receipt, seq: 0n }))).toThrow(ClientError);
    expect(() => verifySnapshotReceipt(scope, 1, ...sign(receipt, OTHER_SEED))).toThrow(ClientError);
  });
});

describe('verifyCloseAck', () => {
  const close: CloseVoucherV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: TAB_ID,
    cycle: 2,
    lanes: [{ lane: 1, seq: 4n, chargedCumulative: 3_800n, lastReceiptHash: new Uint8Array(32).fill(1) }],
    total: 3_800n,
    issuedAt: 99n,
  };
  const ack = closeAckFor(close);

  it('accepts the ack the contract rebuilds, signed by the seller key', () => {
    expect(() => verifyCloseAck(close, encodeCloseAckV1(ack), CloseAckV1Codec.sign(ack, SELLER_SEED), [SELLER_PUB])).not.toThrow();
  });

  it('refuses an ack of another close or issued_at, or signed by another key', () => {
    const other = { ...ack, issuedAt: 100n };
    expect(() => verifyCloseAck(close, encodeCloseAckV1(other), CloseAckV1Codec.sign(other, SELLER_SEED), [SELLER_PUB])).toThrow(/not the ack/);
    expect(() => verifyCloseAck(close, encodeCloseAckV1(ack), CloseAckV1Codec.sign(ack, OTHER_SEED), [SELLER_PUB])).toThrow(/seller key/);
  });
});
