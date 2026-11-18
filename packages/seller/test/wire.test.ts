import { contractAddress, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  batchSettlementRequirement,
  decodePaymentHeader,
  encodePaymentRequired,
  encodePaymentResponse,
  parseCloseRequest,
  parseTabPayment,
  parseU64Param,
  paymentRequired,
  SellerError,
} from '../src/index.js';
import { CCD, MutableClock, T0, TestBuyer } from './helpers.js';

const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

function b64(value: unknown): string {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof SellerError) return `${e.status} ${e.code}`;
    throw e;
  }
  return 'ok';
}

const buyer = new TestBuyer(7n, new MutableClock(T0));
const { payment } = buyer.voucher();
const payload = { tabId: '7', lane: 0, voucher: toHex(payment.voucherBytes), sig: toHex(payment.sig) };

describe('PAYMENT-SIGNATURE', () => {
  it('decodes the spec form and the x402 v2 `accepted` form', () => {
    const spec = decodePaymentHeader(buyer.header(payment));
    expect(spec).toMatchObject({ scheme: 'batch-settlement', network: NETWORK });
    const parsed = parseTabPayment(spec.payload);
    expect(toHex(parsed.voucherBytes)).toBe(toHex(payment.voucherBytes));
    expect(parsed.voucher.tabId).toBe(7n);

    const v2 = decodePaymentHeader(
      b64({ x402Version: 2, accepted: { scheme: 'batch-settlement', network: NETWORK, amount: '1' }, resource: { url: 'https://s/x' }, payload }),
    );
    expect(v2).toMatchObject({ scheme: 'batch-settlement', network: NETWORK });
    expect(parseTabPayment({ ...payload, tabId: 7 }).voucher.lane).toBe(0);
  });

  it.each([
    ['not base64', '%%%'],
    ['empty', ''],
    ['base64 of non-JSON', b64('nope')],
    ['wrong version', b64({ x402Version: 1, scheme: 'batch-settlement', network: NETWORK, payload })],
    ['unknown top-level field', b64({ x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload, extra: 1 })],
    ['no scheme', b64({ x402Version: 2, network: NETWORK, payload })],
    ['scheme disagrees with accepted', b64({ x402Version: 2, scheme: 'exact', network: NETWORK, accepted: { scheme: 'batch-settlement', network: NETWORK }, payload })],
    ['too long', 'A'.repeat(5000)],
  ])('refuses a malformed header: %s', (_name, header) => {
    expect(code(() => decodePaymentHeader(header))).toBe('400 malformed_payment');
  });

  it.each([
    ['uppercase hex', { ...payload, voucher: payload.voucher.toUpperCase() }],
    ['short voucher', { ...payload, voucher: payload.voucher.slice(2) }],
    ['short signature', { ...payload, sig: payload.sig.slice(2) }],
    ['lane out of range', { ...payload, lane: 16 }],
    ['negative tab id', { ...payload, tabId: -1 }],
    ['tab id above u64', { ...payload, tabId: '18446744073709551616' }],
    ['tab id with a leading zero', { ...payload, tabId: '07' }],
    ['tab id disagrees with the voucher', { ...payload, tabId: '8' }],
    ['lane disagrees with the voucher', { ...payload, lane: 1 }],
    ['extra field', { ...payload, more: true }],
    ['not a voucher (wrong tag)', { ...payload, voucher: '00' + payload.voucher.slice(2) }],
    ['not an object', 'x'],
  ])('refuses a malformed payload: %s', (_name, p) => {
    expect(code(() => parseTabPayment(p))).toBe('400 malformed_payment');
  });
});

describe('PAYMENT-RESPONSE and PAYMENT-REQUIRED', () => {
  it('encodes the receipt as base64 JSON { commitmentId, charged, receipt, sig }', () => {
    const receipt = {
      receipt: {
        genesis: new Uint8Array(32),
        bureau: contractAddress(1n, 0n),
        tabId: 7n,
        lane: 0,
        seq: 1n,
        voucherHash: new Uint8Array(32).fill(9),
        responseHash: new Uint8Array(32),
        charged: 1234n,
        chargedCumulative: 1234n,
        issuedAt: 0n,
      },
      bytes: Uint8Array.of(1, 2),
      sig: Uint8Array.of(3),
    };
    expect(JSON.parse(Buffer.from(encodePaymentResponse(receipt), 'base64').toString())).toEqual({
      commitmentId: '09'.repeat(32),
      charged: '1234',
      receipt: '0102',
      sig: '03',
    });
  });

  it('builds the batch-settlement accept with the ccd-tab/v1 extra', () => {
    const accept = batchSettlementRequirement({
      network: NETWORK,
      bureau: contractAddress(13042n, 0n),
      sellerToken: 77n,
      payTo: '3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta',
      termsUrl: 'https://seller/.well-known/ccd-tab/terms',
      maxPricePerCall: CCD,
    });
    expect(accept).toEqual({
      scheme: 'batch-settlement',
      network: NETWORK,
      asset: 'CCD',
      amount: '1000000',
      payTo: '3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta',
      maxTimeoutSeconds: 60,
      extra: {
        binding: 'ccd-tab/v1',
        bureau: { index: '13042', subindex: '0' },
        sellerToken: '77',
        termsUrl: 'https://seller/.well-known/ccd-tab/terms',
        maxPricePerCall: '1000000',
      },
    });
    const pr = paymentRequired({ url: 'https://seller/x' }, [accept], 'payment_required');
    expect(JSON.parse(Buffer.from(encodePaymentRequired(pr), 'base64').toString())).toEqual({
      x402Version: 2,
      error: 'payment_required',
      resource: { url: 'https://seller/x' },
      accepts: [accept],
    });
  });
});

describe('close body and path parameters', () => {
  it('parses { close, sig } strictly', () => {
    const c = buyer.close(0, [], 0n, T0);
    const parsed = parseCloseRequest({ close: toHex(c.bytes), sig: toHex(c.sig) });
    expect(toHex(parsed.close)).toBe(toHex(c.bytes));
    expect(code(() => parseCloseRequest({ close: toHex(c.bytes) }))).toBe('400 malformed_close');
    expect(code(() => parseCloseRequest({ close: toHex(c.bytes), sig: toHex(c.sig), x: 1 }))).toBe('400 malformed_close');
    expect(code(() => parseCloseRequest({ close: 'ab'.repeat(2000), sig: toHex(c.sig) }))).toBe('400 malformed_close');
    expect(code(() => parseCloseRequest({ close: 'abc', sig: toHex(c.sig) }))).toBe('400 malformed_close');
  });

  it('parses u64 decimal ids', () => {
    expect(parseU64Param('0', 'id')).toBe(0n);
    expect(parseU64Param('18446744073709551615', 'id')).toBe((1n << 64n) - 1n);
    for (const bad of [undefined, '', '-1', '01', '1.0', '18446744073709551616', 'x']) {
      expect(code(() => parseU64Param(bad, 'id'))).toBe('400 malformed_request');
    }
  });
});
