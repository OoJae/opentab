import { decodeReceiptV1, ed25519PublicKey, ReceiptV1Codec, sha256, toHex } from '@opentab/codec';
import { encodeTabAuthHeader, encodeTabStatusRequestV1, TAB_AUTH_HEADER } from '@opentab/keyd';
import { afterEach, describe, expect, it } from 'vitest';
import { CHARGE_HEADER } from '@opentab/seller';
import { API_SECURITY_HEADERS, exactPayload, exactPaymentId, ExactPaymentLog, INTERNAL_PAID_HEADER, MemoryExactDeliveryStore, publicResourceUrl, termsDocument } from '../src/index.js';
import { IdempotentFacilitator } from './exactFacilitator.js';
import { BUREAU, decodeB64, exactHeader as syntheticExact, type Fixture, fixture, GENESIS, NETWORK, PAY_TO, PUBLIC, SECRET, SELLER_SEED, SELLER_TOKEN, voucherHeader } from './helpers.js';

let f: Fixture | undefined;

afterEach(async () => {
  await f?.close();
  f = undefined;
});

/** The current fixture (set by the test). */
function fx(): Fixture {
  if (f === undefined) throw new Error('no fixture');
  return f;
}

const req = (path: string, init: RequestInit = {}) => fx().gate.app.request(`${PUBLIC}${path}`, init);

describe('control routes', () => {
  it('serves health, metrics and the canonical terms document whose hash the handshake signs into agreements', async () => {
    f = await fixture();
    expect(await (await req('/healthz')).json()).toEqual({ status: 'ok', mode: 'full', sellerToken: SELLER_TOKEN.toString() });
    expect(await (await req('/metrics')).text()).toContain('tabgate_check_spend_reads');
    const terms = new Uint8Array(await (await req('/.well-known/ccd-tab/terms')).arrayBuffer());
    expect(toHex(sha256(terms))).toBe(toHex(fx().gate.termsHash));
    expect(JSON.parse(new TextDecoder().decode(terms))).toMatchObject({ binding: 'ccd-tab/v1', network: NETWORK, sellerToken: '77', publicUrl: PUBLIC });
  });

  it('mounts the handshake, close and status routes', async () => {
    f = await fixture();
    const hs = await req('/.well-known/ccd-tab/handshake', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    expect(hs.status).toBe(400);
    expect((await hs.json()) as object).toHaveProperty('error');
    const close = await req('/tab/4/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(close.status).toBe(400);
    expect((await close.json()) as object).toMatchObject({ error: 'malformed_close' });
    // The tab status is the buyer's business: unauthenticated callers get 401 and nothing else.
    const anonymous = await req('/tab/4');
    expect(anonymous.status).toBe(401);
    expect(Object.keys((await anonymous.json()) as object).sort()).toEqual(['error', 'message']);
    const auth = async (tabId: bigint) => {
      const request = { genesis: GENESIS, bureau: BUREAU, tabId, issuedAt: BigInt(fx().clock.ms) };
      return encodeTabAuthHeader(encodeTabStatusRequestV1(request), await fx().signers.buyer.signStatusRequest(request));
    };
    const own = await req('/tab/4', { headers: { [TAB_AUTH_HEADER]: await auth(4n) } });
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ tabId: '4', lanes: [] });
    expect((await req('/tab/5', { headers: { [TAB_AUTH_HEADER]: await auth(5n) } })).status).toBe(404);
  });
});

describe('security headers', () => {
  it('puts the API security headers on every answer, the gate\'s own and the upstream\'s, keeping an upstream\'s own value', async () => {
    f = await fixture();
    const own = await req('/healthz');
    const notFound = await req('/admin');
    for (const res of [own, notFound]) {
      for (const [k, v] of Object.entries(API_SECURITY_HEADERS)) expect(res.headers.get(k), k).toBe(v);
    }
    expect(own.headers.get('content-type')).toContain('application/json');
    expect(API_SECURITY_HEADERS['content-security-policy']).toContain("frame-ancestors 'none'");
    // A proxied answer, with one of the headers set by the upstream itself.
    fx().upstream.respond = () => {
      const r = Response.json({ ok: true });
      r.headers.set('referrer-policy', 'same-origin');
      return r;
    };
    const paid = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } });
    expect(paid.status).toBe(200);
    expect(paid.headers.get('referrer-policy')).toBe('same-origin');
    expect(paid.headers.get('x-frame-options')).toBe('DENY');
    expect(paid.headers.get('content-security-policy')).toBe(API_SECURITY_HEADERS['content-security-policy']);
  });
});

