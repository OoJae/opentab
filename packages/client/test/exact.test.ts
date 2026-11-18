/**
 * x402 `exact` one-off purchases: the buyer client against the real tab-gate (full mode, exact
 * offer) and the real facilitator over an in-memory chain port. The client builds the payment with
 * @x402/concordium's ExactConcordiumScheme (CCD only, by spend controls and policy), signs it with
 * the buyer wallet, and names a fresh payment-identifier on every payment.
 */
import { Transaction } from '@concordium/web-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { ClientError, CCD_ASSET, type OpenTabClient } from '../src/index.js';
import {
  decodeHeader,
  EXACT_PRICE,
  type ExactWorld,
  NETWORK,
  ORIGIN,
  paymentRequired,
  PRICE,
  SELLER_TOKEN,
  startWorld,
  TAB_ID,
} from './exactWorld.js';

interface PaymentPayloadJson {
  x402Version: number;
  accepted: { scheme: string; network: string; asset: string; amount: string; payTo: string; extra: Record<string, unknown> };
  payload: { signedTransaction: unknown };
  extensions?: Record<string, { info?: { id?: string; required?: boolean } }>;
}

let world: ExactWorld | undefined;

afterEach(async () => {
  await world?.close();
  world = undefined;
});

async function setup(opts: { exact?: boolean } = {}): Promise<{ w: ExactWorld; client: OpenTabClient }> {
  world = await startWorld(opts);
  return { w: world, client: world.client() };
}

function paidRequests(w: ExactWorld) {
  return w.sent.filter((s) => s.paymentSignature !== null);
}

function exactAccept(w: ExactWorld, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scheme: 'exact',
    network: NETWORK,
    asset: 'CCD',
    amount: EXACT_PRICE.toString(),
    payTo: w.seller.address,
    maxTimeoutSeconds: 300,
    extra: { feePayer: w.sponsor.address, sellerToken: SELLER_TOKEN.toString() },
    ...over,
  };
}

