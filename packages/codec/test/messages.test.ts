import { describe, expect, it } from 'vitest';
import {
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  closeAckFor,
  closeHash,
  cycleEnd,
  CodecError,
  commitmentId,
  ConsentAttestationV1Codec,
  concatBytes,
  DOMAIN_TAGS,
  decodeVoucherV1,
  ed25519Sign,
  ed25519Verify,
  encodeExternalKeyId,
  encodeVoucherV1,
  LimitV1Codec,
  LineTermsV1Codec,
  lineCommitment,
  MESSAGE_CODECS,
  type MessageCodec,
  ReceiptV1Codec,
  ReportV1Codec,
  receiptHash,
  reportFor,
  requestHash,
  responseHash,
  sessionKeyHash,
  sha256,
  TabAgreementV1Codec,
  termsHash,
  toHex,
  utf8,
  VoucherV1Codec,
  vouchersHash,
  zeroHash,
} from '../src/index.js';
import {
  asciiBytes,
  BUYER_SESSION_KEY,
  BUYER_SESSION_PUB,
  BUYER_SESSION_SEED,
  contractBytes,
  layoutMismatch,
  le,
  SELLER_SESSION_PUB,
  SELLER_SESSION_SEED,
  sampleAgreement,
  sampleAttestation,
  sampleClose,
  sampleCloseAck,
  sampleLimit,
  sampleLineTerms,
  sampleReceipt,
  sampleReport,
  sampleVoucher,
  tokenBytes,
} from './helpers.js';

