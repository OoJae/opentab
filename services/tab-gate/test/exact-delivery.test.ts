/**
 * x402 exact payments over real HTTP: node-server in front of the gate (as `main.ts` runs it) and a
 * real upstream reached with the global fetch.
 *
 * The failure seen live: the proxy wrapped the upstream fetch Response's body in a new Response and
 * dropped the fetch Response. When it was garbage-collected while the gate awaited the facilitator's
 * `/settle`, undici cancelled its body, setting `PAYMENT-RESPONSE` then threw ("Response body object
 * should not be disturbed or locked"), and the gate answered 500 after the payment had settled.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { PaymentRequirements } from '@x402/core/types';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type ExactOffer, exactPayment, ExactPaymentLog, forward, type ProxyOptions } from '../src/index.js';
import { decodeB64, EXACT_PRICE, exactHeader as syntheticExact, type Fixture, fixture, NETWORK, PAY_TO } from './helpers.js';

const TX = 'ab'.repeat(32);
const UPSTREAM_BODY = JSON.stringify({ ok: true, pad: 'y'.repeat(100) });
const SIGNED_MARKER = 'sender-signed-transaction-marker';
const exactHeader = syntheticExact({ marker: SIGNED_MARKER });

// node-server replaces the global Request and Response when it serves; put them back afterwards.
const GLOBALS = { Request: globalThis.Request, Response: globalThis.Response };

let upstream: Server;
let upstreamUrl: string;
let f: Fixture | undefined;
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
  upstream = createServer((req, res) => {
    if (req.url?.endsWith('/v1/empty') === true) {
      res.writeHead(205).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(UPSTREAM_BODY);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await f?.close();
  f = undefined;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  Object.defineProperty(globalThis, 'Request', { value: GLOBALS.Request });
  Object.defineProperty(globalThis, 'Response', { value: GLOBALS.Response });
});

interface LogLine {
  level: string;
  msg: string;
  fields: Record<string, unknown>;
}

/** A facilitator that accepts every payment; `onSettle` runs before `/settle` answers. */
function facilitator(onSettle: () => Promise<void> = async () => undefined) {
  const posted: string[] = [];
  const logs: LogLine[] = [];
  const offer: ExactOffer = {
    priceMicroCcd: 19_000_000n,
    feePayer: PAY_TO,
    facilitatorUrl: 'https://fac.example',
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(new Request(input, init).url).pathname;
      posted.push(path);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      if (path === '/verify') return json({ isValid: true, payer: PAY_TO });
      await onSettle();
      return json({ success: true, transaction: TX, network: NETWORK, payer: PAY_TO });
    }) as typeof fetch,
    log: (level, msg, fields) => logs.push({ level, msg, fields }),
  };
  return { posted, logs, offer };
}