describe('paid routes in full mode', () => {
  it('answers unpriced routes 404 and unpaid priced routes 402 with the batch-settlement offer', async () => {
    f = await fixture();
    expect((await req('/admin')).status).toBe(404);
    const res = await req('/v1/quote');
    expect(res.status).toBe(402);
    const pr = decodeB64<{ accepts: { scheme: string; payTo: string; amount: string; extra: Record<string, unknown> }[] }>(res.headers.get('PAYMENT-REQUIRED'));
    expect(pr.accepts).toHaveLength(1);
    expect(pr.accepts[0]).toMatchObject({
      scheme: 'batch-settlement',
      payTo: PAY_TO,
      amount: '1000',
      extra: { binding: 'ccd-tab/v1', bureau: { index: BUREAU.index.toString(), subindex: '0' }, sellerToken: '77', termsUrl: `${PUBLIC}/.well-known/ccd-tab/terms`, maxPricePerCall: '1000' },
    });
    expect(fx().upstream.calls).toHaveLength(0);
    expect(fx().gate.metrics.get('tabgate_refusals_total', { status: '402' })).toBe(1n);
  });

  it('answers tabs-only without an exact price (spec §4): batch-settlement alone, and an exact payment refused with it', async () => {
    f = await fixture();
    const schemes = (res: Response): string[] => decodeB64<{ accepts: { scheme: string }[] }>(res.headers.get('PAYMENT-REQUIRED')).accepts.map((a) => a.scheme);
    const unpaid = await req('/v1/quote');
    expect(unpaid.status).toBe(402);
    expect(await unpaid.json()).toEqual({ error: 'payment_required', message: 'this route is paid; open a tab' });
    expect(schemes(unpaid)).toEqual(['batch-settlement']);
    const exact = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': syntheticExact({ marker: 'tabs-only' }) } });
    expect(exact.status).toBe(402);
    expect(await exact.json()).toMatchObject({ error: 'unsupported_scheme' });
    expect(schemes(exact)).toEqual(['batch-settlement']);
    // Nothing was paid for, so nothing reached the upstream.
    expect(fx().upstream.calls).toHaveLength(0);
  });

  it('serves a voucher-paid call from the upstream and returns a seller-signed receipt over the exact body', async () => {
    f = await fixture();
    const { header, voucher } = voucherHeader('GET', '/v1/quote?i=3');
    const res = await req('/v1/quote?i=3', { headers: { 'PAYMENT-SIGNATURE': header, [INTERNAL_PAID_HEADER]: 'forged', 'accept-encoding': 'gzip' } });
    expect(res.status).toBe(200);
    const body = new Uint8Array(await res.arrayBuffer());
    const paid = decodeB64<{ receipt: string; sig: string; charged: string }>(res.headers.get('PAYMENT-RESPONSE'));
    const receipt = decodeReceiptV1(Buffer.from(paid.receipt, 'hex'));
    expect(receipt).toMatchObject({ tabId: voucher.tabId, lane: 0, seq: 1n, charged: 1_000n });
    expect(toHex(receipt.responseHash)).toBe(toHex(sha256(body)));
    expect(ReceiptV1Codec.verify(receipt, Buffer.from(paid.sig, 'hex'), ed25519PublicKey(SELLER_SEED))).toBe(true);
    // The upstream got the request without payment or internal headers, uncompressed, under its base path.
    const call = fx().upstream.calls[0]!;
    expect(call.url).toBe('https://upstream.internal/base/v1/quote?i=3');
    expect(call.headers.get('payment-signature')).toBeNull();
    expect(call.headers.get(INTERNAL_PAID_HEADER)).toBeNull();
    expect(call.headers.get('accept-encoding')).toBe('identity');
    expect(fx().gate.metrics.get('tabgate_paid_calls_total', { payment: 'tab', via: 'http' })).toBe(1n);
  });

  it('refuses with 403 when check_spend says NoGo, without reaching the upstream', async () => {
    f = await fixture();
    fx().bureau.decision = { go: false, code: 4, reason: 'OwnerDefaulted' };
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'owner_defaulted' });
    expect(fx().upstream.calls).toHaveLength(0);
  });

  it('names the public resource URL in its 402 when reached on its private address (behind the edge)', async () => {
    f = await fixture();
    const res = await fx().gate.app.request('http://tab-gate-meter.railway.internal:8403/v1/quote?limit=1');
    expect(res.status).toBe(402);
    const pr = decodeB64<{ resource: { url: string } }>(res.headers.get('PAYMENT-REQUIRED'));
    expect(pr.resource).toEqual({ url: `${PUBLIC}/v1/quote?limit=1` });
    expect(publicResourceUrl('https://meter.example/ignored/path', 'http://10.0.0.1:8403/v1/a%20b?x=1&y=2')).toBe('https://meter.example/v1/a%20b?x=1&y=2');
  });

  it('charges what the upstream states in ccd-tab-charge, and the buyer never sees the header', async () => {
    f = await fixture();
    fx().upstream.respond = () => Response.json({ source: 'registry' }, { headers: { [CHARGE_HEADER]: '0' } });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } });
    expect(res.status).toBe(200);
    expect(res.headers.has(CHARGE_HEADER)).toBe(false);
    expect(await res.json()).toEqual({ source: 'registry' });
    expect(decodeB64<{ charged: string }>(res.headers.get('PAYMENT-RESPONSE')).charged).toBe('0');
    // A stated charge above the route price is the price; no statement is the price.
    fx().upstream.respond = () => Response.json({}, { headers: { [CHARGE_HEADER]: '999999' } });
    const over = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote', { lane: 1 }).header } });
    expect(decodeB64<{ charged: string }>(over.headers.get('PAYMENT-RESPONSE')).charged).toBe('1000');
    // An unpaid 402 never carries it either (the gate answers before the upstream).
    expect((await req('/v1/quote')).headers.has(CHARGE_HEADER)).toBe(false);
  });

  it('charges nothing when the upstream fails, and still receipts the call', async () => {
    f = await fixture();
    fx().upstream.respond = () => new Response('boom', { status: 500 });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } });
    expect(res.status).toBe(500);
    expect(decodeB64<{ charged: string }>(res.headers.get('PAYMENT-RESPONSE')).charged).toBe('0');
  });

  it('turns an unreachable upstream into a 502 charged nothing, and drops content-encoding it cannot keep', async () => {
    f = await fixture();
    fx().upstream.respond = () => {
      throw new TypeError('connect ECONNREFUSED');
    };
    const down = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } });
    expect(down.status).toBe(502);
    expect(decodeB64<{ charged: string }>(down.headers.get('PAYMENT-RESPONSE')).charged).toBe('0');
    fx().upstream.respond = () => new Response('plain', { status: 200, headers: { 'content-encoding': 'gzip', connection: 'close' } });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote', { lane: 1 }).header } });
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toBe('plain');
  });

  it('binds the request body and prices POST routes by prefix', async () => {
    f = await fixture();
    const { header } = voucherHeader('POST', '/v1/run', { body: '{"q":1}' });
    const res = await req('/v1/run', { method: 'POST', body: '{"q":1}', headers: { 'PAYMENT-SIGNATURE': header, 'content-type': 'application/json' } });
    expect(res.status).toBe(200);
    expect(decodeB64<{ charged: string }>(res.headers.get('PAYMENT-RESPONSE')).charged).toBe('5000');
    expect(fx().upstream.calls[0]?.body).toBe('{"q":1}');
    const tampered = await req('/v1/run', { method: 'POST', body: '{"q":2}', headers: { 'PAYMENT-SIGNATURE': voucherHeader('POST', '/v1/run', { body: '{"q":1}', lane: 1 }).header } });
    expect(tampered.status).toBe(402);
    expect(await tampered.json()).toMatchObject({ error: 'request_hash_mismatch' });
  });
});

