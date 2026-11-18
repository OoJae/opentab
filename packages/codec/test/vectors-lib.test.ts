import { describe, expect, it } from 'vitest';
import {
  accountAddressToBase58,
  bureauEvent,
  commitmentId,
  spendDecision,
  standingKey,
  tabView,
  toHex,
  VoucherV1Codec,
} from '../src/index.js';
import { BUYER_OWNER, sampleClose, sampleVoucher } from './helpers.js';
import { toFields } from './reference-vectors.js';
import { coerce, explainMismatch, kindFor, parseJsonExact, VECTOR_KINDS } from './vectors-lib.js';

const kindName = (n: string) => kindFor(n)?.name ?? null;

describe('vector file names map to codec kinds', () => {
  it.each([
    ['LineTermsV1', 'LineTermsV1'],
    ['line_terms_v1', 'LineTermsV1'],
    ['consent_attestation_v1', 'ConsentAttestationV1'],
    ['consent', 'ConsentAttestationV1'],
    ['tab_agreement_v1', 'TabAgreementV1'],
    ['voucher', 'VoucherV1'],
    ['voucher_v1', 'VoucherV1'],
    ['voucher_vectors', 'VoucherV1'],
    ['receipt_v1', 'ReceiptV1'],
    ['close_voucher_v1', 'CloseVoucherV1'],
    ['close', 'CloseVoucherV1'],
    ['close_ack_v1', 'CloseAckV1'],
    ['close-ack', 'CloseAckV1'],
    ['report_v1', 'ReportV1'],
    ['limit_v1', 'LimitV1'],
    ['set_agent_wallet', 'SetAgentWalletMessage'],
    ['cis8_canonical', 'Cis8CanonicalMessage'],
    ['register_seller_params', 'RegisterSellerParams'],
    ['open_line_params', 'OpenLineParams'],
    ['open_tab_params', 'OpenTabParams'],
    ['settle_tab_params', 'SettleTabParams'],
    ['report_default_params', 'ReportDefaultParams'],
    ['check_spend_params', 'CheckSpendParams'],
    ['config', 'Config'],
    ['events', null],
    ['vectors', null],
  ])('%s -> %s', (file, expected) => {
    expect(kindName(file)).toBe(expected);
  });
});

describe('exact JSON parsing', () => {
  it('keeps u64 integers exact', () => {
    const v = parseJsonExact('{"a": 18446744073709551615, "b": 1.5, "c": [1, 9007199254740993]}') as Record<
      string,
      unknown
    >;
    expect(v.a).toBe(18446744073709551615n);
    expect(v.b).toBe(1.5);
    expect(v.c).toEqual([1n, 9007199254740993n]);
  });
});

describe('field coercion accepts the likely Rust/serde shapes', () => {
  const voucherKind = VECTOR_KINDS.find((k) => k.name === 'VoucherV1')!;
  const v = sampleVoucher();

  it('snake_case names, numbers, decimal strings, 0x-hex and "<i,s>" contract addresses', () => {
    const fields = {
      genesis: `0x${toHex(v.genesis)}`,
      bureau: '<4242,0>',
      tab_id: '3',
      lane: 5n,
      seq: 2,
      acked_cumulative: '1250000',
      max_price: 400000n,
      request_hash: toHex(v.requestHash),
      prev_receipt_hash: Array.from(v.prevReceiptHash),
      issued_at: '1795000100000',
    };
    expect(coerce(voucherKind.codec, fields, 'VoucherV1')).toEqual(v);
  });

  it('camelCase names and [index, subindex] contract addresses', () => {
    const fields = { ...(toFields(voucherKind.codec, v) as Record<string, unknown>), bureau: [4242, 0] };
    const camel = Object.fromEntries(
      Object.entries(fields).map(([k, x]) => [k.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase()), x]),
    );
    expect(coerce(voucherKind.codec, camel, 'VoucherV1')).toEqual(v);
  });

  it('token ids as numbers, decimal strings and the schema-JSON hex form; accounts as Base58Check', () => {
    const terms = VECTOR_KINDS.find((k) => k.name === 'LineTermsV1')!;
    const base = toFields(terms.codec, {
      genesis: v.genesis,
      bureau: v.bureau,
      buyerToken: 1n,
      owner: BUYER_OWNER,
      sessionKeyHash: v.requestHash,
      lineLimit: 1n,
      perSellerMax: 1n,
      maxCycleMs: 1n,
      validUntil: 1n,
      nonce: 1n,
      expiry: 1n,
    }) as Record<string, unknown>;
    for (const token of [1, 1n, '1', '0100000000000000', '080100000000000000']) {
      const value = coerce(terms.codec, { ...base, buyer_token: token, owner: accountAddressToBase58(BUYER_OWNER) }, 'x');
      expect((value as { buyerToken: bigint }).buyerToken).toBe(1n);
      expect((value as { owner: Uint8Array }).owner).toEqual(BUYER_OWNER);
    }
    expect(
      (coerce(terms.codec, { ...base, buyer_token: '0a00000000000000' }, 'x') as { buyerToken: bigint }).buyerToken,
    ).toBe(10n);
  });

  it('ignores lane_count and reports missing fields by path', () => {
    const closeKind = VECTOR_KINDS.find((k) => k.name === 'CloseVoucherV1')!;
    const c = sampleClose(2);
    const fields: Record<string, unknown> = { ...(toFields(closeKind.codec, c) as Record<string, unknown>), lane_count: 2 };
    expect(coerce(closeKind.codec, fields, 'CloseVoucherV1')).toEqual(c);
    const { total: _total, ...missing } = fields;
    expect(() => coerce(closeKind.codec, missing, 'CloseVoucherV1')).toThrow(/CloseVoucherV1\.total: missing/);
  });
});

