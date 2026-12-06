/**
 * The binding end to end through @x402/core's own classes: buyer `x402Client` (+ `@x402/fetch`)
 * with the client scheme, seller `x402ResourceServer` (+ `@x402/hono`) with the server scheme over
 * @opentab/seller's engine, and an `x402Facilitator` with the facilitator scheme for redemption.
 */
import { ClientError } from '@opentab/client';
import { decodeReceiptV1, encodeVoucherV1, fromHex, receiptHash, requestHash, sha256, toHex, type VoucherV1, VoucherV1Codec } from '@opentab/codec';
import { batchSettlementRequirement, decodePaymentHeader, parseTabPayment } from '@opentab/seller';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONCORDIUM_MAINNET, correctiveOf, preferBatchSettlement } from '../src/index.js';
import {
  BUREAU,
  BUYER_SEED,
  BUYER_WALLET,
  type Buyer,
  CYCLE_MS,
  decodeHeader,
  EXACT_PRICE,
  GENESIS,
  makeBuyer,
  makeWorld,
  NETWORK,
  ORIGIN,
  PRICE,
  SELLER_TOKEN,
  SELLER_WALLET,
  StubExactClient,
  TAB_ID,
  TERMS_URL,
  type World,
} from './world.js';

let w: World;
let buyer: Buyer;

beforeEach(async () => {
  w = await makeWorld();
  buyer = makeBuyer(w);
});

afterEach(async () => {
  await w.close();
});

/** The seller's ReceiptV1 inside an x402 SettleResponse PAYMENT-RESPONSE. */
function receiptOf(res: Response) {
  const settle = decodeHeader(res.headers.get('PAYMENT-RESPONSE'));
  const extra = settle['extra'] as Record<string, string>;
  return { settle, extra, receipt: decodeReceiptV1(fromHex(extra['receipt'] as string)) };
}

/** The paid requests the seller saw (they carry PAYMENT-SIGNATURE). */
function paidRequests(): Request[] {
  return w.seen.filter((r) => r.headers.has('PAYMENT-SIGNATURE'));
}

async function receipted(): Promise<bigint> {
  return (await w.engine.tabStatus(TAB_ID))?.receiptedTotal ?? -1n;
}

