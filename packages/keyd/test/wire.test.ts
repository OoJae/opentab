import {
  CloseAckV1Codec,
  closeAckFor,
  CloseVoucherV1Codec,
  ConsentAttestationV1Codec,
  ReceiptV1Codec,
  ReportV1Codec,
  reportFor,
  TabAgreementV1Codec,
  U64_MAX,
  VoucherV1Codec,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  agreementWire,
  attestationWire,
  closeAckWire,
  closeWire,
  drpRequestWire,
  policyWire,
  receiptWire,
  reportWire,
  voucherWire,
  type WireCodec,
} from '../src/rpc/wire.js';
import { type DrpRequestV1, encodeDrpRequestV1 } from '../src/drpRequest.js';
import { agreement, attestation, BUREAU, closeFor, GENESIS, Lane, receiptFor, T0, testBytes32, voucher } from './helpers.js';

function roundTrip<T>(codec: WireCodec<T>, value: T): T {
  const json = JSON.parse(JSON.stringify(codec.toWire(value)));
  return (codec.schema as z.ZodType<T>).parse(json);
}

const lanes = [new Lane(7n, 0), new Lane(7n, 3)];
lanes[0]!.receive(lanes[0]!.next(100n, BigInt(T0)), 40n);
lanes[1]!.receive(lanes[1]!.next(100n, BigInt(T0)), 70n);
const close = closeFor(7n, 2, lanes, BigInt(T0));
const DRP: DrpRequestV1 = {
  genesis: GENESIS,
  bureau: BUREAU,
  sellerToken: U64_MAX,
  bodyHash: testBytes32('drp body'),
  nonce: testBytes32('drp nonce').subarray(0, 16),
  issuedAt: BigInt(T0),
};

describe('wire codecs round-trip to identical bytes', () => {
  const cases: [string, () => void][] = [
    ['VoucherV1', () => expect(VoucherV1Codec.encode(roundTrip(voucherWire, voucher({ seq: U64_MAX })))).toEqual(VoucherV1Codec.encode(voucher({ seq: U64_MAX })))],
    ['ReceiptV1', () => expect(ReceiptV1Codec.encode(roundTrip(receiptWire, receiptFor(voucher(), 5n)))).toEqual(ReceiptV1Codec.encode(receiptFor(voucher(), 5n)))],
    ['TabAgreementV1', () => expect(TabAgreementV1Codec.encode(roundTrip(agreementWire, agreement()))).toEqual(TabAgreementV1Codec.encode(agreement()))],
    ['CloseVoucherV1', () => expect(CloseVoucherV1Codec.encode(roundTrip(closeWire, close))).toEqual(CloseVoucherV1Codec.encode(close))],
    ['CloseAckV1', () => expect(CloseAckV1Codec.encode(roundTrip(closeAckWire, closeAckFor(close)))).toEqual(CloseAckV1Codec.encode(closeAckFor(close)))],
    [
      'ReportV1',
      () => {
        const r = reportFor({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, cycle: 1, vouchers: [], openedAt: 1n, cycleMs: 2n });
        expect(ReportV1Codec.encode(roundTrip(reportWire, r))).toEqual(ReportV1Codec.encode(r));
      },
    ],
    ['ConsentAttestationV1', () => expect(ConsentAttestationV1Codec.encode(roundTrip(attestationWire, attestation()))).toEqual(ConsentAttestationV1Codec.encode(attestation()))],
    ['DrpRequestV1', () => expect(encodeDrpRequestV1(roundTrip(drpRequestWire, DRP))).toEqual(encodeDrpRequestV1(DRP))],
  ];
  for (const [name, check] of cases) it(name, check);

  it('VoucherPolicy with and without a cycle budget', () => {
    expect(roundTrip(policyWire, { tabLimit: 5n })).toEqual({ tabLimit: 5n });
    expect(roundTrip(policyWire, { tabLimit: 5n, cycleBudget: 2n })).toEqual({ tabLimit: 5n, cycleBudget: 2n });
  });

  it('encodes u64 as decimal strings, bytes as lowercase hex and contracts as objects', () => {
    const w = voucherWire.toWire(voucher());
    expect(w.tabId).toBe('7');
    expect(w.lane).toBe(0);
    expect(w.genesis).toMatch(/^[0-9a-f]{64}$/);
    expect(w.bureau).toEqual({ index: '4242', subindex: '0' });
  });
});

describe('wire decoders are strict', () => {
  const good = voucherWire.toWire(voucher());
  const bad: [string, Record<string, unknown>][] = [
    ['extra field', { ...good, extra: 1 }],
    ['missing field', Object.fromEntries(Object.entries(good).filter(([k]) => k !== 'seq'))],
    ['uppercase hex', { ...good, genesis: String(good.genesis).toUpperCase() }],
    ['short hash', { ...good, requestHash: 'ab' }],
    ['0x prefix', { ...good, requestHash: `0x${String(good.requestHash)}` }],
    ['u64 as number', { ...good, seq: 1 }],
    ['negative', { ...good, seq: '-1' }],
    ['leading zero', { ...good, seq: '01' }],
    ['u64 overflow', { ...good, seq: (U64_MAX + 1n).toString() }],
    ['u16 overflow', { ...good, lane: 65_536 }],
    ['fractional lane', { ...good, lane: 1.5 }],
    ['contract extra', { ...good, bureau: { index: '1', subindex: '0', x: '1' } }],
    ['contract number', { ...good, bureau: { index: 1, subindex: 0 } }],
  ];
  for (const [name, value] of bad) {
    it(`refuses ${name}`, () => {
      expect(voucherWire.schema.safeParse(value).success).toBe(false);
    });
  }

  it('refuses more than 16 close lanes and malformed lane states', () => {
    const w = closeWire.toWire(close);
    const many = Array.from({ length: 17 }, (_, i) => ({ ...(w.lanes as Record<string, unknown>[])[0]!, lane: i }));
    expect(closeWire.schema.safeParse({ ...w, lanes: many }).success).toBe(false);
    expect(closeWire.schema.safeParse({ ...w, lanes: [{ lane: 0 }] }).success).toBe(false);
  });

  it('refuses a DRP request nonce that is not exactly 16 bytes', () => {
    const w = drpRequestWire.toWire(DRP);
    expect(drpRequestWire.schema.safeParse(w).success).toBe(true);
    expect(drpRequestWire.schema.safeParse({ ...w, nonce: 'ab'.repeat(15) }).success).toBe(false);
    expect(drpRequestWire.schema.safeParse({ ...w, nonce: 'ab'.repeat(32) }).success).toBe(false);
  });

  it('refuses a policy with extra or non-decimal fields', () => {
    expect(policyWire.schema.safeParse({ tabLimit: '1', x: 1 }).success).toBe(false);
    expect(policyWire.schema.safeParse({ tabLimit: 1 }).success).toBe(false);
    expect(policyWire.schema.safeParse({}).success).toBe(false);
  });
});
