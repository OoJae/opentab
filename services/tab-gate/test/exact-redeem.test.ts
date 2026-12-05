/**
 * x402 exact payments that settled but whose call was not delivered, and payments that share one
 * sender nonce.
 *
 * - The facilitator records a settlement even when its `/settle` answer never reaches the gate (a
 *   cut connection; or its `recover()` after a restart). The buyer paid; the gate must serve that
 *   payment's one call when the buyer sends it again, without settling it again, and refuse every
 *   later replay with the settlement it already delivered.
 * - A buyer can sign several transfers with one nonce. Only one of them can execute, so only one may
 *   reach the upstream at a time; the others are refused before `/verify` and the upstream.
 */
import type { PaymentRequirements } from '@x402/core/types';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { exactPayment, exactPaymentId, ExactPaymentLog, NONCE_HOLD_MS } from '../src/index.js';
import { IdempotentFacilitator } from './exactFacilitator.js';
import { aliasOf, BUYER_WALLET, decodeB64, EXACT_PRICE, exactHeader, NETWORK, PAY_TO, SELLER_TOKEN } from './helpers.js';

const requirement: PaymentRequirements = {
  scheme: 'exact',
  network: NETWORK as PaymentRequirements['network'],
  asset: 'CCD',
  amount: EXACT_PRICE,
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { feePayer: PAY_TO, sellerToken: SELLER_TOKEN.toString() },
};

/** An upstream that counts its calls; `hold` keeps every answer until released. */
function upstream() {
  const u = {
    calls: 0,
    fail: false,
    held: null as Promise<void> | null,
    release: () => undefined as void,
    hold(): void {
      u.held = new Promise<void>((resolve) => {
        u.release = resolve;
      });
    },
  };
  return u;
}

function gate(fac: IdempotentFacilitator, u: ReturnType<typeof upstream>, log = new ExactPaymentLog()): Hono {
  const app = new Hono();
  app.use(exactPayment(fac.offer, () => requirement, log));
  app.get('/x', async () => {
    u.calls++;
    if (u.held !== null) await u.held;
    return u.fail ? new Response('upstream down', { status: 503 }) : new Response(`paid body ${u.calls}`);
  });
  return app;
}

/**
 * One paid request, its answer read in full as a client reads it: an exact call is recorded
 * delivered only once its body has been written.
 */
const pay = async (app: Hono, header: string): Promise<Response> => {
  const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': header } });
  const body = await res.arrayBuffer();
  return new Response(res.status === 204 || res.status === 304 ? null : body, { status: res.status, headers: res.headers });
};

async function settlement(res: Response): Promise<Record<string, unknown>> {
  return decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'));
}

/** Lets pending requests run until `done()` holds (at most 1 s). */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