describe('passthrough mode', () => {
  it('needs a long secret', async () => {
    await expect(fixture({ mode: 'passthrough' })).rejects.toThrow(/passthroughSecret/);
  });

  it('forwards unpaid calls untouched to the upstream x402 path and marks tab-paid calls with the secret', async () => {
    f = await fixture({ mode: 'passthrough', passthroughSecret: SECRET });
    const exact = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: 'exact', network: NETWORK }, payload: {} })).toString('base64');
    expect((await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exact, [INTERNAL_PAID_HEADER]: SECRET } })).status).toBe(200);
    const unpaid = fx().upstream.calls[0]!;
    expect(unpaid.headers.get('payment-signature')).toBe(exact);
    expect(unpaid.headers.get(INTERNAL_PAID_HEADER)).toBeNull();
    expect((await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } })).status).toBe(200);
    const paid = fx().upstream.calls[1]!;
    expect(paid.headers.get(INTERNAL_PAID_HEADER)).toBe(SECRET);
    expect(paid.headers.get('payment-signature')).toBeNull();
  });

  it('bounds the body of an unpaid call before buffering it for the upstream', async () => {
    f = await fixture({ mode: 'passthrough', passthroughSecret: SECRET });
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024);
    // 64 MiB offered without a content-length; the gate must stop reading long before the end.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 1024) controller.close();
        else {
          pulled++;
          controller.enqueue(chunk);
        }
      },
    });
    const res = await req('/v1/run', { method: 'POST', body, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(413);
    expect(fx().upstream.calls).toHaveLength(0);
    expect(pulled).toBeLessThan(1024);
    const declared = await req('/v1/run', { method: 'POST', body: 'x', headers: { 'content-length': String(64 << 20) } });
    expect(declared.status).toBe(413);
  });
});