describe('happy path', () => {
  it('pays every call with a voucher (no chain transaction), then settles the cycle once with settleTab', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await buyer.pay(`${ORIGIN}/v1/quote?i=${i}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ quote: 42, i: String(i) });
      const { settle, extra, receipt } = receiptOf(res);
      // An x402 SettleResponse: no transaction (value moves at redemption), the commitment id and the receipt.
      expect(settle).toMatchObject({ success: true, transaction: '', network: NETWORK, amount: '' });
      expect(Object.keys(extra)).toEqual(['commitmentId', 'charged', 'receipt', 'sig']);
      expect(receipt).toMatchObject({ tabId: TAB_ID, charged: PRICE });
    }
    const echo = await buyer.pay(`${ORIGIN}/v1/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });
    expect(await echo.json()).toEqual({ echo: { a: 1 } });

    // Every paid request is an x402 v2 PaymentPayload whose payload is @opentab/client's voucher payload.
    const paid = paidRequests();
    expect(paid).toHaveLength(6);
    const first = decodeHeader(paid[0]!.headers.get('PAYMENT-SIGNATURE'));
    expect(Object.keys(first).sort()).toEqual(['accepted', 'payload', 'resource', 'x402Version']);
    expect(Object.keys(first['payload'] as object)).toEqual(['tabId', 'lane', 'voucher', 'sig']);
    // @opentab/seller (and so tab-gate) parses the same header.
    const header = decodePaymentHeader(paid[0]!.headers.get('PAYMENT-SIGNATURE')!);
    expect(header).toMatchObject({ scheme: 'batch-settlement', network: NETWORK });
    const payment = parseTabPayment(header.payload);
    expect(payment.voucher).toMatchObject({ tabId: TAB_ID, seq: 1n, maxPrice: PRICE });
    // The clock stood still, yet issued_at strictly increases on the lane, as keyd requires.
    const vouchers = paid.map((r) => parseTabPayment(decodePaymentHeader(r.headers.get('PAYMENT-SIGNATURE')!).payload).voucher);
    expect(vouchers.map((v) => [v.lane, v.seq, v.issuedAt - BigInt(w.clock.now())])).toEqual(
      vouchers.map((_, i) => [0, BigInt(i + 1), BigInt(i)]),
    );

    expect(w.bureau.transactions).toHaveLength(0);
    expect(buyer.scheme.status(TAB_ID).receiptedTotal).toBe(6n * PRICE);
    expect(await receipted()).toBe(6n * PRICE);

    // Dynamic pricing: the route charges less than the authorized maximum (Settlement-Overrides).
    const dynamic = await buyer.pay(`${ORIGIN}/v1/dynamic`);
    expect(dynamic.status).toBe(200);
    expect(receiptOf(dynamic).receipt.charged).toBe(400n);

    const due = 6n * PRICE + 400n;
    const settlement = await buyer.scheme.settle(buyer.tab);
    expect(settlement).toMatchObject({ cycle: 0, total: due, amount: due, acked: true });
    // One sponsored settleTab, redeemed through the x402 facilitator scheme and /redeem, paying exactly what is due.
    expect(w.redeem.calls).toHaveLength(1);
    expect(w.bureau.transactions).toEqual([{ entrypoint: 'settleTab', amount: due, sender: BUYER_WALLET.address }]);
    expect(w.bureau.received.get(SELLER_WALLET.address)).toBe(due);
    expect(w.bureau.balance).toBe(0n);
    expect(w.bureau.tabs.get(TAB_ID)?.settledTotal).toBe(due);
    expect(await buyer.scheme.settle(buyer.tab)).toBeNull();

    // keyd signed the close of cycle 0, so it signs no more vouchers in it; calls go on in cycle 1, on the same lanes.
    await expect(buyer.pay(`${ORIGIN}/v1/quote?i=late`)).rejects.toThrow(/cycle 0 is already closed/);
    w.clock.ms += Number(CYCLE_MS);
    const after = await buyer.pay(`${ORIGIN}/v1/quote?i=after`);
    expect(after.status).toBe(200);
    expect(receiptOf(after).receipt).toMatchObject({ lane: 0, seq: 8n });
  });

  it('closes a failed call with a zero-charge receipt; the lane resyncs from the seller snapshot', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote`)).status).toBe(200);
    const failed = await buyer.pay(`${ORIGIN}/v1/fail`);
    expect(failed.status).toBe(500);
    expect(failed.headers.get('PAYMENT-RESPONSE')).toBeNull();
    // The seller booked the voucher with charged 0, so the buyer may not reuse its seq: lane 0 waits for a resync.
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 1n, blocked: true });
    expect(await receipted()).toBe(PRICE);

    // The next call first resyncs (GET /tab/:id through @opentab/client) and continues lane 0.
    const next = await buyer.pay(`${ORIGIN}/v1/quote`);
    expect(next.status).toBe(200);
    const { receipt } = receiptOf(next);
    expect(receipt).toMatchObject({ lane: 0, seq: 3n, chargedCumulative: 2n * PRICE });
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 3n, blocked: false });
  });
});

describe('wrong network', () => {
  const mainnetOffer = (): PaymentRequired => ({
    x402Version: 2,
    resource: { url: `${ORIGIN}/v1/quote` },
    accepts: [{ ...batchSettlementRequirement({ network: NETWORK, bureau: BUREAU, sellerToken: SELLER_TOKEN, payTo: SELLER_WALLET.address, termsUrl: TERMS_URL, maxPricePerCall: PRICE }), network: CONCORDIUM_MAINNET }],
  });

  it('the client pays only on the network it registered', async () => {
    await expect(buyer.client.createPaymentPayload(mainnetOffer())).rejects.toThrow(/No network\/scheme registered/);
    const req = mainnetOffer().accepts[0] as PaymentRequirements;
    await expect(buyer.scheme.createPaymentPayload(2, req)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'wrong_network');
  });

  it('the server refuses a voucher that names another network, before the engine sees it', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote`)).status).toBe(200);
    w.intercept = (req) => rewriteHeader(req, (h) => ({ ...h, accepted: { ...(h['accepted'] as object), network: CONCORDIUM_MAINNET } }));
    const res = await buyer.pay(`${ORIGIN}/v1/quote`);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'No matching payment requirements' });
    expect(await w.store.pendingCalls(TAB_ID)).toHaveLength(0);
    expect(await receipted()).toBe(PRICE);
    // A 402 is a refusal before admission: keyd's lane is rewound to its last receipt, not blocked.
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 1n, blocked: false });
    const next = await buyer.pay(`${ORIGIN}/v1/quote`);
    expect(receiptOf(next).receipt).toMatchObject({ lane: 0, seq: 2n });
  });

  it('a refused first voucher leaves its lane blocked (no receipt to rewind to); the next call takes another lane', async () => {
    w.intercept = (req) => rewriteHeader(req, (h) => ({ ...h, accepted: { ...(h['accepted'] as object), network: CONCORDIUM_MAINNET } }));
    expect((await buyer.pay(`${ORIGIN}/v1/quote`)).status).toBe(402);
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    const next = await buyer.pay(`${ORIGIN}/v1/quote`);
    expect(receiptOf(next).receipt).toMatchObject({ lane: 1, seq: 1n });
  });
});