describe('an exact payment that settled but whose call was not delivered', () => {
  it('is served once when the /settle answer was lost, without a second transfer', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    const header = exactHeader({ marker: 'lost-answer' });
    fac.settleFault = 'lose';
    const lost = await pay(app, header);
    expect(lost.status).toBe(402);
    expect(await lost.json()).toMatchObject({ error: 'exact_payment_refused', message: 'settlement_unavailable' });
    expect(fac.transfers).toBe(1);

    // The buyer sends the same signed payment again: its one call is served, nothing is transferred again.
    const retry = await pay(app, header);
    expect(retry.status).toBe(200);
    expect(await retry.text()).toBe('paid body 2');
    const settled = await settlement(retry);
    expect(settled).toMatchObject({ success: true, transaction: '01'.repeat(32) });
    expect(fac.transfers).toBe(1);

    // Delivered: a replay gets the settlement it paid, and no new upstream call.
    const replay = await pay(app, header);
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_already_used', transaction: '01'.repeat(32) });
    expect(await settlement(replay)).toMatchObject({ success: true, transaction: '01'.repeat(32) });
    expect(u.calls).toBe(2);
    expect(fac.transfers).toBe(1);
  });

  it('is served once when the facilitator reports it settled and this gate never delivered it', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    const header = exactHeader({ marker: 'recovered' });
    // The facilitator settled it (its recover() recorded the transfer), and the gate holds no record.
    const tx = fac.settleDirectly(header);
    const res = await pay(app, header);
    expect(res.status).toBe(200);
    expect(await settlement(res)).toMatchObject({ success: true, transaction: tx, network: NETWORK, payer: BUYER_WALLET });
    expect(fac.posted).toEqual(['/verify']);
    const replay = await pay(app, header);
    expect(replay.status).toBe(402);
    expect(await settlement(replay)).toMatchObject({ success: true, transaction: tx });
    expect(u.calls).toBe(1);
    expect(fac.posted).toEqual(['/verify']);
    expect(fac.transfers).toBe(1);
  });

  it('refuses another payment the facilitator reports settled by a transaction that already paid for a delivered call', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    const first = exactHeader({ marker: 'one-transfer' });
    const served = await pay(app, first);
    expect(served.status).toBe(200);
    const tx = String((await settlement(served))['transaction']);
    // Another payment (another payload and nonce) that /verify reports settled by the same
    // transaction: one transfer must not pay for two delivered calls.
    const second = exactHeader({ marker: 'same-transfer', nonce: 8 });
    const payloadOf = (h: string): string => JSON.stringify(decodeB64<{ payload: unknown }>(h).payload);
    fac.settled.set(payloadOf(second), fac.settled.get(payloadOf(first)) as Record<string, unknown>);
    const res = await pay(app, second);
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_already_used', transaction: tx });
    expect(await settlement(res)).toMatchObject({ success: true, transaction: tx });
    expect(fac.transfers).toBe(1);
  });

  it('stays redeemable while the upstream fails, and every answer names the settlement', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    const header = exactHeader({ marker: 'upstream-fails' });
    fac.settleFault = 'lose';
    expect((await pay(app, header)).status).toBe(402);
    u.fail = true;
    const failed = await pay(app, header);
    expect(failed.status).toBe(503);
    expect(await settlement(failed)).toMatchObject({ success: true, transaction: '01'.repeat(32) });
    u.fail = false;
    const served = await pay(app, header);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('paid body 3');
    expect((await pay(app, header)).status).toBe(402);
    expect(u.calls).toBe(3);
    expect(fac.transfers).toBe(1);
  });

  it('refuses a payment accepted for another payee or price before asking the facilitator, settled or not', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    /** A header whose accepted offer differs from this gate's in `field` only. */
    const acceptedWith = (marker: string, field: 'network' | 'asset', value: string): string => {
      const json = decodeB64<{ accepted: Record<string, unknown> }>(exactHeader({ marker }));
      json.accepted[field] = value;
      return Buffer.from(JSON.stringify(json)).toString('base64');
    };
    for (const header of [
      exactHeader({ marker: 'cheap', amount: '50000' }),
      exactHeader({ marker: 'elsewhere', payTo: BUYER_WALLET }),
      acceptedWith('other-network', 'network', 'ccd:00000000000000000000000000000000'),
      acceptedWith('other-asset', 'asset', 'PLT:EURR'),
    ]) {
      // Settled for the seller and price it accepted, which are not this gate's.
      fac.settleDirectly(header);
      const res = await pay(app, header);
      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({ error: 'exact_payment_refused', message: 'accepted_mismatch' });
      expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    }
    expect(fac.posted).toEqual([]);
    expect(u.calls).toBe(0);
  });

  it('serves its call to the payment as its buyer sent it, not to one rebuilt from the public transaction', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    const header = exactHeader({ marker: 'rebuilt', paymentId: 'pay_test_buyer_own_id_0001' });
    fac.settleFault = 'lose';
    expect((await pay(app, header)).status).toBe(402);
    // Settled by the resend, not delivered: the upstream failed.
    u.fail = true;
    expect((await pay(app, header)).status).toBe(503);
    u.fail = false;
    // Once on chain the signed transfer is public, so anyone can rebuild the signed payload; the
    // buyer's payment identifier (and the rest of the header it sent) is not on chain.
    const rebuilt = exactHeader({ marker: 'rebuilt', paymentId: 'pay_test_someone_else_0001' });
    expect(exactPaymentId(decodeB64(rebuilt))).toBe(exactPaymentId(decodeB64(header)));
    const taken = await pay(app, rebuilt);
    expect(taken.status).toBe(402);
    expect(await taken.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_mismatch' });
    expect(u.calls).toBe(2);
    // The buyer's own payment is still served, once.
    const served = await pay(app, header);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('paid body 3');
    expect((await pay(app, rebuilt)).status).toBe(402);
    expect(u.calls).toBe(3);
    expect(fac.transfers).toBe(1);
  });

  it('does not resume a pending payment for a header its buyer did not send', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    const header = exactHeader({ marker: 'pending-rebuilt', paymentId: 'pay_test_buyer_own_id_0002' });
    fac.settleFault = 'lose';
    expect((await pay(app, header)).status).toBe(402);
    const rebuilt = exactHeader({ marker: 'pending-rebuilt', paymentId: 'pay_test_someone_else_0002' });
    const taken = await pay(app, rebuilt);
    expect(taken.status).toBe(402);
    expect(await taken.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_mismatch' });
    expect(u.calls).toBe(1);
    expect(fac.posted).toEqual(['/verify', '/settle']);
    const served = await pay(app, header);
    expect(served.status).toBe(200);
    expect(u.calls).toBe(2);
  });

  it('answers the same payment sent again while it is served 409 payment_in_flight', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    u.hold();
    const app = gate(fac, u);
    const header = exactHeader({ marker: 'twice' });
    const first = pay(app, header);
    await until(() => u.calls === 1);
    const second = await pay(app, header);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_in_flight' });
    u.release();
    expect((await first).status).toBe(200);
    expect(u.calls).toBe(1);
  });
});