describe('x402 exact in full mode', () => {
  const exactHeader = syntheticExact({ marker: 'full-mode' });

  async function withFacilitator(verify: unknown, settle: unknown): Promise<string[]> {
    const posted: string[] = [];
    f = await fixture(
      {},
      {
        exact: {
          priceMicroCcd: 19_000_000n,
          feePayer: PAY_TO,
          facilitatorUrl: 'https://fac.example',
          fetch: async (input, init) => {
            const r = new Request(input, init);
            posted.push(`${new URL(r.url).pathname} ${JSON.stringify((await r.json()) as unknown).length > 0}`);
            const body = new URL(r.url).pathname === '/verify' ? verify : settle;
            return new Response(JSON.stringify(body), { status: 200 });
          },
        },
      },
    );
    return posted;
  }

  it('offers exact first and batch-settlement second', async () => {
    await withFacilitator({ isValid: true }, { success: true });
    const res = await req('/v1/quote');
    const pr = decodeB64<{ accepts: { scheme: string; amount: string; extra: Record<string, unknown> }[] }>(res.headers.get('PAYMENT-REQUIRED'));
    expect(pr.accepts.map((a) => a.scheme)).toEqual(['exact', 'batch-settlement']);
    expect(pr.accepts[0]).toMatchObject({ amount: '19000000', extra: { feePayer: PAY_TO, sellerToken: '77' } });
  });

  it('verifies, serves, settles and returns the settle response', async () => {
    const posted = await withFacilitator({ isValid: true }, { success: true, transaction: 'ab'.repeat(32), network: NETWORK, payer: PAY_TO });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(200);
    expect(decodeB64<{ success: boolean }>(res.headers.get('PAYMENT-RESPONSE')).success).toBe(true);
    expect(posted.map((p) => p.split(' ')[0])).toEqual(['/verify', '/settle']);
  });

  it('refuses an invalid payment before the upstream, and withholds the body when settlement fails', async () => {
    await withFacilitator({ isValid: false, invalidReason: 'payto_not_agent_wallet' }, { success: true });
    const invalid = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(invalid.status).toBe(402);
    expect(await invalid.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payto_not_agent_wallet' });
    expect(fx().upstream.calls).toHaveLength(0);
    await fx().close();
    await withFacilitator({ isValid: true }, { success: false, errorReason: 'insufficient_float' });
    const unsettled = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(unsettled.status).toBe(402);
    expect(await unsettled.json()).toMatchObject({ message: 'insufficient_float' });
  });

  /**
   * A facilitator that behaves as services/facilitator/API.md says: settling a payment again
   * replays the recorded SettleResponse, and /verify of a settled payment answers
   * `{ isValid: true, extra: { settled: true } }`.
   */
  async function withIdempotentFacilitator(): Promise<{ settles: () => number }> {
    const settled = new Map<string, unknown>();
    let settles = 0;
    f = await fixture(
      {},
      {
        exact: {
          priceMicroCcd: 19_000_000n,
          feePayer: PAY_TO,
          facilitatorUrl: 'https://fac.example',
          fetch: async (input, init) => {
            const r = new Request(input, init);
            const body = (await r.json()) as { paymentPayload: { payload: unknown } };
            const key = JSON.stringify(body.paymentPayload.payload);
            const tx = 'ab'.repeat(32);
            if (new URL(r.url).pathname === '/verify') {
              const known = settled.has(key);
              return Response.json(known ? { isValid: true, payer: PAY_TO, extra: { settled: true, transaction: tx } } : { isValid: true, payer: PAY_TO });
            }
            settles++;
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (!settled.has(key)) settled.set(key, { success: true, transaction: tx, network: NETWORK, payer: PAY_TO });
            return Response.json(settled.get(key));
          },
        },
      },
    );
    return { settles: () => settles };
  }

  it('serves one exact payment once: a replay of a settled payment is refused', async () => {
    await withIdempotentFacilitator();
    const first = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(first.status).toBe(200);
    // The buyer reads its answer: the call is delivered once the answer is written.
    await first.arrayBuffer();
    expect(fx().gate.metrics.get('tabgate_paid_calls_total', { payment: 'exact', via: 'http' })).toBe(1n);
    const replay = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_already_used', transaction: 'ab'.repeat(32) });
    // The replay gets the settlement its one call was delivered with.
    expect(replay.headers.get('PAYMENT-RESPONSE')).toBe(first.headers.get('PAYMENT-RESPONSE'));
    expect(fx().upstream.calls).toHaveLength(1);
  });

  it('serves one exact payment once when the same payment arrives twice at the same time', async () => {
    await withIdempotentFacilitator();
    const answers = await Promise.all([
      req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } }),
      req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } }),
    ]);
    // The second is refused while the first is served (409 payment_in_flight).
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(fx().upstream.calls).toHaveLength(1);
  });

  it('keeps the delivery state in the store it is given, so a restarted gate refuses the replay', async () => {
    const store = new MemoryExactDeliveryStore();
    const fac = new IdempotentFacilitator();
    f = await fixture({}, { exact: fac.offer, exactPayments: new ExactPaymentLog({ store }) });
    const header = syntheticExact({ marker: 'wired-store' });
    const served = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(served.status).toBe(200);
    await served.arrayBuffer();
    expect(store.get(exactPaymentId(exactPayload(header) ?? {}) ?? '')).toMatchObject({ state: 'delivered', transaction: '01'.repeat(32) });
    await fx().close();
    // A new gate process over the same store: the replay is refused from the record alone.
    f = await fixture({}, { exact: fac.offer, exactPayments: new ExactPaymentLog({ store }) });
    const posted = fac.posted.length;
    const replay = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': header } });
    expect(replay.status).toBe(402);
    expect(await replay.json()).toMatchObject({ message: 'payment_already_used', transaction: '01'.repeat(32) });
    expect(fac.posted.length).toBe(posted);
    expect(fx().upstream.calls).toHaveLength(0);
  });

  it('lets a payment be retried after the upstream failed and nothing was settled', async () => {
    const { settles } = await withIdempotentFacilitator();
    fx().upstream.respond = () => new Response('down', { status: 503 });
    expect((await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } })).status).toBe(503);
    expect(settles()).toBe(0);
    fx().upstream.respond = () => new Response('ok', { status: 200 });
    expect((await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } })).status).toBe(200);
  });

  it('settles nothing for an answer the upstream states is free, and settles in full for any other stated charge', async () => {
    const { settles } = await withIdempotentFacilitator();
    fx().upstream.respond = () => Response.json({ source: 'registry' }, { headers: { [CHARGE_HEADER]: '0' } });
    const free = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(free.status).toBe(200);
    expect(await free.json()).toEqual({ source: 'registry' });
    expect(free.headers.has('PAYMENT-RESPONSE')).toBe(false);
    expect(free.headers.has(CHARGE_HEADER)).toBe(false);
    expect(settles()).toBe(0);
    // The payment was not used, so it pays for the next answer; a partial statement settles in full.
    fx().upstream.respond = () => Response.json({ source: 'indexer' }, { headers: { [CHARGE_HEADER]: '1' } });
    const paid = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(paid.status).toBe(200);
    expect(paid.headers.has(CHARGE_HEADER)).toBe(false);
    expect(decodeB64<{ success: boolean }>(paid.headers.get('PAYMENT-RESPONSE')).success).toBe(true);
    expect(settles()).toBe(1);
  });
});

