import { encodeReceiptV1, fromHex, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  ClientError,
  encodePaymentSignature,
  errorCodeOf,
  parseCloseAck,
  parseLaneSnapshot,
  parsePaymentRequired,
  parsePaymentResponse,
  readBody,
} from '../src/index.js';
import { BUREAU, GENESIS, NETWORK } from './helpers.js';

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const malformed = (e: unknown): boolean => e instanceof ClientError && e.code === 'malformed_response';
const RECEIPT = encodeReceiptV1({
  genesis: GENESIS,
  bureau: BUREAU,
  tabId: 1n,
  lane: 2,
  seq: 3n,
  voucherHash: new Uint8Array(32).fill(1),
  responseHash: new Uint8Array(32).fill(2),
  charged: 5n,
  chargedCumulative: 15n,
  issuedAt: 1n,
});

describe('PAYMENT-SIGNATURE', () => {
  it('is base64 JSON of the spec §4 batch-settlement payload', () => {
    const voucher = new Uint8Array(40).fill(7);
    const json = JSON.parse(Buffer.from(encodePaymentSignature(NETWORK, 12n, 3, voucher, new Uint8Array(64).fill(9)), 'base64').toString('utf8'));
    expect(json).toEqual({
      x402Version: 2,
      scheme: 'batch-settlement',
      network: NETWORK,
      payload: { tabId: '12', lane: 3, voucher: toHex(voucher), sig: '09'.repeat(64) },
    });
  });
});

describe('PAYMENT-RESPONSE', () => {
  const good = { commitmentId: 'ab'.repeat(32), charged: '5', receipt: toHex(RECEIPT), sig: 'cd'.repeat(64) };

  it('parses the receipt and the signature', () => {
    const r = parsePaymentResponse(b64(good));
    expect(r.charged).toBe(5n);
    expect(r.receipt).toEqual(RECEIPT);
    expect(toHex(r.commitmentId)).toBe(good.commitmentId);
  });

  it.each([
    ['not base64', '!!!'],
    ['oversized', 'A'.repeat(9000)],
    ['not JSON', Buffer.from('nope').toString('base64')],
    ['an extra field', b64({ ...good, extra: 1 })],
    ['uppercase hex', b64({ ...good, sig: 'CD'.repeat(64) })],
    ['a short receipt', b64({ ...good, receipt: toHex(RECEIPT).slice(2) })],
    ['a non-canonical amount', b64({ ...good, charged: '05' })],
    ['an amount above u64', b64({ ...good, charged: '18446744073709551616' })],
  ])('refuses %s', (_name, value) => {
    expect(() => parsePaymentResponse(value)).toThrow(ClientError);
    try {
      parsePaymentResponse(value);
    } catch (e) {
      expect(malformed(e)).toBe(true);
    }
  });
});

describe('lane snapshots, acks and errors', () => {
  it('reads the lanes of a corrective body and ignores other fields', () => {
    const lanes = parseLaneSnapshot({ error: 'lane_out_of_sync', lanes: [{ lane: 2, seq: '3', receipt: toHex(RECEIPT), sig: 'aa'.repeat(64) }], extra: true });
    expect(lanes).toEqual([{ lane: 2, seq: 3n, receipt: RECEIPT, sig: fromHex('aa'.repeat(64)) }]);
  });

  it('refuses malformed snapshots', () => {
    expect(() => parseLaneSnapshot({ lanes: [{ lane: 16, seq: '1', receipt: toHex(RECEIPT), sig: 'aa'.repeat(64) }] })).toThrow(ClientError);
    expect(() => parseLaneSnapshot({ lanes: Array.from({ length: 17 }, () => ({ lane: 0, seq: '1', receipt: toHex(RECEIPT), sig: 'aa'.repeat(64) })) })).toThrow(ClientError);
    expect(() => parseLaneSnapshot({})).toThrow(ClientError);
  });

  it('parses a close ack strictly', () => {
    const ack = { ack: '00'.repeat(120), sig: '11'.repeat(64) };
    expect(parseCloseAck(ack).ack).toHaveLength(120);
    expect(() => parseCloseAck({ ...ack, more: 1 })).toThrow(ClientError);
    expect(() => parseCloseAck({ ack: '00', sig: ack.sig })).toThrow(ClientError);
  });

  it('extracts error codes only from error bodies', () => {
    expect(errorCodeOf({ error: 'past_due', message: 'm', cycle: '0' })).toEqual({ error: 'past_due', message: 'm' });
    expect(errorCodeOf({ nope: 1 })).toBeNull();
    expect(errorCodeOf(null)).toBeNull();
  });
});

describe('PAYMENT-REQUIRED', () => {
  const batch = {
    scheme: 'batch-settlement',
    network: NETWORK,
    asset: 'CCD',
    amount: '1000',
    payTo: '3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G',
    maxTimeoutSeconds: 60,
    extra: { binding: 'ccd-tab/v1', bureau: { index: '4242', subindex: '0' }, sellerToken: '77', termsUrl: 'https://s/terms', maxPricePerCall: '1000' },
  };
  const exact = { scheme: 'exact', network: NETWORK, asset: 'CCD', amount: '19000000', payTo: batch.payTo, maxTimeoutSeconds: 300, extra: {} };

  it('lists the schemes and reads the ccd-tab/v1 offer', () => {
    const pr = parsePaymentRequired(b64({ x402Version: 2, resource: { url: 'https://s/x' }, accepts: [exact, batch] }));
    expect(pr.schemes).toEqual(['exact', 'batch-settlement']);
    expect(pr.batch).toEqual({ network: NETWORK, payTo: batch.payTo, bureau: BUREAU, sellerToken: 77n, termsUrl: 'https://s/terms', maxPricePerCall: 1000n });
  });

  it('has no offer when the batch accept is for another binding or malformed', () => {
    expect(parsePaymentRequired(b64({ x402Version: 2, accepts: [exact] })).batch).toBeNull();
    expect(parsePaymentRequired(b64({ x402Version: 2, accepts: [{ ...batch, extra: { ...batch.extra, binding: 'evm' } }] })).batch).toBeNull();
    expect(parsePaymentRequired(b64({ x402Version: 2, accepts: [{ ...batch, extra: { ...batch.extra, sellerToken: '-1' } }] })).batch).toBeNull();
    expect(() => parsePaymentRequired(b64({ x402Version: 1, accepts: [] }))).toThrow(ClientError);
  });
});

describe('readBody', () => {
  it('reads up to the limit and gives up beyond it', async () => {
    expect(await readBody(new Response('hello'), 5)).toEqual(new TextEncoder().encode('hello'));
    expect(await readBody(new Response('hello!'), 5)).toBeNull();
    expect(await readBody(new Response(null), 5)).toEqual(new Uint8Array());
  });
});