describe('x402 exact one-off purchases', () => {
  it('pays with exact when it holds no tab with the seller: one sponsored CCD transfer to the seller wallet', async () => {
    const { w, client } = await setup();
    const sellerBefore = w.chain.balanceOf(w.seller.address);
    const buyerBefore = w.chain.balanceOf(w.buyer.address);

    const res = await client.fetch(`${ORIGIN}/v1/quote?i=7`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ quote: '7' });
    expect(w.upstream).toEqual(['/v1/quote?i=7']);

    // Exactly one transfer of the exact price, sent by the buyer wallet and sponsored by the facilitator.
    expect(w.chain.sent).toHaveLength(1);
    const tx = w.chain.sent[0]!;
    expect(tx).toMatchObject({ sender: w.buyer.address, sponsor: w.sponsor.address, to: w.seller.address, amount: EXACT_PRICE });
    expect(w.chain.balanceOf(w.seller.address) - sellerBefore).toBe(EXACT_PRICE);
    expect(buyerBefore - w.chain.balanceOf(w.buyer.address)).toBe(EXACT_PRICE);
    // The nonce came from the client's chain port, not from a gRPC connection of its own.
    expect(w.chain.nonceReads).toBeGreaterThan(0);

    // On the wire: an unpaid probe (402), then one exact payment carrying a payment-identifier.
    const paid = paidRequests(w);
    expect(paid).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ status: 402, paymentSignature: null });
    const payment = decodeHeader<PaymentPayloadJson>(paid[0]!.paymentSignature);
    expect(payment.x402Version).toBe(2);
    expect(payment.accepted).toMatchObject({ scheme: 'exact', network: NETWORK, asset: 'CCD', amount: EXACT_PRICE.toString(), payTo: w.seller.address });
    expect(payment.extensions?.['payment-identifier']?.info?.id).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    // The transaction the buyer signed is the one the chain finalized.
    const signable = Transaction.signableFromJSON(payment.payload.signedTransaction);
    expect(signable.version).toBe(1);
    expect(signable.header.sender.address).toBe(w.buyer.address);
    // The seller's PAYMENT-RESPONSE is the facilitator's settlement of that transaction.
    const settle = decodeHeader<{ success: boolean; transaction: string; payer: string }>(paid[0]!.paymentResponse);
    expect(settle).toMatchObject({ success: true, transaction: tx.hash, payer: w.buyer.address });
  });

  it('names a fresh payment id on every purchase and reports it', async () => {
    const { w, client } = await setup();
    const first = await client.payExact(`${ORIGIN}/v1/quote?i=1`);
    const second = await client.payExact(`${ORIGIN}/v1/quote?i=2`);
    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    expect(first.payment?.paymentId).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(second.payment?.paymentId).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(first.payment?.paymentId).not.toBe(second.payment?.paymentId);
    const ids = paidRequests(w).map((s) => decodeHeader<PaymentPayloadJson>(s.paymentSignature).extensions?.['payment-identifier']?.info?.id);
    expect(ids).toEqual([first.payment?.paymentId, second.payment?.paymentId]);
    expect(first.payment?.settlement).toMatchObject({ success: true, transaction: w.chain.sent[0]!.hash });
    expect(second.payment?.settlement).toMatchObject({ success: true, transaction: w.chain.sent[1]!.hash });
    expect(w.chain.sent).toHaveLength(2);
    expect(w.upstream).toHaveLength(2);
  });

  it('pays exact when the gate offers only exact', async () => {
    const { w, client } = await setup();
    // Strip the batch-settlement accept from every 402 the gate sends.
    w.rewrite = (res) => {
      const header = res.headers.get('PAYMENT-REQUIRED');
      if (res.status !== 402 || header === null) return res;
      const pr = decodeHeader<{ accepts: { scheme: string }[] }>(header);
      const only = { ...pr, accepts: pr.accepts.filter((a) => a.scheme === 'exact') };
      const headers = new Headers(res.headers);
      headers.set('PAYMENT-REQUIRED', Buffer.from(JSON.stringify(only)).toString('base64'));
      return new Response(res.body, { status: 402, headers });
    };
    const res = await client.fetch(`${ORIGIN}/v1/quote?i=3`);
    expect(res.status).toBe(200);
    expect(w.chain.sent).toHaveLength(1);
  });

  it('refuses anything but CCD on the client side, before signing or sending a payment', async () => {
    const { w, client } = await setup();
    const offers = [
      [exactAccept(w, { asset: 'EURR' })], // a PLT nobody allowed
      [exactAccept(w, { asset: 'USDR', amount: '1000' })], // x402's default Concordium asset, under its $1 cap
      [exactAccept(w, { asset: '' })], // no asset named
    ];
    for (const accepts of offers) {
      w.rewrite = () => paymentRequired(accepts);
      const before = w.sent.length;
      await expect(client.fetch(`${ORIGIN}/v1/quote`)).rejects.toSatisfy(
        (e: unknown) => e instanceof ClientError && e.code === 'exact_not_allowed',
      );
      // Only the unpaid probe went out.
      expect(w.sent.length - before).toBe(1);
    }
    expect(paidRequests(w)).toHaveLength(0);
    expect(w.chain.sent).toHaveLength(0);
    expect(CCD_ASSET).toBe('CCD');
  });

  it('caps a single exact payment (default 25 CCD, configurable)', async () => {
    const { w } = await setup();
    w.rewrite = () => paymentRequired([exactAccept(w, { amount: '25000001' })]);
    await expect(w.client().fetch(`${ORIGIN}/v1/quote`)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'exact_not_allowed');
    w.rewrite = () => paymentRequired([exactAccept(w, { amount: EXACT_PRICE.toString() })]);
    await expect(w.client({ maxExactAmount: EXACT_PRICE - 1n }).fetch(`${ORIGIN}/v1/quote`)).rejects.toSatisfy(
      (e: unknown) => e instanceof ClientError && e.code === 'exact_not_allowed',
    );
    expect(paidRequests(w)).toHaveLength(0);
  });

  it('answers no_exact_offer when the seller offers only tabs and the client has none', async () => {
    const { w, client } = await setup({ exact: false });
    await expect(client.fetch(`${ORIGIN}/v1/quote`)).rejects.toSatisfy(
      (e: unknown) => e instanceof ClientError && e.code === 'no_exact_offer' && e.status === 402,
    );
    expect(paidRequests(w)).toHaveLength(0);
  });

  it('passes an unpriced answer through without paying', async () => {
    const { w, client } = await setup();
    w.rewrite = () => Response.json({ free: true });
    const out = await client.payExact(`${ORIGIN}/v1/quote`);
    expect(out.payment).toBeNull();
    expect(await out.response.json()).toEqual({ free: true });
    expect(w.chain.sent).toHaveLength(0);
  });

  it('uses the open tab with that seller instead of exact', async () => {
    const { w, client } = await setup();
    const tab = await client.attach(TAB_ID, { url: ORIGIN, maxPricePerCall: PRICE });
    expect(client.tabAt(`${ORIGIN}/v1/quote`)).toBe(tab);
    expect(client.tabAt('https://other.example/v1/quote')).toBeUndefined();
    const res = await client.fetch(`${ORIGIN}/v1/quote?i=9`);
    expect(res.status).toBe(200);
    // A voucher, not an exact payment: no probe, no chain transaction.
    const paid = paidRequests(w);
    expect(paid).toHaveLength(1);
    expect(decodeHeader<{ scheme: string }>(paid[0]!.paymentSignature).scheme).toBe('batch-settlement');
    expect(w.chain.sent).toHaveLength(0);
    expect(tab.status()).toMatchObject({ calls: 1, receiptedTotal: PRICE });
    // payExact still pays exact on request.
    const exact = await client.payExact(`${ORIGIN}/v1/quote?i=10`);
    expect(exact.response.status).toBe(200);
    expect(w.chain.sent).toHaveLength(1);
  });

  it('runs concurrent exact purchases one at a time per wallet, so their nonces never collide', async () => {
    const { w, client } = await setup();
    const answers = await Promise.all([1, 2, 3].map((i) => client.fetch(`${ORIGIN}/v1/quote?i=${i}`)));
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(w.chain.sent).toHaveLength(3);
    expect(w.chain.balanceOf(w.seller.address)).toBe(3n * EXACT_PRICE);
  });
});
