import {
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeReceiptV1,
  encodeVoucherV1,
  receiptHash,
  requestHash,
  responseHash,
  sha256,
  testnetGenesis,
  toHex,
  utf8,
  type ReceiptV1,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import { evidenceBundleSchema, receiptLogSchema } from '@useopentab/cli/bundle';
import { verifyReceipts } from '@useopentab/cli';
import { describe, expect, it } from 'vitest';
import { BUREAU } from '../src/config.js';
import {
  ccd,
  clip,
  curlOf,
  evidenceBundle,
  explorerTx,
  MAX_LABEL,
  receiptLog,
  runIdFor,
  runLabel,
  shellQuote,
  tabIdOf,
  txLabel,
  type WireRecord,
} from '../src/evidence.js';

const BUYER_SEED = sha256(utf8('TEST ONLY buyer'));
const SELLER_SEED = sha256(utf8('TEST ONLY seller'));
const buyerKey = ed25519PublicKey(BUYER_SEED);
const sellerKey = ed25519PublicKey(SELLER_SEED);
const genesis = testnetGenesis();
const hash = (s: string): string => toHex(sha256(utf8(s)));

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64');

/** A receipted call on lane `lane` (seq 1 and 2), as the wire carries it. */
function calls(tabId: bigint, lane: number, n: number, price = 1_000n): WireRecord[] {
  const out: WireRecord[] = [];
  let prev: ReceiptV1 | null = null;
  for (let seq = 1n; seq <= BigInt(n); seq++) {
    const path = `/v1/quote?i=${lane}-${seq}`;
    const body = utf8(`{"q":${seq}}`);
    const voucher: VoucherV1 = {
      genesis,
      bureau: BUREAU,
      tabId,
      lane,
      seq,
      ackedCumulative: prev?.chargedCumulative ?? 0n,
      maxPrice: price,
      requestHash: requestHash('GET', path),
      prevReceiptHash: prev === null ? zeroHash() : receiptHash(prev),
      issuedAt: 1_795_000_000_000n + seq,
    };
    const vBytes = encodeVoucherV1(voucher);
    const receipt: ReceiptV1 = {
      genesis,
      bureau: BUREAU,
      tabId,
      lane,
      seq,
      voucherHash: sha256(vBytes),
      responseHash: responseHash(body),
      charged: price,
      chargedCumulative: voucher.ackedCumulative + price,
      issuedAt: voucher.issuedAt + 1n,
    };
    const rBytes = encodeReceiptV1(receipt);
    out.push({
      url: `http://127.0.0.1:9/v1/quote?i=${lane}-${seq}`,
      method: 'GET',
      paymentSignature: b64({ x402Version: 2, scheme: 'batch-settlement', payload: { tabId: tabId.toString(), lane, voucher: toHex(vBytes), sig: toHex(ed25519Sign(vBytes, BUYER_SEED)) } }),
      status: 200,
      paymentResponse: b64({ commitmentId: toHex(sha256(vBytes)), charged: price.toString(), receipt: toHex(rBytes), sig: toHex(ed25519Sign(rBytes, SELLER_SEED)) }),
      body,
    });
    prev = receipt;
  }
  return out;
}

describe('receipt logs from the wire', () => {
  it('keeps the receipted calls of one tab, which the verify kit accepts offline', async () => {
    const refused: WireRecord = { url: 'http://127.0.0.1:9/v1/quote?i=x', method: 'GET', paymentSignature: calls(7n, 0, 1)[0]!.paymentSignature, status: 403, paymentResponse: null, body: utf8('{"error":"past_due"}') };
    const unpaid: WireRecord = { url: 'http://127.0.0.1:9/v1/quote', method: 'GET', paymentSignature: null, status: 402, paymentResponse: null, body: new Uint8Array() };
    const wire = [...calls(7n, 0, 3), ...calls(7n, 1, 2), ...calls(8n, 0, 2), refused, unpaid];
    const log = receiptLog({ wire, genesis, bureau: BUREAU, tabId: 7n, buyerKey, sellerKey });
    expect(receiptLogSchema.parse(log)).toEqual(log);
    expect(log.calls).toHaveLength(5);
    expect(log).toMatchObject({ format: 'opentab-receipts/v1', tabId: '7', bureau: '<13064,0>', buyerKey: toHex(buyerKey), sellerKey: toHex(sellerKey) });
    expect(log.calls[0]?.request).toEqual({ method: 'GET', pathAndQuery: '/v1/quote?i=0-1', bodyHex: '' });
    const report = await verifyReceipts(log, null, genesis);
    expect(report.ok).toBe(true);
  });

  it('reads the tab id of a paid request and ignores unreadable headers', () => {
    expect(tabIdOf(calls(12n, 0, 1)[0]!)).toBe('12');
    expect(tabIdOf({ url: 'http://x/', method: 'GET', paymentSignature: '%%%', status: 200, paymentResponse: null, body: new Uint8Array() })).toBeNull();
    expect(tabIdOf({ url: 'http://x/', method: 'GET', paymentSignature: null, status: 200, paymentResponse: null, body: new Uint8Array() })).toBeNull();
  });
});

describe('labels', () => {
  it('formats CCD amounts', () => {
    expect(ccd(0n)).toBe('0.000000');
    expect(ccd(400_000n)).toBe('0.400000');
    expect(ccd(20_000_123_456n)).toBe('20000.123456');
    expect(ccd(-5n)).toBe('-0.000005');
  });

  it('puts energy, fee, payer and the explorer link in a transaction label and never cuts the link', () => {
    const h = hash('tx');
    const label = txLabel({ hash: h, what: 'settleTab 4 cycle 0', energy: 4_321n, feeMicroCcd: 12_345n, feePayer: 'SPONSOR' });
    expect(label).toBe(`settleTab 4 cycle 0 | 4321 NRG, fee 0.012345 CCD paid by SPONSOR | ${explorerTx(h)}`);
    const long = txLabel({ hash: h, what: 'x'.repeat(400), energy: 1n, feeMicroCcd: 1n, feePayer: 'CI_SELLER1_WALLET' });
    expect(long.length).toBeLessThanOrEqual(MAX_LABEL);
    expect(long.endsWith(explorerTx(h))).toBe(true);
    expect(long).toContain('…');
  });

  it('summarises the run within the label limit', () => {
    const m = { calls: 400, lanes: 16, burstMs: 21_400, walletNonceBefore: 3n, walletNonceAfter: 3n, sponsorPerPaidCallMicroCcd: 26, timeTo403Ms: 3_100, pastDueAfterGraceMs: 1_600 };
    const label = runLabel('CI golden path', m);
    expect(label).toBe(
      'CI golden path; 400 calls on 16 lanes in 21.4 s, CI_WALLET nonce unchanged; sponsor 0.000026 CCD per paid call; 403 owner_defaulted 3.1 s after DefaultReported',
    );
    expect(runLabel('p', { ...m, walletNonceAfter: 4n, timeTo403Ms: null })).toContain('CI_WALLET nonce 3->4');
    expect(runLabel('x'.repeat(300), m).length).toBe(MAX_LABEL);
    expect(clip('abc', 2)).toBe('a…');
    // A bundle refuses control and bidi characters in free text: a producer writes spaces (VER-4).
    expect(clip('settle failed:\nnonce\u202e mismatch')).toBe('settle failed: nonce  mismatch');
    expect(txLabel({ hash: 'ab'.repeat(32), what: 'open\ttab', energy: 1n, feeMicroCcd: 1n, feePayer: 'SPONSOR' })).toMatch(/^open tab \| /);
  });

  it('names a run by its UTC date and time', () => {
    expect(runIdFor(new Date('2026-11-19T21:05:09.123Z'))).toBe('2026-11-19-golden-path-210509Z');
    const ids = ['2026-11-19T09:00:00Z', '2026-11-19T21:00:00Z', '2026-11-20T01:00:00Z'].map((t) => runIdFor(new Date(t)));
    expect([...ids].sort()).toEqual(ids);
  });
});

describe('the evidence bundle', () => {
  it('is a strict opentab-evidence/v1 bundle, CI-flagged, without duplicate transactions', () => {
    const tx = (s: string) => ({ hash: hash(s), kind: 'openTab' as const, what: s, energy: 3n, feeMicroCcd: 4n, feePayer: 'SPONSOR', expect: { sender: '4jynW1xpkbChDBbbsSsJTkqzwAZtLvAQemVdLsU5wAiQaPEDF1', tabId: '1' } });
    const bundle = evidenceBundle({
      runId: 'r1',
      label: 'run',
      genesis,
      bureau: BUREAU,
      generatedAt: '2026-11-19T21:00:00.000Z',
      transactions: [tx('a'), tx('b'), tx('a')],
      lines: [{ lineId: 0n, openTx: hash('line') }],
      tabs: [{ tabId: 1n, openTx: hash('a'), settlements: [hash('s')] }],
      receipts: [receiptLog({ wire: calls(1n, 0, 1), genesis, bureau: BUREAU, tabId: 1n, buyerKey, sellerKey })],
    });
    expect(evidenceBundleSchema.parse(bundle)).toEqual(bundle);
    expect(bundle.run).toEqual({ id: 'r1', label: 'run', ci: true });
    expect(bundle.transactions.map((t) => t.hash)).toEqual([hash('a'), hash('b')]);
    expect(bundle.transactions[0]?.label).toContain(explorerTx(hash('a')));
    expect(bundle.lines).toEqual([{ lineId: '0', openTx: hash('line') }]);
    // No secret-shaped fields: only public keys, hashes and signatures.
    expect(JSON.stringify(bundle)).not.toMatch(/seed|signKey|mnemonic/i);
  });
});

describe('the curl record', () => {
  it('quotes for a POSIX shell', () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(curlOf({ method: 'POST', url: 'http://127.0.0.1:1/.well-known/ccd-tab/handshake', headers: { 'content-type': 'application/json' }, body: '{"a":"b\'c"}' })).toBe(
      `curl -sS -i -X POST -H 'content-type: application/json' --data-binary '{"a":"b'\\''c"}' 'http://127.0.0.1:1/.well-known/ccd-tab/handshake'`,
    );
    expect(curlOf({ method: 'GET', url: 'http://x/', headers: {}, body: null })).toBe(`curl -sS -i -X GET 'http://x/'`);
  });
});

it('derives key ids the same way the codec does', () => {
  expect(toHex(ed25519KeyId(buyerKey).publicKey)).toBe(toHex(buyerKey));
});