describe('wrong scheme', () => {
  it('the client refuses requirements of another scheme', async () => {
    const upto: PaymentRequired = {
      x402Version: 2,
      resource: { url: `${ORIGIN}/v1/quote` },
      accepts: [{ scheme: 'upto', network: NETWORK, asset: 'CCD', amount: '1000', payTo: SELLER_WALLET.address, maxTimeoutSeconds: 60, extra: {} }],
    };
    await expect(buyer.client.createPaymentPayload(upto)).rejects.toThrow(/No network\/scheme registered/);
    const exact = { ...(upto.accepts[0] as PaymentRequirements), scheme: 'exact' };
    await expect(buyer.scheme.createPaymentPayload(2, exact)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'unsupported_scheme');
  });

  it('the server refuses a payment for a scheme the route does not offer', async () => {
    w.intercept = (req) => rewriteHeader(req, (h) => ({ ...h, accepted: { ...(h['accepted'] as object), scheme: 'exact' } }));
    const res = await buyer.pay(`${ORIGIN}/v1/quote`);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'No matching payment requirements' });
    expect(await receipted()).toBe(0n);
  });

  it('the server refuses a batch-settlement payment whose payload is not a voucher', async () => {
    w.intercept = (req) => rewriteHeader(req, (h) => ({ ...h, payload: { signedTransaction: {} } }));
    const res = await buyer.pay(`${ORIGIN}/v1/quote`);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'malformed_payment' });
  });
});

describe('tampered voucher', () => {
  it('a voucher changed after signing fails the pinned session key check; nothing is booked', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=1`)).status).toBe(200);
    // Raise max_price (bytes 92..99 of VoucherV1: tag 18, genesis 32, bureau 16, tab 8, lane 2, seq 8, acked 8) without re-signing.
    w.intercept = (req) =>
      rewriteHeader(req, (h) => {
        const p = h['payload'] as Record<string, string>;
        const bytes = fromHex(p['voucher'] as string);
        bytes[92] = (bytes[92] as number) ^ 0xff;
        return { ...h, payload: { ...p, voucher: toHex(bytes) } };
      });
    const res = await buyer.pay(`${ORIGIN}/v1/quote?i=2`);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'bad_signature' });
    const pr = decodeHeader(res.headers.get('PAYMENT-REQUIRED'));
    expect(pr['error']).toBe('bad_signature');
    expect(await receipted()).toBe(PRICE);
    // The refusal came before admission: keyd's lane was rewound and the next voucher continues it.
    const next = await buyer.pay(`${ORIGIN}/v1/quote?i=3`);
    expect(next.status).toBe(200);
    expect(receiptOf(next).receipt).toMatchObject({ lane: 0, seq: 2n });
  });

  it('a voucher replayed against another request fails request_hash', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=1`)).status).toBe(200);
    const header = paidRequests()[0]!.headers.get('PAYMENT-SIGNATURE')!;
    const res = await w.sellerFetch(`${ORIGIN}/v1/quote?i=999`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'request_hash_mismatch' });
  });
});