describe('exact payments that share one sender nonce', () => {
  it('lets one of several concurrent payments with one nonce reach the upstream; the others get 409 nonce_in_use', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    u.hold();
    const app = gate(fac, u);
    const first = pay(app, exactHeader({ marker: 'n-0', nonce: 7 }));
    await until(() => u.calls === 1);
    // Distinct payments (distinct ids), one nonce: the same number, its decimal string, another alias of the sender.
    const others = await Promise.all([
      pay(app, exactHeader({ marker: 'n-1', nonce: 7 })),
      pay(app, exactHeader({ marker: 'n-2', nonce: '7' })),
      pay(app, exactHeader({ marker: 'n-3', nonce: 7, sender: aliasOf(BUYER_WALLET, 0x0a0b0c) })),
    ]);
    for (const res of others) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: 'exact_payment_refused', message: 'nonce_in_use' });
    }
    u.release();
    expect((await first).status).toBe(200);
    expect(u.calls).toBe(1);
    // Each was verified (its signature) before it asked for the nonce; only the first settled.
    expect(fac.posted.filter((p) => p === '/settle')).toEqual(['/settle']);
    expect(fac.posted.filter((p) => p === '/verify')).toHaveLength(4);
    // Another nonce of the same sender is a payment of its own.
    expect((await pay(app, exactHeader({ marker: 'n-4', nonce: 8 }))).status).toBe(200);
  });

  it('frees the nonce when the payment holding it settled nothing', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    u.fail = true;
    expect((await pay(app, exactHeader({ marker: 'free-0', nonce: 9 }))).status).toBe(503);
    u.fail = false;
    const rebuilt = await pay(app, exactHeader({ marker: 'free-1', nonce: 9 }));
    expect(rebuilt.status).toBe(200);
    expect(fac.transfers).toBe(1);
  });

  it('keeps the nonce of a payment whose settlement is unknown; that payment itself is resumed', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    const header = exactHeader({ marker: 'unknown-0', nonce: 11 });
    fac.settleFault = 'lose';
    expect((await pay(app, header)).status).toBe(402);
    const other = await pay(app, exactHeader({ marker: 'unknown-1', nonce: 11 }));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ message: 'nonce_in_use' });
    expect((await pay(app, header)).status).toBe(200);
    expect(u.calls).toBe(2);
  });

  it('holds the nonce of a payment that may be on chain for NONCE_HOLD_MS, then lets another payment ask for it', async () => {
    let now = 1_000_000;
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u, new ExactPaymentLog({ now: () => now }));
    fac.settleFault = 'lose';
    expect((await pay(app, exactHeader({ marker: 'hold-0', nonce: 31 }))).status).toBe(402);
    const other = exactHeader({ marker: 'hold-1', nonce: 31 });
    now += NONCE_HOLD_MS - 1;
    const held = await pay(app, other);
    expect(held.status).toBe(409);
    expect(await held.json()).toMatchObject({ message: 'nonce_in_use' });
    // Past the hold the other payment is served and settled, and the chain decides: the nonce executed once.
    now += 2;
    const after = await pay(app, other);
    expect(after.status).toBe(402);
    expect(await after.json()).toMatchObject({ error: 'exact_payment_refused', message: 'preflight_nonce_mismatch' });
    expect(fac.posted.filter((p) => p === '/settle')).toEqual(['/settle', '/settle']);
    expect(fac.transfers).toBe(1);
  });

  it('does not let a payment the facilitator refuses (a forged signature) hold the nonce of the account it names', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    // The account and its next nonce are public; a signature is not. /verify of the forgery is slow and refuses it.
    let answerForgery: () => void = () => undefined;
    const forgeryAnswered = new Promise<void>((resolve) => {
      answerForgery = resolve;
    });
    const offer = {
      ...fac.offer,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        if (String(input).endsWith('/verify') && body.includes('"forged"')) {
          await forgeryAnswered;
          return Response.json({ isValid: false, invalidReason: 'invalid_signature' });
        }
        return fac.offer.fetch(input, init);
      }) as typeof fetch,
    };
    const app = new Hono();
    app.use(exactPayment(offer, () => requirement, new ExactPaymentLog()));
    app.get('/x', () => {
      u.calls++;
      return new Response(`paid body ${u.calls}`);
    });
    const forged = pay(app, exactHeader({ marker: 'forged', nonce: 21, paymentId: 'pay_test_forged_0000000001' }));
    // While the forgery waits for /verify, the buyer's own payment with that nonce is served.
    const honest = await pay(app, exactHeader({ marker: 'honest', nonce: 21 }));
    expect(honest.status).toBe(200);
    expect(await honest.text()).toBe('paid body 1');
    answerForgery();
    const refused = await forged;
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ error: 'exact_payment_refused', message: 'invalid_signature' });
    expect(u.calls).toBe(1);
  });

  it('refuses a payment whose sender or nonce it cannot read, before the facilitator', async () => {
    const fac = new IdempotentFacilitator();
    const u = upstream();
    const app = gate(fac, u);
    for (const header of [exactHeader({ marker: 'bad-sender', sender: 'not-an-address' }), exactHeader({ marker: 'bad-nonce', nonce: 1.5 })]) {
      const res = await pay(app, header);
      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({ error: 'exact_payment_refused', message: 'invalid_transaction_format' });
    }
    expect(fac.posted).toEqual([]);
    expect(u.calls).toBe(0);
  });
});