// Expected layouts written out field by field from spec §2, using independent byte helpers.
describe('signed message layouts (spec §2)', () => {
  it('LineTermsV1: 184 bytes', () => {
    const t = sampleLineTerms();
    const bytes = LineTermsV1Codec.encode(t);
    expect(bytes.length).toBe(184);
    expect(LineTermsV1Codec.size).toBe(184);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/line')],
        ['genesis', t.genesis],
        ['bureau', contractBytes(t.bureau)],
        ['buyer_token', tokenBytes(t.buyerToken)],
        ['owner', t.owner],
        ['session_key_hash', t.sessionKeyHash],
        ['line_limit', le(t.lineLimit, 8)],
        ['per_seller_max', le(t.perSellerMax, 8)],
        ['max_cycle_ms', le(t.maxCycleMs, 8)],
        ['valid_until', le(t.validUntil, 8)],
        ['nonce', le(t.nonce, 8)],
        ['expiry', le(t.expiry, 8)],
      ]),
    ).toBeNull();
  });

  it('ConsentAttestationV1: 267 bytes', () => {
    const a = sampleAttestation();
    const bytes = ConsentAttestationV1Codec.encode(a);
    expect(bytes.length).toBe(267);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/consent')],
        ['genesis', a.genesis],
        ['bureau', contractBytes(a.bureau)],
        ['owner', a.owner],
        ['terms_hash', a.termsHash],
        ['vra_tx', a.vraTx],
        ['vaa_tx', a.vaaTx],
        ['statements_hash', a.statementsHash],
        ['tier', le(a.tier, 1)],
        ['subject_key', a.subjectKey],
        ['valid_until', le(a.validUntil, 8)],
      ]),
    ).toBeNull();
  });

  it('TabAgreementV1: 249 bytes', () => {
    const g = sampleAgreement();
    const bytes = TabAgreementV1Codec.encode(g);
    expect(bytes.length).toBe(249);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/tab')],
        ['genesis', g.genesis],
        ['bureau', contractBytes(g.bureau)],
        ['line_id', le(g.lineId, 8)],
        ['seller_token', tokenBytes(g.sellerToken)],
        ['seller_wallet', g.sellerWallet],
        ['limit', le(g.limit, 8)],
        ['cycle_ms', le(g.cycleMs, 8)],
        ['grace_ms', le(g.graceMs, 8)],
        ['max_lanes', le(g.maxLanes, 2)],
        ['price_schedule_hash', g.priceScheduleHash],
        ['terms_hash', g.termsHash],
        ['handshake_hash', g.handshakeHash],
        ['nonce', le(g.nonce, 8)],
        ['expiry', le(g.expiry, 8)],
      ]),
    ).toBeNull();
  });

  it('VoucherV1: 172 bytes', () => {
    const v = sampleVoucher();
    const bytes = VoucherV1Codec.encode(v);
    expect(bytes.length).toBe(172);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/voucher')],
        ['genesis', v.genesis],
        ['bureau', contractBytes(v.bureau)],
        ['tab_id', le(v.tabId, 8)],
        ['lane', le(v.lane, 2)],
        ['seq', le(v.seq, 8)],
        ['acked_cumulative', le(v.ackedCumulative, 8)],
        ['max_price', le(v.maxPrice, 8)],
        ['request_hash', v.requestHash],
        ['prev_receipt_hash', v.prevReceiptHash],
        ['issued_at', le(v.issuedAt, 8)],
      ]),
    ).toBeNull();
  });

  it('ReceiptV1: 172 bytes', () => {
    const r = sampleReceipt();
    const bytes = ReceiptV1Codec.encode(r);
    expect(bytes.length).toBe(172);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/receipt')],
        ['genesis', r.genesis],
        ['bureau', contractBytes(r.bureau)],
        ['tab_id', le(r.tabId, 8)],
        ['lane', le(r.lane, 2)],
        ['seq', le(r.seq, 8)],
        ['voucher_hash', r.voucherHash],
        ['response_hash', r.responseHash],
        ['charged', le(r.charged, 8)],
        ['charged_cumulative', le(r.chargedCumulative, 8)],
        ['issued_at', le(r.issuedAt, 8)],
      ]),
    ).toBeNull();
  });

  it('CloseVoucherV1: 94 + 50 per lane', () => {
    for (const n of [0, 1, 2, 16]) {
      const c = sampleClose(n);
      const bytes = CloseVoucherV1Codec.encode(c);
      expect(bytes.length).toBe(94 + 50 * n);
      const lanes = c.lanes.flatMap((l) => [
        [`lanes[${l.lane}].lane`, le(l.lane, 2)] as const,
        [`lanes[${l.lane}].seq`, le(l.seq, 8)] as const,
        [`lanes[${l.lane}].charged_cumulative`, le(l.chargedCumulative, 8)] as const,
        [`lanes[${l.lane}].last_receipt_hash`, l.lastReceiptHash] as const,
      ]);
      expect(
        layoutMismatch(bytes, [
          ['tag', asciiBytes('CCD-TAB/v1/close')],
          ['genesis', c.genesis],
          ['bureau', contractBytes(c.bureau)],
          ['tab_id', le(c.tabId, 8)],
          ['cycle', le(c.cycle, 4)],
          ['lane_count', le(n, 2)],
          ...lanes,
          ['total', le(c.total, 8)],
          ['issued_at', le(c.issuedAt, 8)],
        ]),
      ).toBeNull();
    }
    expect(CloseVoucherV1Codec.size).toBeNull();
  });

  it('CloseAckV1: 120 bytes', () => {
    const a = sampleCloseAck();
    const bytes = CloseAckV1Codec.encode(a);
    expect(bytes.length).toBe(120);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/close-ack')],
        ['genesis', a.genesis],
        ['bureau', contractBytes(a.bureau)],
        ['tab_id', le(a.tabId, 8)],
        ['cycle', le(a.cycle, 4)],
        ['close_hash', a.closeHash],
        ['issued_at', le(a.issuedAt, 8)],
      ]),
    ).toBeNull();
  });

  it('ReportV1: 117 bytes', () => {
    const r = sampleReport();
    const bytes = ReportV1Codec.encode(r);
    expect(bytes.length).toBe(117);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/report')],
        ['genesis', r.genesis],
        ['bureau', contractBytes(r.bureau)],
        ['tab_id', le(r.tabId, 8)],
        ['cycle', le(r.cycle, 4)],
        ['vouchers_hash', r.vouchersHash],
        ['issued_at', le(r.issuedAt, 8)],
      ]),
    ).toBeNull();
  });

  it('LimitV1: 96 bytes', () => {
    const l = sampleLimit();
    const bytes = LimitV1Codec.encode(l);
    expect(bytes.length).toBe(96);
    expect(
      layoutMismatch(bytes, [
        ['tag', asciiBytes('CCD-TAB/v1/limit')],
        ['genesis', l.genesis],
        ['bureau', contractBytes(l.bureau)],
        ['tab_id', le(l.tabId, 8)],
        ['new_limit', le(l.newLimit, 8)],
        ['nonce', le(l.nonce, 8)],
        ['expiry', le(l.expiry, 8)],
      ]),
    ).toBeNull();
  });

  it('domain tags have the lengths the spec states', () => {
    expect(
      Object.fromEntries(Object.entries(DOMAIN_TAGS).map(([k, v]) => [k, asciiBytes(v).length])),
    ).toEqual({
      lineTerms: 15,
      consent: 18,
      tabAgreement: 14,
      voucher: 18,
      receipt: 18,
      close: 16,
      closeAck: 20,
      report: 17,
      limit: 16,
      hello: 16,
      accept: 17,
    });
  });
});