describe('field coercion of the Rust contract-types.json shapes', () => {
  it('StandingKey { variant, value }', () => {
    const value = toHex(BUYER_OWNER);
    expect(coerce(standingKey, { variant: 'Account', value }, 'k')).toEqual({ kind: 'account', account: BUYER_OWNER });
    expect(coerce(standingKey, { variant: 'Subject', value }, 'k')).toEqual({ kind: 'subject', subjectKey: BUYER_OWNER });
    expect(() => coerce(standingKey, { variant: 'Other', value }, 'k')).toThrow(/unrecognised StandingKey/);
  });

  it('SpendDecision { variant, reason }', () => {
    expect(coerce(spendDecision, { variant: 'Go' }, 'd')).toEqual({ go: true });
    expect(coerce(spendDecision, { variant: 'NoGo', reason: '9' }, 'd')).toEqual({ go: false, code: 9, reason: 'OverLimit' });
    expect(() => coerce(spendDecision, { variant: 'NoGo', reason: '12' }, 'd')).toThrow(/unknown NoGo reason 12/);
  });

  it('Event { variant, tag, ...fields } with strict booleans and a checked tag', () => {
    const fields = { variant: 'TabSettled', tag: '4', tab_id: '7', cycle: '2', on_time: '1', acked: '0' };
    expect(coerce(bureauEvent, fields, 'e')).toEqual({ type: 'TabSettled', tabId: 7n, cycle: 2, onTime: true, acked: false });
    expect(() => coerce(bureauEvent, { ...fields, tag: '5' }, 'e')).toThrow(/not the tag of TabSettled/);
    expect(() => coerce(bureauEvent, { ...fields, on_time: '2' }, 'e')).toThrow(/boolean \(0 or 1\)/);
    expect(() => coerce(bureauEvent, { ...fields, variant: 'Nope' }, 'e')).toThrow(/unknown Event variant/);
  });

  it('unit enums by name or tag, unknown names rejected', () => {
    const status = tabView.desc.kind === 'struct' ? tabView.desc.fields.find(([n]) => n === 'status')![1] : null;
    expect(coerce(status!, 'Defaulted', 's')).toBe('Defaulted');
    expect(coerce(status!, 2, 's')).toBe('Closed');
    expect(() => coerce(status!, 'Open', 's')).toThrow(/unknown TabStatus/);
  });
});

describe('mismatch diagnostics', () => {
  const voucherKind = VECTOR_KINDS.find((k) => k.name === 'VoucherV1')!;
  const v = sampleVoucher();
  const built = VoucherV1Codec.encode(v);

  it('names the field holding the first differing byte', () => {
    const wrong = built.slice();
    const laneOffset = 18 + 32 + 16 + 8; // first byte of `lane`
    wrong[laneOffset] = wrong[laneOffset]! ^ 1;
    expect(explainMismatch(voucherKind, v, wrong, built)).toMatch(/field "lane" \(offset 74, 2 bytes\)/);
  });

  it('spots vectors that omit the domain tag', () => {
    const body = VoucherV1Codec.encodeBody(v);
    expect(explainMismatch(voucherKind, v, body, built)).toMatch(/domain tag missing/);
    expect(toHex(commitmentId(v)).length).toBe(64);
  });
});