describe('receipts bind the response', () => {
  it('a body changed in transit fails the receipt check; the lane waits for the seller snapshot', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=1`)).status).toBe(200);
    w.interceptResponse = async (res) => new Response('{"quote":43,"i":"2"}', { status: res.status, headers: res.headers });
    await expect(buyer.pay(`${ORIGIN}/v1/quote?i=2`)).rejects.toSatisfy(
      (e: unknown) => e instanceof ClientError && e.code === 'bad_receipt' && (e.details as { field?: string }).field === 'response_hash',
    );
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 1n, blocked: true });
    // The seller did serve and receipt it: the next call resyncs lane 0 from GET /tab/:id and continues after it.
    const next = await buyer.pay(`${ORIGIN}/v1/quote?i=3`);
    expect(receiptOf(next).receipt).toMatchObject({ lane: 0, seq: 3n, chargedCumulative: 3n * PRICE });
  });
});

describe('corrective 402', () => {
  it('a voucher that does not continue its lane gets the seller-signed receipt of that lane in extra.corrective', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=1`)).status).toBe(200);
    const [head] = await w.engine.laneSnapshot(TAB_ID);
    // A TEST-ONLY voucher signed with the buyer seed directly (keyd would refuse to skip a seq).
    const voucher: VoucherV1 = {
      genesis: GENESIS,
      bureau: BUREAU,
      tabId: TAB_ID,
      lane: 0,
      seq: 5n,
      ackedCumulative: PRICE,
      maxPrice: PRICE,
      requestHash: requestHash('GET', '/v1/quote?i=2'),
      prevReceiptHash: receiptHash(head!.receipt),
      issuedAt: BigInt(w.clock.now()),
    };
    const offer = decodeHeader((await w.sellerFetch(`${ORIGIN}/v1/quote?i=2`)).headers.get('PAYMENT-REQUIRED')) as unknown as PaymentRequired;
    const payload = { tabId: '9', lane: 0, voucher: toHex(encodeVoucherV1(voucher)), sig: toHex(VoucherV1Codec.sign(voucher, BUYER_SEED)) };
    const header = Buffer.from(JSON.stringify({ x402Version: 2, payload, resource: offer.resource, accepted: offer.accepts[0] })).toString('base64');
    const res = await w.sellerFetch(`${ORIGIN}/v1/quote?i=2`, { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(res.status).toBe(402);
    const pr = decodeHeader(res.headers.get('PAYMENT-REQUIRED')) as unknown as PaymentRequired;
    expect(pr.error).toBe('lane_out_of_sync');
    const corrective = correctiveOf(pr, NETWORK);
    expect(corrective?.tabId).toBe(TAB_ID);
    // Each lane carries the buyer-signed voucher its receipt answers: a buyer resyncs only on both.
    const paid = decodeHeader(paidRequests()[0]!.headers.get('PAYMENT-SIGNATURE'))['payload'] as { voucher: string; sig: string };
    expect(corrective?.snapshot.lanes).toEqual([{ lane: 0, seq: '1', receipt: toHex(head!.bytes), sig: toHex(head!.sig), voucher: paid.voucher, voucherSig: paid.sig }]);
    // The same snapshot shape tab-gate puts in extensions["ccd-tab/v1"].corrective parses the same way.
    const tabGate: PaymentRequired = { ...pr, accepts: [], extensions: { 'ccd-tab/v1': { corrective: { tabId: '9', lanes: corrective?.snapshot.lanes } } } };
    expect(correctiveOf(tabGate, NETWORK)).toEqual(corrective);
  });
});