const SAMPLES: { [K in keyof typeof MESSAGE_CODECS]: () => unknown } = {
  LineTermsV1: sampleLineTerms,
  ConsentAttestationV1: sampleAttestation,
  TabAgreementV1: sampleAgreement,
  VoucherV1: sampleVoucher,
  ReceiptV1: sampleReceipt,
  CloseVoucherV1: () => sampleClose(3),
  CloseAckV1: sampleCloseAck,
  ReportV1: sampleReport,
  LimitV1: sampleLimit,
};

describe('every message', () => {
  for (const [name, codec] of Object.entries(MESSAGE_CODECS) as [keyof typeof MESSAGE_CODECS, MessageCodec<unknown>][]) {
    describe(name, () => {
      const value = SAMPLES[name]();

      it('round-trips through encode/decode and encodeBody/decodeBody', () => {
        const bytes = codec.encode(value);
        expect(codec.decode(bytes)).toEqual(value);
        const body = codec.encodeBody(value);
        expect(concatBytes(asciiBytes(codec.tag), body)).toEqual(bytes);
        expect(codec.decodeBody(body)).toEqual(value);
      });

      it('hash is SHA-256 of tag ‖ body', () => {
        expect(codec.hash(value)).toEqual(sha256(codec.encode(value)));
      });

      it('signs and verifies the exact message bytes with ed25519 (no prefix)', () => {
        const sig = codec.sign(value, BUYER_SESSION_SEED);
        expect(sig.length).toBe(64);
        expect(ed25519Verify(sig, codec.encode(value), BUYER_SESSION_PUB)).toBe(true);
        expect(codec.verify(value, sig, BUYER_SESSION_PUB)).toBe(true);
        expect(codec.verify(value, sig, SELLER_SESSION_PUB)).toBe(false);
        // Deterministic RFC 8032 signatures.
        expect(toHex(ed25519Sign(codec.encode(value), BUYER_SESSION_SEED))).toBe(toHex(sig));
      });

      it('rejects a wrong domain tag, truncation and trailing bytes', () => {
        const bytes = codec.encode(value);
        const tampered = bytes.slice();
        tampered[0] = 0x41;
        expect(() => codec.decode(tampered)).toThrow(/domain tag/);
        expect(() => codec.decode(bytes.subarray(0, bytes.length - 1))).toThrow(CodecError);
        expect(() => codec.decode(concatBytes(bytes, new Uint8Array(1)))).toThrow(/trailing/);
      });
    });
  }

  it('no message parses as another kind', () => {
    const encoded = Object.entries(MESSAGE_CODECS).map(([n, c]) => [n, (c as MessageCodec<unknown>).encode(SAMPLES[n as keyof typeof SAMPLES]())] as const);
    for (const [n, bytes] of encoded) {
      for (const [m, codec] of Object.entries(MESSAGE_CODECS)) {
        if (m === n) continue;
        expect(() => (codec as MessageCodec<unknown>).decode(bytes), `${n} parsed as ${m}`).toThrow(CodecError);
      }
    }
  });

  it('a signature for one message kind does not verify for another', () => {
    const v = sampleVoucher();
    const sig = VoucherV1Codec.sign(v, SELLER_SESSION_SEED);
    const asReceipt = { ...sampleReceipt() };
    expect(ReceiptV1Codec.verify(asReceipt, sig, SELLER_SESSION_PUB)).toBe(false);
  });
});

describe('field validation', () => {
  it('rejects wrong lengths and ranges with the field path', () => {
    expect(() => encodeVoucherV1({ ...sampleVoucher(), requestHash: new Uint8Array(31) })).toThrow(/requestHash/);
    expect(() => encodeVoucherV1({ ...sampleVoucher(), lane: 70_000 })).toThrow(/lane/);
    expect(() => encodeVoucherV1({ ...sampleVoucher(), seq: -1n })).toThrow(/seq/);
    expect(() => LineTermsV1Codec.encode({ ...sampleLineTerms(), owner: new Uint8Array(33) })).toThrow(/owner/);
    const missing = { ...sampleVoucher() } as Partial<ReturnType<typeof sampleVoucher>>;
    delete missing.issuedAt;
    expect(() => encodeVoucherV1(missing as ReturnType<typeof sampleVoucher>)).toThrow(/issuedAt/);
  });

  it('decodes u64 fields as bigint with full precision', () => {
    const v = { ...sampleVoucher(), ackedCumulative: 2n ** 63n + 12345n };
    expect(decodeVoucherV1(encodeVoucherV1(v)).ackedCumulative).toBe(2n ** 63n + 12345n);
  });
});

