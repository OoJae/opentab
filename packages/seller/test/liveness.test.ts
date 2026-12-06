/**
 * The seller's side of lane liveness and cycle closes:
 * - a call belongs to the cycle of its voucher's issued_at (what reportDefault judges evidence by),
 *   for close acks, PastDue and lane snapshots, whatever the seller's clock says at receipt time;
 * - lane snapshots carry each receipt's voucher (signed by the buyer), so a buyer can date it;
 * - a seq-1 voucher refused before the lane's first receipt and signed again at seq 1 is charged
 *   once, and the re-signed voucher proves no debt;
 * - a stale call closed with a zero-charge receipt hands that receipt to the buyer that re-signed
 *   its position.
 */
import { decodeReceiptV1, decodeVoucherV1, ed25519Verify, receiptHash, sha256, toHex, utf8, VoucherV1Codec } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { provenTotal, SellerError } from '../src/index.js';
import { BUYER_PUB, CCD, HOUR, serve, setup, T0 } from './helpers.js';

const REQ = { method: 'GET', pathAndQuery: '/data', body: new Uint8Array() };
/** End of cycle 0 (cycle 1 h, grace 10 min, opened at T0). */
const END0 = T0 + HOUR;

async function refusal(p: Promise<unknown>): Promise<SellerError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SellerError) return e;
    throw e;
  }
  throw new Error('expected a SellerError');
}

describe('a call belongs to the cycle of its voucher', () => {
  it('acks a close of cycle 0 that states a cycle-0 call receipted after the boundary', async () => {
    const f = setup({ now: END0 - 5_000n });
    await serve(f, { charge: CCD });
    // Voucher issued 1 s before the boundary, served across it: the receipt is dated in cycle 1.
    const { payment } = f.buyer.voucher({ issuedAt: END0 - 1_000n });
    const begun = await f.engine.begin(payment, REQ, CCD);
    if (begun.kind !== 'serve') throw new Error('expected serve');
    f.clock.now = END0 + 2_000n;
    const done = await f.engine.complete(begun.ticket, { charge: CCD, response: { status: 200, contentType: null, body: utf8('x') }, retain: true });
    expect(done.receipt.receipt.issuedAt).toBe(END0 + 2_000n);
    f.buyer.accept(done.receipt.bytes, done.receipt.sig);
    const c = f.buyer.closeFromMemory(0, f.clock.now);
    expect((await f.engine.close(f.tabId, c.bytes, c.sig)).kind).toBe('ack');
  });

  it('leaves a cycle-1 call out of cycle 0 even when the seller clock dates its receipt in cycle 0', async () => {
    const f = setup({ now: END0 - 10_000n });
    await serve(f, { charge: CCD });
    const tail = f.buyer.lanes.get(0)!;
    // The buyer's clock is a little ahead (within the 15 s the seller allows): its voucher is dated
    // in cycle 1, the receipt in cycle 0.
    await serve(f, { charge: CCD, issuedAt: END0 + 500n });
    f.clock.now = END0 + 60_000n;
    const prefix = f.buyer.close(0, [{ lane: 0, seq: tail.seq, chargedCumulative: tail.cumulative, lastReceiptHash: tail.prev }], CCD, f.clock.now);
    expect((await f.engine.close(f.tabId, prefix.bytes, prefix.sig)).kind).toBe('ack');
    const everything = f.buyer.closeFromMemory(0, f.clock.now);
    expect((await f.engine.close(f.tabId, everything.bytes, everything.sig)).kind).toBe('corrective');
  });

  it('puts a cycle-0 call receipted after the boundary in cycle 0 for PastDue', async () => {
    const f = setup({ now: END0 - 5_000n });
    const { payment } = f.buyer.voucher({ issuedAt: END0 - 1_000n });
    const begun = await f.engine.begin(payment, REQ, CCD);
    if (begun.kind !== 'serve') throw new Error('expected serve');
    f.clock.now = END0 + 2_000n;
    const done = await f.engine.complete(begun.ticket, { charge: CCD, response: { status: 200, contentType: null, body: utf8('x') }, retain: true });
    f.buyer.accept(done.receipt.bytes, done.receipt.sig);
    f.clock.now = END0 + 10n * 60_000n + 1n;
    const err = await refusal(f.engine.begin(f.buyer.voucher().payment, REQ, CCD));
    expect(err.code).toBe('past_due');
    expect(err.details).toMatchObject({ cycle: '0', amountDue: CCD.toString() });
  });

  it("carries each receipt's voucher in lane snapshots, signed by the buyer", async () => {
    const f = setup();
    const r = await serve(f, { charge: CCD, lane: 2 });
    const [snap] = await f.engine.laneSnapshot(f.tabId);
    expect(snap?.voucher).toBeDefined();
    const v = decodeVoucherV1(snap!.voucher!);
    expect(toHex(sha256(snap!.voucher!))).toBe(toHex(r.voucherHash));
    expect(ed25519Verify(snap!.voucherSig!, snap!.voucher!, BUYER_PUB)).toBe(true);
    expect(v).toMatchObject({ lane: 2, seq: 1n });
  });
});