describe('corrective 402 (client)', () => {
  it('resyncs the lane from a tab-gate corrective snapshot and lets x402 retry with the next voucher', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=1`)).status).toBe(200);
    // The seller receipts voucher 2 but answers with a corrective 402 (tab-gate's shape) carrying that
    // receipt and the voucher it answers.
    w.interceptResponse = async (res) => {
      const extra = decodeHeader(res.headers.get('PAYMENT-RESPONSE'))['extra'] as Record<string, string>;
      const paid = decodeHeader(paidRequests().at(-1)!.headers.get('PAYMENT-SIGNATURE'))['payload'] as { voucher: string; sig: string };
      const lane = { lane: 0, seq: '2', receipt: extra['receipt'], sig: extra['sig'], voucher: paid.voucher, voucherSig: paid.sig };
      const pr = { x402Version: 2, error: 'lane_out_of_sync', resource: { url: `${ORIGIN}/v1/quote?i=2` }, accepts: [], extensions: { 'ccd-tab/v1': { corrective: { tabId: '9', lanes: [lane] } } } };
      return new Response(JSON.stringify({ error: 'lane_out_of_sync', lanes: [lane] }), {
        status: 402,
        headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(pr)).toString('base64') },
      });
    };
    const res = await buyer.pay(`${ORIGIN}/v1/quote?i=2`);
    expect(res.status).toBe(200);
    expect(receiptOf(res).receipt).toMatchObject({ lane: 0, seq: 3n, chargedCumulative: 3n * PRICE });
    expect(paidRequests()).toHaveLength(3);
    expect(await receipted()).toBe(3n * PRICE);
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 3n, blocked: false });
  });

  it('does not move a lane on a corrective receipt sent without the voucher it answers', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=1`)).status).toBe(200);
    w.interceptResponse = async (res) => {
      const extra = decodeHeader(res.headers.get('PAYMENT-RESPONSE'))['extra'] as Record<string, string>;
      const lane = { lane: 0, seq: '2', receipt: extra['receipt'], sig: extra['sig'] };
      const pr = { x402Version: 2, error: 'lane_out_of_sync', resource: { url: `${ORIGIN}/v1/quote?i=2` }, accepts: [], extensions: { 'ccd-tab/v1': { corrective: { tabId: '9', lanes: [lane] } } } };
      return new Response(JSON.stringify({ error: 'lane_out_of_sync', lanes: [lane] }), {
        status: 402,
        headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(pr)).toString('base64') },
      });
    };
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=2`)).status).toBe(402);
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 1n, blocked: true });
  });
});

describe('replay notice on a first send (SEC-23)', () => {
  it('refuses a receipt carried by 409 response_not_retained for a voucher sent once', async () => {
    expect((await buyer.pay(`${ORIGIN}/v1/quote?i=1`)).status).toBe(200);
    w.interceptResponse = async (res) => new Response(JSON.stringify({ error: 'response_not_retained' }), { status: 409, headers: res.headers });
    await expect(buyer.pay(`${ORIGIN}/v1/quote?i=2`)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'bad_receipt');
    expect(buyer.scheme.status(TAB_ID).lanes[0]).toMatchObject({ seq: 1n, blocked: true });
  });
});

describe('replay (idempotent)', () => {
  it('the same voucher again gets the stored receipt and body, never a second charge', async () => {
    const first = await buyer.pay(`${ORIGIN}/v1/quote?i=7`);
    const body = await first.text();
    const original = receiptOf(first).extra;
    const header = paidRequests()[0]!.headers.get('PAYMENT-SIGNATURE')!;
    for (let i = 0; i < 2; i++) {
      const again = await w.sellerFetch(`${ORIGIN}/v1/quote?i=7`, { headers: { 'PAYMENT-SIGNATURE': header } });
      expect(again.status).toBe(200);
      expect(await again.text()).toBe(body);
      const { extra, receipt } = receiptOf(again);
      expect(extra).toEqual(original);
      expect(sha256(new TextEncoder().encode(body))).toEqual(receipt.responseHash);
    }
    expect(await receipted()).toBe(PRICE);
    expect((await w.engine.laneSnapshot(TAB_ID)).map((r) => r.receipt.seq)).toEqual([1n]);
  });
});

describe('over-limit', () => {
  it('keyd will not sign beyond the on-chain limit above settled_total', async () => {
    await w.close();
    w = await makeWorld({ tab: { limit: 3n * PRICE } });
    buyer = makeBuyer(w);
    for (let i = 0; i < 3; i++) expect((await buyer.pay(`${ORIGIN}/v1/quote?i=${i}`)).status).toBe(200);
    await expect(buyer.pay(`${ORIGIN}/v1/quote?i=3`)).rejects.toThrow(/Failed to create payment payload/);
    expect(await receipted()).toBe(3n * PRICE);
  });

  it('the seller refuses a voucher past the limit (check_spend OverLimit) even when the buyer believes more', async () => {
    await w.close();
    w = await makeWorld({ tab: { limit: 3n * PRICE } });
    buyer = makeBuyer(w, { view: { limit: 10n * PRICE } });
    for (let i = 0; i < 3; i++) expect((await buyer.pay(`${ORIGIN}/v1/quote?i=${i}`)).status).toBe(200);
    const res = await buyer.pay(`${ORIGIN}/v1/quote?i=3`);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'over_limit' });
    expect(await receipted()).toBe(3n * PRICE);
    expect(await w.store.pendingCalls(TAB_ID)).toHaveLength(0);
    expect(buyer.scheme.status(TAB_ID).lanes.every((l) => !l.blocked)).toBe(true);
  });
});

describe('mixed server (exact and batch-settlement)', () => {
  it('offers exact first and the ccd-tab/v1 accept byte for byte as @opentab/seller builds it', async () => {
    const res = await w.sellerFetch(`${ORIGIN}/v1/mixed`);
    expect(res.status).toBe(402);
    const pr = decodeHeader(res.headers.get('PAYMENT-REQUIRED')) as unknown as PaymentRequired;
    expect(pr.accepts.map((a) => a.scheme)).toEqual(['exact', 'batch-settlement']);
    expect(pr.accepts[0]).toMatchObject({ asset: 'CCD', amount: EXACT_PRICE.toString(), extra: { sellerToken: '77' } });
    const expected = batchSettlementRequirement({
      network: NETWORK,
      bureau: BUREAU,
      sellerToken: SELLER_TOKEN,
      payTo: SELLER_WALLET.address,
      termsUrl: TERMS_URL,
      maxPricePerCall: PRICE,
      maxTimeoutSeconds: 60,
    });
    expect(JSON.stringify(pr.accepts[1])).toBe(JSON.stringify(expected));
  });

  it('a buyer holding a tab pays with a voucher; the exact facilitator is never called', async () => {
    const both = makeBuyer(w, { schemes: [new StubExactClient()] });
    both.client.registerPolicy(preferBatchSettlement);
    const res = await both.pay(`${ORIGIN}/v1/mixed`);
    expect(res.status).toBe(200);
    expect(receiptOf(res).receipt.charged).toBe(PRICE);
    expect(w.exact.verified).toHaveLength(0);
    expect(w.exact.settled).toHaveLength(0);
  });

  it('an exact payment is verified and settled by the exact facilitator; no voucher is booked', async () => {
    const { x402Client } = await import('@x402/core/client');
    const { wrapFetchWithPayment } = await import('@x402/fetch');
    const client = new x402Client().register(NETWORK, new StubExactClient()).setSpendControls(false);
    const res = await wrapFetchWithPayment(w.sellerFetch, client)(`${ORIGIN}/v1/mixed`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mixed: true });
    expect(decodeHeader(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: 'e'.repeat(64) });
    expect(w.exact.verified).toHaveLength(1);
    expect(w.exact.settled).toHaveLength(1);
    expect(await receipted()).toBe(0n);
  });
});

describe('interop gap (documented in README)', () => {
  it("@opentab/client's Tab.fetch cannot pay an x402 SDK seller: its compact header names no accepted requirement", async () => {
    const res = await buyer.tab.fetch(`${ORIGIN}/v1/quote`);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'No matching payment requirements' });
    expect(await receipted()).toBe(0n);
  });
});

/** Rewrites the x402 PaymentPayload in a request's PAYMENT-SIGNATURE header. */
function rewriteHeader(req: Request, f: (h: Record<string, unknown>) => Record<string, unknown>): Request {
  const headers = new Headers(req.headers);
  const h = decodeHeader(headers.get('PAYMENT-SIGNATURE'));
  headers.set('PAYMENT-SIGNATURE', Buffer.from(JSON.stringify(f(h)), 'utf8').toString('base64'));
  return new Request(req, { headers });
}