/** Serves the fixture's gate with node-server, as main.ts does; returns its origin. */
async function listen(fx: Fixture): Promise<string> {
  const server = serve({ fetch: fx.gate.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('exact payments over HTTP', () => {
  it('delivers the body when the dropped upstream Response is collected and its body cancelled during settlement', async () => {
    let upstreamBody: ReadableStream<Uint8Array> | null = null;
    const fac = facilitator(async () => {
      // What undici's FinalizationRegistry does once the fetch Response object is garbage-collected.
      const body = upstreamBody;
      if (body !== null && !body.locked) await body.cancel('Response object has been garbage collected').catch(() => undefined);
    });
    f = await fixture({}, { exact: fac.offer });
    f.upstream.respond = async (req) => {
      const res = await fetch(`${upstreamUrl}${new URL(req.url).pathname}`);
      upstreamBody = res.body;
      return res;
    };
    const res = await fetch(`${await listen(f)}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(200);
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: TX });
    expect(await res.text()).toBe(UPSTREAM_BODY);
    expect(fac.posted).toEqual(['/verify', '/settle']);
  });

  it('delivers the body across a real garbage collection during settlement', async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    if (gc === undefined) throw new Error('this test needs node --expose-gc (services/tab-gate/vitest.config.ts passes it)');
    const fac = facilitator(async () => {
      for (let i = 0; i < 3; i++) {
        gc();
        await pause(25);
      }
    });
    f = await fixture({}, { exact: fac.offer });
    // Nothing here keeps the upstream fetch Response alive.
    f.upstream.respond = (req) => fetch(`${upstreamUrl}${new URL(req.url).pathname}`);
    const res = await fetch(`${await listen(f)}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(200);
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: TX });
    expect(await res.text()).toBe(UPSTREAM_BODY);
  });

  it('delivers a settled call whose upstream answers with a null-body status', async () => {
    const fac = facilitator();
    f = await fixture({ prices: [{ method: null, path: '/v1/', prefix: true, price: 1_000n }] }, { exact: fac.offer });
    f.upstream.respond = (req) => fetch(`${upstreamUrl}${new URL(req.url).pathname}`);
    const res = await fetch(`${await listen(f)}/v1/empty`, { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(205);
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: TX });
    expect(await res.text()).toBe('');
  });

  it('logs each settled payment with its transaction and payment id, never the signed payment', async () => {
    const fac = facilitator();
    f = await fixture({}, { exact: fac.offer });
    f.upstream.respond = (req) => fetch(`${upstreamUrl}${new URL(req.url).pathname}`);
    expect((await fetch(`${await listen(f)}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': exactHeader } })).status).toBe(200);
    expect(fac.logs).toEqual([
      { level: 'info', msg: 'exact payment settled', fields: expect.objectContaining({ transaction: TX, network: NETWORK, payer: PAY_TO, paymentId: expect.stringMatching(/^[0-9a-f]{64}$/) }) },
    ]);
    expect(JSON.stringify(fac.logs)).not.toContain(SIGNED_MARKER);
  });
});

describe('exact payments that fail after settling', () => {
  const requirement: PaymentRequirements = {
    scheme: 'exact',
    network: NETWORK as PaymentRequirements['network'],
    asset: 'CCD',
    amount: EXACT_PRICE,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { feePayer: PAY_TO, sellerToken: '77' },
  };

  /**
   * A payment ledger that breaks after the facilitator settled (an unexpected fault in the gate),
   * when the gate checks the payment may be delivered, before anything of the answer is written.
   */
  class BrokenLedger extends ExactPaymentLog {
    override deliverable(): boolean {
      throw new Error('ledger fault');
    }
  }

  /** A payment ledger that cannot record a delivery, once the answer has been written. */
  class UnrecordingLedger extends ExactPaymentLog {
    override consume(): boolean {
      throw new Error('ledger fault');
    }
  }

  it('answers 502 with the settlement in PAYMENT-RESPONSE, never a bare 5xx, and logs it', async () => {
    const fac = facilitator();
    const app = new Hono();
    app.use(exactPayment(fac.offer, () => requirement, new BrokenLedger()));
    app.get('/x', () => new Response('paid body'));
    const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(502);
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: TX });
    expect(await res.json()).toMatchObject({ error: 'delivery_failed' });
    expect(fac.logs.map((l) => [l.level, l.msg])).toEqual([
      ['info', 'exact payment settled'],
      ['error', 'exact payment settled but the call was not delivered'],
    ]);
    expect(fac.logs[1]!.fields).toMatchObject({ transaction: TX, error: 'ledger fault' });
  });

  it('delivers the answer and logs an error when the delivery cannot be recorded after it was written', async () => {
    const fac = facilitator();
    const app = new Hono();
    app.use(exactPayment(fac.offer, () => requirement, new UnrecordingLedger()));
    app.get('/x', () => new Response('paid body'));
    const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('paid body');
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: TX });
    expect(fac.logs.map((l) => [l.level, l.msg])).toEqual([
      ['info', 'exact payment settled'],
      ['error', 'exact payment answer written but not recorded delivered; the same payment sent again would be served again'],
    ]);
  });

  it('settles nothing when the upstream body fails before settlement, so the payment can be retried', async () => {
    const fac = facilitator();
    let fail = true;
    const app = new Hono();
    app.use(exactPayment(fac.offer, () => requirement));
    app.get('/x', () => {
      if (!fail) return new Response('second try');
      let n = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (n++ === 0) controller.enqueue(new TextEncoder().encode('partial'));
          else controller.error(new Error('upstream connection reset'));
        },
      });
      return new Response(body, { status: 200 });
    });
    const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(502);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(await res.json()).toMatchObject({ error: 'upstream_failed' });
    expect(fac.posted).toEqual(['/verify']);
    fail = false;
    const again = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(again.status).toBe(200);
    expect(await again.text()).toBe('second try');
  });
});

describe('exact-paid calls whose upstream answer has no body (as a HEAD answer has none)', () => {
  it('keep the body absent after settling', async () => {
    const fac = facilitator();
    const app = new Hono();
    app.use(
      exactPayment(fac.offer, () => ({
        scheme: 'exact',
        network: NETWORK as PaymentRequirements['network'],
        asset: 'CCD',
        amount: EXACT_PRICE,
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
        extra: { feePayer: PAY_TO, sellerToken: '77' },
      })),
    );
    app.get('/x', () => new Response(null, { status: 200, headers: { 'x-upstream': 'yes' } }));
    const res = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('x-upstream')).toBe('yes');
    expect(decodeB64<Record<string, unknown>>(res.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: TX });
  });
});

describe('the proxy keeps the upstream body after the fetch Response is dropped', () => {
  // Isolates the proxy's half of the fix: the exact path's full read before /settle also hides the
  // failure, so these call `forward` directly and read its answer only after the cancel or the GCs.
  const opts = (fetchImpl: typeof fetch): ProxyOptions => ({
    upstream: new URL(upstreamUrl),
    fetch: fetchImpl,
    timeoutMs: 5_000,
    passthroughSecret: null,
    forwardUnpaidPayment: false,
  });

  async function forwarded(fetchImpl: typeof fetch): Promise<Response> {
    let out: Response | undefined;
    const app = new Hono();
    app.get('/v1/quote', async (c) => {
      out = await forward(c, opts(fetchImpl), true);
      return c.text('');
    });
    await app.request('/v1/quote');
    if (out === undefined) throw new Error('forward did not run');
    return out;
  }

  it('reads the whole body after an injected cancel of the dropped fetch Response body', async () => {
    let upstreamBody: ReadableStream<Uint8Array> | null = null;
    const res = await forwarded((async (input: string | URL | Request, init?: RequestInit) => {
      const r = await fetch(input, init);
      upstreamBody = r.body;
      return r;
    }) as typeof fetch);
    const body = upstreamBody as ReadableStream<Uint8Array> | null;
    expect(body).not.toBeNull();
    // What undici's FinalizationRegistry does once the fetch Response object is garbage-collected.
    if (body !== null && !body.locked) await body.cancel('Response object has been garbage collected');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(UPSTREAM_BODY);
  });

  it('reads the whole body after real garbage collections', async () => {
    const gc = (globalThis as { gc?: () => void }).gc;
    if (gc === undefined) throw new Error('this test needs node --expose-gc (services/tab-gate/vitest.config.ts passes it)');
    // Nothing here keeps the upstream fetch Response alive.
    const res = await forwarded(((input: string | URL | Request, init?: RequestInit) => fetch(input, init)) as typeof fetch);
    for (let i = 0; i < 3; i++) {
      gc();
      await pause(25);
    }
    expect(await res.text()).toBe(UPSTREAM_BODY);
  });
});

describe('a payment that settled but was not delivered', () => {
  /** A payment ledger whose first delivery fails (an unexpected fault in the gate after settling, before the answer is written). */
  class FailingOnceLedger extends ExactPaymentLog {
    failures = 1;
    override deliverable(id: string): boolean {
      if (this.failures-- > 0) throw new Error('ledger fault');
      return super.deliverable(id);
    }
  }

  it('stays settled, so the same payment is served once when it is sent again, without a second settlement', async () => {
    const fac = facilitator();
    const app = new Hono();
    app.use(
      exactPayment(
        fac.offer,
        () => ({
          scheme: 'exact',
          network: NETWORK as PaymentRequirements['network'],
          asset: 'CCD',
          amount: EXACT_PRICE,
          payTo: PAY_TO,
          maxTimeoutSeconds: 300,
          extra: { feePayer: PAY_TO, sellerToken: '77' },
        }),
        new FailingOnceLedger(),
      ),
    );
    let served = 0;
    app.get('/x', () => {
      served++;
      return new Response(`paid body ${served}`);
    });
    const first = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ error: 'delivery_failed', message: expect.stringContaining('send the same payment again') });
    // The gate's own record says settled and not delivered; this facilitator never reports `extra.settled`.
    const again = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(again.status).toBe(200);
    expect(await again.text()).toBe('paid body 2');
    expect(decodeB64<Record<string, unknown>>(again.headers.get('PAYMENT-RESPONSE'))).toMatchObject({ success: true, transaction: TX });
    const replay = await app.request('/x', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_already_used' });
    expect(served).toBe(2);
    expect(fac.posted).toEqual(['/verify', '/settle']);
  });
});
