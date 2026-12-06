/**
 * EVM buyer session keys (spec §1.2, §2.0): a line may pin an `eip155:<chain id>` /
 * `secp256k1-compressed` key, which signs vouchers, closes and status requests with EIP-191
 * personal_sign (64-byte r‖s, low S). The seller verifies each in the scheme of the line's pinned
 * key id, never by the signature's shape; its own signatures (receipts, CloseAckV1, ReportV1) stay
 * ed25519. The buyer key here is the TEST-ONLY EVM key of spec/vectors.
 */
import {
  closeAckFor,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  decodeCloseAckV1,
  decodeReceiptV1,
  decodeReportDefaultParams,
  encodeVoucherV1,
  evmAddress,
  fromHex,
  ReceiptV1Codec,
  reportFor,
  ReportV1Codec,
  SECP256K1_N,
  secp256k1KeyId,
  secp256k1VerifyEip191,
  toHex,
  VoucherV1Codec,
  vouchersHash,
} from '@opentab/codec';
import { encodeTabAuthHeader, encodeTabStatusRequestV1, TAB_AUTH_HEADER } from '@opentab/keyd';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { DefaultReporter, type RelayEntrypoint, type RelayPort, SellerError, type TabPaymentEnv, tabStatusHandler } from '../src/index.js';
import {
  BUREAU,
  BUYER_ED25519,
  BUYER_EVM,
  BUYER_SEED,
  CCD,
  evmSessionKey,
  type Fixture,
  GENESIS,
  HOUR,
  SELLER_PUB,
  serve,
  setup,
  T0,
  type TestSessionKey,
  testSeed,
} from './helpers.js';

const REQ = { method: 'GET', pathAndQuery: '/data', body: new Uint8Array() };

async function refusal(p: Promise<unknown>): Promise<SellerError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SellerError) return e;
    throw e;
  }
  throw new Error('expected a SellerError');
}

/** A CCD-TAB-AUTH value for `tabId` at `at`, signed by `key`. */
function statusAuth(key: TestSessionKey, at: bigint, tabId = 7n): string {
  const bytes = encodeTabStatusRequestV1({ genesis: GENESIS, bureau: BUREAU, tabId, issuedAt: at });
  return encodeTabAuthHeader(bytes, key.sign(bytes));
}

/** The same r with s replaced by n - s: valid ECDSA, but high S, which libsecp256k1 and the contract refuse. */
function highS(sig: Uint8Array): Uint8Array {
  const s = BigInt(`0x${toHex(sig.subarray(32))}`);
  return Uint8Array.from([...sig.subarray(0, 32), ...fromHex((SECP256K1_N - s).toString(16).padStart(64, '0'), 32)]);
}

describe('EVM buyer session key: the key of spec/vectors', () => {
  it('is the compressed eip155:84532 key whose address the vectors name', () => {
    expect(BUYER_EVM.keyId).toEqual(secp256k1KeyId(fromHex('02d12fa56d4216f8f58cdd296fd5115f3898eaacd96b74ce03d2afa142e22f4dde', 33), 'eip155:84532'));
    expect(evmAddress(BUYER_EVM.keyId.publicKey)).toBe('0xd672c4C476B0FA5d73611f714B4767871c95C647');
  });
});