describe('payment headers and streamed upstream bodies', () => {
  const exactHeader = syntheticExact({ marker: 'streamed' });

  function facilitator(settle: unknown = { success: true, transaction: 'cd'.repeat(32), network: NETWORK, payer: PAY_TO }, posted: string[] = []) {
    return {
      priceMicroCcd: 19_000_000n,
      feePayer: PAY_TO,
      facilitatorUrl: 'https://fac.example',
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const r = new Request(input, init);
        posted.push(new URL(r.url).pathname);
        return Response.json(new URL(r.url).pathname === '/verify' ? { isValid: true, payer: PAY_TO } : settle);
      }) as typeof fetch,
      log: () => undefined,
    };
  }

  /** An upstream body of `chunks` chunks, pulled one at a time, that counts pulls and notices a cancel. */
  function counted(chunks: number, size = 64 * 1024) {
    const s = { pulled: 0, cancelled: false, sent: [] as Uint8Array[] };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (s.pulled >= chunks) {
            controller.close();
            return;
          }
          const chunk = new Uint8Array(size).fill(s.pulled % 251);
          s.pulled++;
          s.sent.push(chunk);
          controller.enqueue(chunk);
        },
        cancel() {
          s.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { s, stream };
  }

  /** A body that sends `first`, then stays open until `release()`. */
  function held(first: string, rest: string) {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let n = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (n++ === 0) {
          controller.enqueue(new TextEncoder().encode(first));
          return;
        }
        await gate;
        controller.enqueue(new TextEncoder().encode(rest));
        controller.close();
      },
    });
    return { stream, release };
  }

  function within<T>(p: T | Promise<T>, ms: number): Promise<T> {
    return Promise.race([Promise.resolve(p), new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms))]);
  }

  async function readAll(res: Response): Promise<Uint8Array> {
    return new Uint8Array(await res.arrayBuffer());
  }

  it('never forwards an exact payment, or any payment header, to the upstream in full mode', async () => {
    f = await fixture({}, { exact: facilitator() });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader, 'X-PAYMENT': 'v1-payment', 'PAYMENT-RESPONSE': 'spoofed' } });
    expect(res.status).toBe(200);
    const paidExact = fx().upstream.calls[0]!;
    expect(paidExact.headers.get('payment-signature')).toBeNull();
    expect(paidExact.headers.get('x-payment')).toBeNull();
    expect(paidExact.headers.get('payment-response')).toBeNull();
    // A tab-paid call loses them too.
    const tab = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header, 'X-PAYMENT': 'v1-payment' } });
    expect(tab.status).toBe(200);
    expect(fx().upstream.calls[1]!.headers.get('payment-signature')).toBeNull();
    expect(fx().upstream.calls[1]!.headers.get('x-payment')).toBeNull();
  });

  it('keeps the payment headers of an unpaid passthrough call for the upstream x402', async () => {
    f = await fixture({ mode: 'passthrough', passthroughSecret: SECRET });
    expect((await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader, 'X-PAYMENT': 'v1-payment' } })).status).toBe(200);
    const unpaid = fx().upstream.calls[0]!;
    expect(unpaid.headers.get('payment-signature')).toBe(exactHeader);
    expect(unpaid.headers.get('x-payment')).toBe('v1-payment');
    expect((await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header, 'X-PAYMENT': 'v1' } })).status).toBe(200);
    expect(fx().upstream.calls[1]!.headers.get('x-payment')).toBeNull();
  });

  it('reads an exact-paid body in full before it settles the payment, then sends it with the settlement', async () => {
    const posted: string[] = [];
    f = await fixture({}, { exact: facilitator(undefined, posted) });
    const body = held('first,', 'rest');
    fx().upstream.respond = () => new Response(body.stream, { status: 200, headers: { 'content-type': 'text/plain' } });
    try {
      const pending = req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
      await new Promise((r) => setTimeout(r, 50));
      // The body is still incomplete, so nothing is settled yet.
      expect(posted).toEqual(['/verify']);
      body.release();
      const res = await within(pending, 2_000);
      expect(posted).toEqual(['/verify', '/settle']);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/plain');
      expect(decodeB64<{ success: boolean }>(res.headers.get('PAYMENT-RESPONSE')).success).toBe(true);
      expect(new TextDecoder().decode(await readAll(res))).toBe('first,rest');
    } finally {
      body.release();
    }
  });

  it('streams an unpaid passthrough response instead of buffering it', async () => {
    f = await fixture({ mode: 'passthrough', passthroughSecret: SECRET });
    const body = held('a', 'b');
    fx().upstream.respond = () => new Response(body.stream, { status: 200 });
    try {
      const res = await within(req('/v1/quote'), 2_000);
      body.release();
      expect(new TextDecoder().decode(await readAll(res))).toBe('ab');
    } finally {
      body.release();
    }
  });

  it('withholds the exact-paid body when the settlement fails', async () => {
    f = await fixture({}, { exact: facilitator({ success: false, errorReason: 'insufficient_float' }) });
    const body = counted(4, 1_000);
    fx().upstream.respond = () => new Response(body.stream, { status: 200 });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(402);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(await res.json()).toMatchObject({ error: 'exact_payment_refused', message: 'insufficient_float' });
  });

  it('cuts an oversized exact-paid body at the bound without pulling all of it, and settles nothing', async () => {
    const posted: string[] = [];
    f = await fixture({}, { exact: facilitator(undefined, posted) });
    // 64 MiB offered; the exact path reads at most 8 MiB before settling.
    const body = counted(1024);
    fx().upstream.respond = () => new Response(body.stream, { status: 200 });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': exactHeader } });
    expect(res.status).toBe(502);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    expect(await res.json()).toMatchObject({ error: 'response_too_large' });
    expect(posted).toEqual(['/verify']);
    expect(body.s.cancelled).toBe(true);
    expect(body.s.pulled).toBeLessThan(200);
  });

  it('cuts an oversized upstream body of a tab-paid call at the bound without pulling all of it, charging 0', async () => {
    f = await fixture();
    // 64 MiB offered; the tab middleware keeps at most 8 MiB to hash and sign.
    const body = counted(1024);
    fx().upstream.respond = () => new Response(body.stream, { status: 200 });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } });
    expect(res.status).toBe(502);
    expect(decodeB64<{ charged: string }>(res.headers.get('PAYMENT-RESPONSE')).charged).toBe('0');
    expect(body.s.cancelled).toBe(true);
    expect(body.s.pulled).toBeLessThan(200);
  });

  it('signs a receipt over the exact bytes of a body streamed in many chunks', async () => {
    f = await fixture();
    const body = counted(7, 1_000);
    fx().upstream.respond = () => new Response(body.stream, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    const res = await req('/v1/quote', { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header } });
    expect(res.status).toBe(200);
    const bytes = await readAll(res);
    expect(bytes.byteLength).toBe(7_000);
    const paid = decodeB64<{ receipt: string; sig: string; charged: string }>(res.headers.get('PAYMENT-RESPONSE'));
    const receipt = decodeReceiptV1(Buffer.from(paid.receipt, 'hex'));
    expect(toHex(receipt.responseHash)).toBe(toHex(sha256(bytes)));
    expect(toHex(receipt.responseHash)).toBe(toHex(sha256(Buffer.concat(body.s.sent))));
    expect(paid.charged).toBe('1000');
  });
});

describe('lifecycle', () => {
  it('subscribes to chain events once and runs the reporter', async () => {
    f = await fixture();
    fx().gate.watch();
    fx().gate.start(60_000);
    expect(fx().events.subscriptions).toBe(1);
    fx().gate.stop();
    expect(fx().events.handlers.size).toBe(0);
  });

  it('builds the same terms document for the same configuration', () => {
    const input = { network: NETWORK, bureau: BUREAU, sellerToken: 1n, publicUrl: PUBLIC, prices: [] };
    expect(termsDocument(input).bytes).toEqual(termsDocument(input).bytes);
    expect(toHex(termsDocument({ ...input, sellerToken: 2n }).hash)).not.toBe(toHex(termsDocument(input).hash));
  });
});