describe('hash helpers', () => {
  it('session_key_hash = H(serialize(ExternalKeyId)) over the 68-byte key id', () => {
    const preimage = encodeExternalKeyId(BUYER_SESSION_KEY);
    expect(preimage.length).toBe(68);
    expect(sessionKeyHash(BUYER_SESSION_KEY)).toEqual(sha256(preimage));
  });

  it('terms_hash, commitment_id, receipt hash and close_hash hash the full tagged message', () => {
    expect(termsHash(sampleLineTerms())).toEqual(sha256(LineTermsV1Codec.encode(sampleLineTerms())));
    expect(commitmentId(sampleVoucher())).toEqual(sha256(VoucherV1Codec.encode(sampleVoucher())));
    expect(receiptHash(sampleReceipt())).toEqual(sha256(ReceiptV1Codec.encode(sampleReceipt())));
    expect(closeHash(sampleClose())).toEqual(sha256(CloseVoucherV1Codec.encode(sampleClose())));
  });

  it('request_hash = H(method ‖ " " ‖ path-and-query ‖ "\\n" ‖ body)', () => {
    expect(requestHash('POST', '/v1/quote?x=1', '{"a":1}')).toEqual(sha256(utf8('POST /v1/quote?x=1\n{"a":1}')));
    expect(requestHash('GET', '/v1/items')).toEqual(sha256(utf8('GET /v1/items\n')));
    expect(responseHash('ok')).toEqual(sha256(utf8('ok')));
  });

  it('LineOpened.commitment = H(terms_hash ‖ attestation hash)', () => {
    const t = termsHash(sampleLineTerms());
    const a = ConsentAttestationV1Codec.hash(sampleAttestation());
    expect(lineCommitment(t, a)).toEqual(sha256(concatBytes(t, a)));
  });

  it('vouchers_hash covers the u16 count and each voucher body ‖ signature', () => {
    const v = sampleVoucher();
    const sig = VoucherV1Codec.sign(v, BUYER_SESSION_SEED);
    const expected = sha256(concatBytes(le(1, 2), VoucherV1Codec.encodeBody(v), sig));
    expect(vouchersHash([{ voucher: v, sig }])).toEqual(expected);
    expect(vouchersHash([])).toEqual(sha256(le(0, 2)));
  });

  it('prev_receipt_hash is 32 zero bytes for seq 1', () => {
    expect(zeroHash()).toEqual(new Uint8Array(32));
  });
});

describe('a voucher/receipt chain on one lane', () => {
  it('links each voucher to the previous receipt and keeps cumulative totals', () => {
    let prev = zeroHash();
    let acked = 0n;
    for (let seq = 1n; seq <= 3n; seq++) {
      const voucher = { ...sampleVoucher(), seq, ackedCumulative: acked, prevReceiptHash: prev };
      const vSig = VoucherV1Codec.sign(voucher, BUYER_SESSION_SEED);
      expect(VoucherV1Codec.verify(voucher, vSig, BUYER_SESSION_PUB)).toBe(true);
      const charged = 100n * seq;
      const receipt = {
        ...sampleReceipt(),
        seq,
        voucherHash: commitmentId(voucher),
        charged,
        chargedCumulative: acked + charged,
      };
      const rSig = ReceiptV1Codec.sign(receipt, SELLER_SESSION_SEED);
      expect(ReceiptV1Codec.verify(receipt, rSig, SELLER_SESSION_PUB)).toBe(true);
      prev = receiptHash(receipt);
      acked = receipt.chargedCumulative;
    }
    expect(acked).toBe(600n);
  });
});

describe('messages the contract rebuilds from a bare signature', () => {
  it('closeAckFor echoes the close domain, tab, cycle and issued_at and hashes the close', () => {
    const close = sampleClose(2);
    const ack = closeAckFor(close);
    expect(ack).toEqual({
      genesis: close.genesis,
      bureau: close.bureau,
      tabId: close.tabId,
      cycle: close.cycle,
      closeHash: closeHash(close),
      issuedAt: close.issuedAt,
    });
    const sig = CloseAckV1Codec.sign(ack, SELLER_SESSION_SEED);
    expect(CloseAckV1Codec.verify(closeAckFor(close), sig, SELLER_SESSION_PUB)).toBe(true);
  });

  it('reportFor uses H(serialized vouchers) and issued_at = cycle end', () => {
    const v = sampleVoucher();
    const vouchers = [{ voucher: v, sig: VoucherV1Codec.sign(v, BUYER_SESSION_SEED) }];
    const r = reportFor({
      genesis: v.genesis,
      bureau: v.bureau,
      tabId: v.tabId,
      cycle: 2,
      vouchers,
      openedAt: 1_000n,
      cycleMs: 3_600_000n,
    });
    expect(r.vouchersHash).toEqual(vouchersHash(vouchers));
    expect(r.issuedAt).toBe(1_000n + 3n * 3_600_000n);
    expect(cycleEnd(1_000n, 2, 3_600_000n)).toBe(r.issuedAt);
  });
});