describe('SellerEngine on a line that pins an EVM session key', () => {
  it('serves a voucher signed with EIP-191 and answers it with an ed25519 receipt', async () => {
    const f = setup({ buyerKey: BUYER_EVM });
    const { payment } = f.buyer.voucher();
    expect(payment.sig).toHaveLength(64);
    expect(secp256k1VerifyEip191(payment.sig, payment.voucherBytes, BUYER_EVM.keyId.publicKey)).toBe(true);
    const begun = await f.engine.begin(payment, REQ, CCD);
    if (begun.kind !== 'serve') throw new Error('expected a call to serve');
    const done = await f.engine.complete(begun.ticket, { charge: CCD, response: { status: 200, contentType: 'text/plain', body: new Uint8Array() }, retain: true });
    const receipt = decodeReceiptV1(done.receipt.bytes);
    expect(ReceiptV1Codec.verify(receipt, done.receipt.sig, SELLER_PUB)).toBe(true);
    expect(f.signer.calls).toEqual(['receipt']);
    // The store keeps the buyer's 64-byte signature as it came: the lane snapshot hands it back.
    const [lane] = await f.engine.laneSnapshot(f.tabId);
    expect(toHex(lane!.voucherSig!)).toBe(toHex(payment.sig));
    // The next call continues the lane, and a replay gets the stored receipt.
    f.buyer.accept(done.receipt.bytes, done.receipt.sig);
    await serve(f, { charge: CCD });
    expect(await f.engine.begin(payment, REQ, CCD)).toMatchObject({ kind: 'replay' });
  });

  it('refuses a signature of the other scheme, or by another key of the same scheme', async () => {
    // An ed25519 signature on an EVM line, and an EVM signature on an ed25519 line (spec §2.0).
    const evmLine = setup({ buyerKey: BUYER_EVM });
    const ed = await refusal(evmLine.engine.begin(evmLine.buyer.voucher({ key: BUYER_ED25519 }).payment, REQ, CCD));
    expect([ed.status, ed.code]).toEqual([402, 'bad_signature']);
    const edLine = setup();
    const evm = await refusal(edLine.engine.begin(edLine.buyer.voucher({ key: BUYER_EVM }).payment, REQ, CCD));
    expect([evm.status, evm.code]).toEqual([402, 'bad_signature']);
    // Another secp256k1 key, and the same key under another chain id is still the same scheme: only the
    // pinned key verifies.
    const other = await refusal(evmLine.engine.begin(evmLine.buyer.voucher({ key: evmSessionKey(testSeed('other evm key')) }).payment, REQ, CCD));
    expect([other.status, other.code]).toEqual([402, 'bad_signature']);
    // The same signature with a high S: valid ECDSA, refused as the contract refuses it.
    const { payment } = evmLine.buyer.voucher();
    const high = await refusal(evmLine.engine.begin({ ...payment, sig: highS(payment.sig) }, REQ, CCD));
    expect([high.status, high.code]).toEqual([402, 'bad_signature']);
    expect(await evmLine.engine.begin(payment, REQ, CCD)).toMatchObject({ kind: 'serve' });
  });

  it('refuses a line whose key is no supported session key with 403 key_not_bound', async () => {
    const forms = [
      // The uncompressed form: the live CIS-8 module stores keys compressed, so no line pins it.
      { namespace: 'eip155:84532', keyType: 'secp256k1-uncompressed', publicKey: new Uint8Array(65).fill(4) },
      // A chain id with a leading zero, and a compressed key under a namespace that is not eip155.
      { ...BUYER_EVM.keyId, namespace: 'eip155:084532' },
      { ...BUYER_EVM.keyId, namespace: 'ccdtab:session-v1' },
    ];
    for (const sessionKey of forms) {
      const f = setup({ buyerKey: BUYER_EVM, line: { sessionKey } });
      const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
      expect([err.status, err.code, err.message], sessionKey.namespace).toEqual([403, 'key_not_bound', 'the line does not pin a supported session key']);
    }
  });

  it('acks a close the EVM key signed, with the seller key, and refuses one signed in the other scheme', async () => {
    const f = setup({ buyerKey: BUYER_EVM, now: T0 + 60_000n });
    await serve(f, { lane: 0, charge: CCD });
    await serve(f, { lane: 1, charge: 2n * CCD });
    f.clock.now = T0 + HOUR + 60_000n;
    const c = f.buyer.closeFromMemory(0, T0 + HOUR + 30_000n);
    expect(CloseVoucherV1Codec.verifySession(c.close, c.sig, BUYER_EVM.keyId)).toBe(true);
    const ack = await f.engine.close(f.tabId, c.bytes, c.sig);
    if (ack.kind !== 'ack') throw new Error('expected an ack');
    expect(CloseAckV1Codec.verify(decodeCloseAckV1(ack.bytes), ack.sig, SELLER_PUB)).toBe(true);
    expect(toHex(ack.bytes)).toBe(toHex(CloseAckV1Codec.encode(closeAckFor(c.close))));
    // The same close signed by an ed25519 key: 400 bad_signature, and no ack is signed.
    const ed = f.buyer.close(c.close.cycle, [...c.close.lanes], c.close.total, c.close.issuedAt, BUYER_SEED);
    const err = await refusal(f.engine.close(f.tabId, ed.bytes, ed.sig));
    expect([err.status, err.code]).toEqual([400, 'bad_signature']);
    expect(f.signer.calls.filter((c) => c === 'closeAck')).toHaveLength(1);
  });

  it('answers GET /tab/:id to a status request the EVM key signed, and 401 to one signed in the other scheme', async () => {
    const f = setup({ buyerKey: BUYER_EVM, now: T0 + 60_000n });
    await serve(f, { charge: CCD });
    const a = new Hono<TabPaymentEnv>();
    a.get('/tab/:id', tabStatusHandler(f.engine));
    const ok = await a.request('/tab/7', { headers: { [TAB_AUTH_HEADER]: statusAuth(BUYER_EVM, f.clock.now) } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ tabId: '7', receiptedTotal: '1000000' });
    for (const key of [BUYER_ED25519, evmSessionKey(testSeed('other evm key'))]) {
      const res = await a.request('/tab/7', { headers: { [TAB_AUTH_HEADER]: statusAuth(key, f.clock.now) } });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: 'unauthorized' });
    }
    await expect(f.engine.authorizeStatus(f.tabId, statusAuth(BUYER_EVM, f.clock.now))).resolves.toBeUndefined();
  });
});

