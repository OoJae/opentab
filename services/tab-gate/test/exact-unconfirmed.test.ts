/**
 * x402 exact payments whose outcome the gate must not hide from the caller.
 *
 * - The facilitator can answer `/settle` with `success: false` and a transaction hash: the x402
 *   scheme submitted the sponsored transfer, then could not confirm it (its finalization wait timed
 *   out, or the transfer finalized but did not match). The transfer may still finalize, so the
 *   caller must learn the transaction (PAYMENT-RESPONSE), the payment stays used, and the operator
 *   sees it in the log.
 * - An upstream answer the gate did not settle must not carry a PAYMENT-RESPONSE of its own: the
 *   caller reads that header as the gate's settlement.
 */
import type { PaymentRequirements } from '@x402/core/types';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { type ExactOffer, exactPayment } from '../src/index.js';
import { decodeB64, NETWORK, PAY_TO } from './helpers.js';

const TX = 'cd'.repeat(32);
const exactHeader = Buffer.from(
  JSON.stringify({ x402Version: 2, accepted: { scheme: 'exact', network: NETWORK }, payload: { signedTransaction: { marker: 'unconfirmed-test' } } }),
).toString('base64');

const requirement: PaymentRequirements = {
  scheme: 'exact',
  network: NETWORK as PaymentRequirements['network'],
  asset: 'CCD',
  amount: '19000000',
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { feePayer: PAY_TO, sellerToken: '77' },
};

interface LogLine {
  level: string;
  msg: string;
  fields: Record<string, unknown>;
}

/** A facilitator whose `/settle` answers `settle` (every payment verifies). */
function facilitator(settle: Record<string, unknown>) {
  const posted: string[] = [];
  const logs: LogLine[] = [];
  const offer: ExactOffer = {
    priceMicroCcd: 19_000_000n,
    feePayer: PAY_TO,
    facilitatorUrl: 'https://fac.example',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(new Request(input, init).url).pathname;
      posted.push(path);
      const body = path === '/verify' ? { isValid: true, payer: PAY_TO } : settle;
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
    log: (level, msg, fields) => logs.push({ level, msg, fields }),
  };
  return { posted, logs, offer };
}

function gate(offer: ExactOffer, upstream: () => Response): Hono {
  const app = new Hono();
  app.use(exactPayment(offer, () => requirement));
  app.get('/x', upstream);
  return app;
}

describe('an exact payment the facilitator submitted but could not confirm', () => {
  const unconfirmed = (errorReason: string) => ({ success: false, errorReason, transaction: TX, network: NETWORK, payer: PAY_TO });

  it('withholds the body, names the transaction in PAYMENT-RESPONSE, logs it and keeps the payment used', async () => {
    const fac = facilitator(unconfirmed('finalization_failed: transaction not finalized within 60000 ms'));
    const app = gate(fac.offer, () => new Response('paid body'));
    const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: 'exact_payment_refused', message: 'settlement_unconfirmed', transaction: TX });
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: false, transaction: TX });
    expect(fac.logs).toEqual([
      {
        level: 'error',
        msg: 'exact payment submitted but not confirmed; the call was not delivered',
        fields: expect.objectContaining({ transaction: TX, paymentId: expect.stringMatching(/^[0-9a-f]{64}$/) }),
      },
    ]);
    // The transfer may still finalize: the same payment is not served (or settled) again.
    const again = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(again.status).toBe(402);
    expect(await again.json()).toMatchObject({ message: 'payment_already_used' });
    expect(fac.posted).toEqual(['/verify', '/settle', '/verify']);
  });

  it('still names the transaction when the facilitator reason is long', async () => {
    const fac = facilitator(unconfirmed(`finalization_failed: ${'node error detail '.repeat(30)}`));
    const res = await gate(fac.offer, () => new Response('paid body')).request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(402);
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: false, transaction: TX });
  });

  it('keeps a refusal that never reached the chain retryable, without PAYMENT-RESPONSE', async () => {
    const fac = facilitator({ success: false, errorReason: 'insufficient_funds', transaction: '', network: NETWORK, payer: PAY_TO });
    const app = gate(fac.offer, () => new Response('paid body'));
    const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: 'exact_payment_refused', message: 'insufficient_funds' });
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(fac.posted).toEqual(['/verify', '/settle', '/verify', '/settle']);
  });
});

describe('an upstream answer the gate did not settle', () => {
  it('reaches the caller without a PAYMENT-RESPONSE of the upstream', async () => {
    const forged = Buffer.from(JSON.stringify({ success: true, transaction: TX, network: NETWORK })).toString('base64');
    const fac = facilitator({ success: true, transaction: TX, network: NETWORK, payer: PAY_TO });
    const app = gate(fac.offer, () => new Response('upstream failed', { status: 500, headers: { 'PAYMENT-RESPONSE': forged, 'x-upstream': 'yes' } }));
    const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(500);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(res.headers.get('x-upstream')).toBe('yes');
    expect(await res.text()).toBe('upstream failed');
    expect(fac.posted).toEqual(['/verify']);
  });
});