describe('a lane refused before its first receipt', () => {
  it('charges once when the refused seq-1 voucher is signed again at seq 1 (a 503 never reached the books)', async () => {
    const f = setup();
    f.bureau.failWith = new Error('node down');
    const first = f.buyer.voucher({ path: '/a' });
    expect((await refusal(f.engine.begin(first.payment, { ...REQ, pathAndQuery: '/a' }, CCD))).code).toBe('chain_unavailable');
    f.bureau.failWith = null;
    await serve(f, { path: '/b', charge: CCD });
    expect((await f.engine.laneSnapshot(f.tabId)).map((r) => r.receipt.chargedCumulative)).toEqual([CCD]);
    expect(await f.store.findCall(sha256(first.payment.voucherBytes))).toBeNull();
  });

  it('charges once when the first seq-1 voucher was served after all: the re-signed one gets its receipt', async () => {
    const f = setup();
    const first = f.buyer.voucher({ path: '/a' });
    const begun = await f.engine.begin(first.payment, { ...REQ, pathAndQuery: '/a' }, CCD);
    if (begun.kind !== 'serve') throw new Error('expected serve');
    await f.engine.complete(begun.ticket, { charge: CCD, response: { status: 200, contentType: null, body: utf8('a') }, retain: true });
    // The buyer never saw that answer and signs seq 1 again for another request.
    const again = f.buyer.voucher({ path: '/b' });
    const err = await refusal(f.engine.begin(again.payment, { ...REQ, pathAndQuery: '/b' }, CCD));
    expect(err.code).toBe('lane_out_of_sync');
    const lanes = err.details['lanes'] as { receipt: string }[];
    expect(decodeReceiptV1(Buffer.from(lanes[0]!.receipt, 'hex'))).toMatchObject({ seq: 1n, chargedCumulative: CCD });
    expect(await f.store.findCall(sha256(again.payment.voucherBytes))).toBeNull();
    // The default evidence holds the served voucher only, and a seq-1 voucher proves nothing.
    const evidence = await f.store.highestVouchers(f.tabId, T0, T0 + HOUR);
    expect(evidence).toHaveLength(1);
    const tab = (await f.bureau.tabOf(f.tabId))!;
    const signed = (v: typeof again.voucher) => ({ voucher: v, sig: f.buyer.key.sign(VoucherV1Codec.encode(v)) });
    expect(provenTotal(tab, [signed(first.voucher)])).toBe(0n);
    expect(provenTotal(tab, [signed(again.voucher)])).toBe(0n);
  });
});

describe('a stale call when the buyer re-signed its position', () => {
  it('closes it with a zero-charge receipt that continues the lane, and serves the next seq', async () => {
    const f = setup();
    await serve(f, { charge: CCD });
    const stale = f.buyer.voucher({ path: '/a' });
    expect((await f.engine.begin(stale.payment, { ...REQ, pathAndQuery: '/a' }, CCD)).kind).toBe('serve');
    f.clock.advance(120_001n);
    // The buyer rewound past it and signed the same seq for another request.
    const resigned = f.buyer.voucher({ path: '/b' });
    expect(resigned.voucher.seq).toBe(stale.voucher.seq);
    const err = await refusal(f.engine.begin(resigned.payment, { ...REQ, pathAndQuery: '/b' }, CCD));
    expect(err.code).toBe('lane_out_of_sync');
    const lanes = err.details['lanes'] as { receipt: string; sig: string; voucher?: string }[];
    const zero = decodeReceiptV1(Buffer.from(lanes[0]!.receipt, 'hex'));
    expect(zero).toMatchObject({ seq: 2n, charged: 0n, chargedCumulative: CCD });
    expect(toHex(zero.voucherHash)).toBe(toHex(sha256(stale.payment.voucherBytes)));
    expect(lanes[0]!.voucher).toBe(toHex(stale.payment.voucherBytes));
    f.buyer.accept(Buffer.from(lanes[0]!.receipt, 'hex'), Buffer.from(lanes[0]!.sig, 'hex'));
    const next = f.buyer.voucher({ path: '/b' });
    expect(next.voucher.prevReceiptHash).toEqual(receiptHash(zero));
    expect((await f.engine.begin(next.payment, { ...REQ, pathAndQuery: '/b' }, CCD)).kind).toBe('serve');
  });
});