class FakeRelay implements RelayPort {
  readonly sent: { entrypoint: RelayEntrypoint; parameter: Uint8Array }[] = [];
  async relay(entrypoint: RelayEntrypoint, parameter: Uint8Array) {
    this.sent.push({ entrypoint, parameter });
    return { txHash: 'aa'.repeat(32), blockHash: 'bb'.repeat(32) };
  }
}

describe('DefaultReporter on an EVM line', () => {
  /** Three calls on lane 0 and two on lane 1 in cycle 0, signed by the EVM key; the buyer never settles. */
  async function unpaid(): Promise<{ f: Fixture; sigs: Map<string, Uint8Array> }> {
    const f = setup({ buyerKey: BUYER_EVM, now: T0 + 60_000n });
    const sigs = new Map<string, Uint8Array>();
    for (const [lane, price] of [[0, CCD], [0, CCD], [0, CCD], [1, 2n * CCD], [1, 2n * CCD]] as const) {
      const { payment } = f.buyer.voucher({ lane, maxPrice: price });
      sigs.set(toHex(payment.voucherBytes), payment.sig);
      const begun = await f.engine.begin(payment, REQ, price);
      if (begun.kind !== 'serve') throw new Error('expected a call to serve');
      const done = await f.engine.complete(begun.ticket, { charge: price, response: { status: 200, contentType: 'text/plain', body: new Uint8Array() }, retain: false });
      f.buyer.accept(done.receipt.bytes, done.receipt.sig);
    }
    return { f, sigs };
  }

  it('submits the buyer’s EVM vouchers with their 64-byte signatures unchanged, under an ed25519 ReportV1', async () => {
    const { f, sigs } = await unpaid();
    const relay = new FakeRelay();
    const reporter = new DefaultReporter({ config: f.config, bureau: f.bureau, store: f.store, signer: f.signer, relay, clock: f.clock.fn });
    f.clock.now = T0 + HOUR + 20n * 60_000n;
    expect(await reporter.reportTab(f.tabId)).toMatchObject({ kind: 'submitted', cycle: 0, proven: 4n * CCD });
    const params = decodeReportDefaultParams(relay.sent[0]!.parameter);
    expect(params.vouchers.map((v) => [v.voucher.lane, v.voucher.seq])).toEqual([
      [0, 3n],
      [1, 2n],
    ]);
    for (const v of params.vouchers) {
      // Byte for byte what the buyer signed, and what the contract verifies under the pinned key.
      expect(toHex(v.sig)).toBe(toHex(sigs.get(toHex(encodeVoucherV1(v.voucher)))!));
      expect(VoucherV1Codec.verifySession(v.voucher, v.sig, BUYER_EVM.keyId)).toBe(true);
      expect(VoucherV1Codec.verifySession(v.voucher, v.sig, BUYER_ED25519.keyId)).toBe(false);
    }
    const report = reportFor({ genesis: f.config.genesis, bureau: f.config.bureau, tabId: f.tabId, cycle: 0, vouchers: params.vouchers, openedAt: T0, cycleMs: HOUR });
    expect(toHex(report.vouchersHash)).toBe(toHex(vouchersHash(params.vouchers)));
    expect(ReportV1Codec.verify(report, params.reportSig!, SELLER_PUB)).toBe(true);
    expect(f.signer.calls.filter((c) => c === 'report')).toHaveLength(1);
  });
});

