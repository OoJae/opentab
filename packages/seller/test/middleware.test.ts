import { decodeCloseAckV1, decodeReceiptV1, ed25519Sign, fromHex, ReceiptV1Codec, responseHash, sha256, toHex, utf8 } from '@opentab/codec';
import { encodeTabAuthHeader, encodeTabStatusRequestV1, TAB_AUTH_HEADER } from '@opentab/keyd';
import type { PaymentRequirements } from '@x402/core/types';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { CHARGE_HEADER, tabCloseHandler, tabPayment, type TabPaymentEnv, type TabPaymentOptions, tabStatusHandler } from '../src/index.js';
import { BUREAU, BUYER_SEED, CCD, type Fixture, GENESIS, HOUR, OTHER_SEED, SELLER_PUB, setup, T0 } from './helpers.js';

const PAY_TO = '3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta';

function app(f: Fixture, over: Partial<TabPaymentOptions> = {}) {
  const a = new Hono<TabPaymentEnv>();
  a.post('/tab/:id/close', tabCloseHandler(f.engine));
  a.get('/tab/:id', tabStatusHandler(f.engine));
  a.use('/data/*', tabPayment({ engine: f.engine, price: CCD, offer: { payTo: PAY_TO, termsUrl: 'https://seller/terms' }, ...over }));
  a.get('/data/x', (c) => c.json({ ok: true, seq: c.var.opentab.seq.toString() }));
  a.post('/data/echo', async (c) => c.json({ got: await c.req.json() }));
  a.get('/data/missing', (c) => c.json({ error: 'nope' }, 404));
  a.get('/data/boom', () => {
    throw new Error('upstream failed');
  });
  a.get('/data/big', (c) => c.text('x'.repeat(2048)));
  a.get('/data/free', (c) => c.text('free'));
  return a;
}

function decodeHeader(value: string | null): Record<string, unknown> {
  if (value === null) throw new Error('missing header');
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Record<string, unknown>;
}

async function call(f: Fixture, a: Hono<TabPaymentEnv>, path: string, opts: { method?: string; body?: string; lane?: number } = {}) {
  const method = opts.method ?? 'GET';
  const { payment } = f.buyer.voucher({ method, path, ...(opts.body === undefined ? {} : { body: opts.body }), ...(opts.lane === undefined ? {} : { lane: opts.lane }) });
  const header = f.buyer.header(payment);
  const init: RequestInit = { method, headers: { 'PAYMENT-SIGNATURE': header, 'content-type': 'application/json' } };
  if (opts.body !== undefined) init.body = opts.body;
  const res = await a.request(path, init);
  return { res, header, payment, init };
}

function acceptReceipt(f: Fixture, res: Response) {
  const pr = decodeHeader(res.headers.get('PAYMENT-RESPONSE'));
  const bytes = fromHex(pr['receipt'] as string);
  const receipt = f.buyer.accept(bytes, fromHex(pr['sig'] as string));
  return { pr, receipt };
}

describe('tabPayment middleware', () => {
  it('answers an unpaid request with 402 and both accepts', async () => {
    const f = setup();
    const exact: PaymentRequirements = { scheme: 'exact', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', asset: 'CCD', amount: '19000000', payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {} };
    const res = await app(f, { offer: { payTo: PAY_TO, termsUrl: 'https://seller/terms', exact: () => exact } }).request('/data/x');
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'payment_required', message: 'this route is paid; open a tab or pay exact' });
    // Without an exact accept the answer names tabs only.
    expect(await (await app(f).request('/data/x')).json()).toEqual({ error: 'payment_required', message: 'this route is paid; open a tab' });
    const pr = decodeHeader(res.headers.get('PAYMENT-REQUIRED'));
    expect(pr['x402Version']).toBe(2);
    expect(pr['resource']).toEqual({ url: 'http://localhost/data/x' });
    const accepts = pr['accepts'] as Record<string, unknown>[];
    expect(accepts.map((x) => x['scheme'])).toEqual(['exact', 'batch-settlement']);
    expect(accepts[1]).toMatchObject({ amount: '1000000', payTo: PAY_TO, extra: { binding: 'ccd-tab/v1', sellerToken: '77', maxPricePerCall: '1000000' } });
  });

  it('serves a paid call with PAYMENT-RESPONSE carrying a verifiable receipt', async () => {
    const f = setup();
    const a = app(f);
    const { res, payment } = await call(f, a, '/data/x');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ ok: true, seq: '1' });
    const { pr, receipt } = acceptReceipt(f, res);
    expect(pr['commitmentId']).toBe(toHex(receipt.voucherHash));
    expect(pr['charged']).toBe('1000000');
    expect(toHex(receipt.responseHash)).toBe(toHex(responseHash(body)));
    expect(receipt.seq).toBe(payment.voucher.seq);
    // The lane continues.
    const second = await call(f, a, '/data/x');
    expect(second.res.status).toBe(200);
    expect(acceptReceipt(f, second.res).receipt.chargedCumulative).toBe(2n * CCD);
  });

  it('binds and forwards a request body; the route can still read it', async () => {
    const f = setup();
    const a = app(f);
    const { res } = await call(f, a, '/data/echo', { method: 'POST', body: '{"q":"hi"}' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ got: { q: 'hi' } });
    // The same voucher with another body does not bind.
    const { payment } = f.buyer.voucher({ method: 'POST', path: '/data/echo', body: '{"q":"a"}' });
    const res2 = await a.request('/data/echo', { method: 'POST', body: '{"q":"b"}', headers: { 'PAYMENT-SIGNATURE': f.buyer.header(payment) } });
    expect(res2.status).toBe(402);
    expect(await res2.json()).toMatchObject({ error: 'request_hash_mismatch' });
  });

  it('replays the stored response and receipt for a duplicate voucher', async () => {
    const f = setup();
    const a = app(f);
    const { res, init } = await call(f, a, '/data/x');
    const first = await res.text();
    const again = await a.request('/data/x', init);
    expect(again.status).toBe(200);
    expect(await again.text()).toBe(first);
    expect(again.headers.get('PAYMENT-RESPONSE')).toBe(res.headers.get('PAYMENT-RESPONSE'));
    expect((await f.engine.laneSnapshot(f.tabId))[0]?.receipt.chargedCumulative).toBe(CCD);
  });

  it('replays a response that was too large to keep as 409 with the receipt', async () => {
    const f = setup();
    const a = app(f, { maxRetainedResponseBytes: 1024 });
    const { res, init } = await call(f, a, '/data/big');
    expect(res.status).toBe(200);
    const again = await a.request('/data/big', init);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'response_not_retained' });
    expect(again.headers.get('PAYMENT-RESPONSE')).toBe(res.headers.get('PAYMENT-RESPONSE'));
  });

  it('receipts failed calls with charge 0 so the lane moves on', async () => {
    const f = setup();
    const a = app(f);
    const boom = await call(f, a, '/data/boom');
    expect(boom.res.status).toBe(500);
    expect(acceptReceipt(f, boom.res).receipt.charged).toBe(0n);
    const missing = await call(f, a, '/data/missing');
    expect(missing.res.status).toBe(404);
    expect(acceptReceipt(f, missing.res).receipt.charged).toBe(0n);
    const ok = await call(f, a, '/data/x');
    expect(acceptReceipt(f, ok.res).receipt).toMatchObject({ seq: 3n, chargedCumulative: CCD });
  });

  it('uses a dynamic price and a custom charge, clamped to the price', async () => {
    const f = setup();
    const a = app(f, { price: () => 2n * CCD, charge: ({ body }) => BigInt(body.byteLength) * 1000n });
    const { payment } = f.buyer.voucher({ path: '/data/x', maxPrice: 2n * CCD });
    const res = await a.request('/data/x', { headers: { 'PAYMENT-SIGNATURE': f.buyer.header(payment) } });
    const body = await res.text();
    expect(acceptReceipt(f, res).receipt.charged).toBe(BigInt(utf8(body).byteLength) * 1000n);
    const low = await call(f, a, '/data/x');
    expect(low.res.status).toBe(402);
    expect(await low.res.json()).toMatchObject({ error: 'max_price_too_low', price: '2000000' });
  });

  it('charges what the route states in ccd-tab-charge, clamped to the price, and never shows the header', async () => {
    const f = setup();
    const a = app(f);
    a.get('/data/partial', (c) => c.json({ partial: true }, 200, { [CHARGE_HEADER]: '0' }));
    a.get('/data/half', (c) => c.json({ half: true }, 200, { [CHARGE_HEADER]: (CCD / 2n).toString() }));
    a.get('/data/greedy', (c) => c.json({ greedy: true }, 200, { [CHARGE_HEADER]: (5n * CCD).toString() }));
    a.get('/data/garbled', (c) => c.json({ garbled: true }, 200, { [CHARGE_HEADER]: '-1' }));
    a.get('/data/refused', (c) => c.json({ error: 'refused' }, 400, { [CHARGE_HEADER]: CCD.toString() }));

    const partial = await call(f, a, '/data/partial');
    expect(partial.res.status).toBe(200);
    expect(partial.res.headers.has(CHARGE_HEADER)).toBe(false);
    expect(await partial.res.json()).toEqual({ partial: true });
    expect(acceptReceipt(f, partial.res).receipt).toMatchObject({ charged: 0n, chargedCumulative: 0n });
    const half = await call(f, a, '/data/half');
    expect(acceptReceipt(f, half.res).receipt.charged).toBe(CCD / 2n);
    // More than the price is the price; an unreadable value is no statement; an error stays free.
    const greedy = await call(f, a, '/data/greedy');
    expect(acceptReceipt(f, greedy.res).receipt.charged).toBe(CCD);
    const garbled = await call(f, a, '/data/garbled');
    expect(garbled.res.headers.has(CHARGE_HEADER)).toBe(false);
    expect(acceptReceipt(f, garbled.res).receipt.charged).toBe(CCD);
    const refused = await call(f, a, '/data/refused');
    expect(acceptReceipt(f, refused.res).receipt).toMatchObject({ charged: 0n, chargedCumulative: CCD / 2n + 2n * CCD });
    // A replay of the zero-charge voucher gets the stored answer and receipt, still without the header.
    const again = await a.request('/data/partial', partial.init);
    expect(again.status).toBe(200);
    expect(again.headers.has(CHARGE_HEADER)).toBe(false);
    expect(again.headers.get('PAYMENT-RESPONSE')).toBe(partial.res.headers.get('PAYMENT-RESPONSE'));
  });

  it('a custom charge sees the stated charge', async () => {
    const f = setup();
    const seen: (bigint | null)[] = [];
    const a = app(f, { charge: ({ stated, price }) => (seen.push(stated), price) });
    a.get('/data/stated', (c) => c.json({}, 200, { [CHARGE_HEADER]: '7' }));
    acceptReceipt(f, (await call(f, a, '/data/stated')).res);
    acceptReceipt(f, (await call(f, a, '/data/x')).res);
    expect(seen).toEqual([7n, null]);
  });

  it('names the resource URL the caller gives in the 402 (the public one behind a proxy)', async () => {
    const f = setup();
    const a = app(f, { offer: { payTo: PAY_TO, termsUrl: 'https://seller/terms', resourceUrl: (c) => `https://api.seller.example${new URL(c.req.url).pathname}${new URL(c.req.url).search}` } });
    const res = await a.request('http://gate.internal:8403/data/x?limit=1');
    expect(res.status).toBe(402);
    expect(decodeHeader(res.headers.get('PAYMENT-REQUIRED'))['resource']).toEqual({ url: 'https://api.seller.example/data/x?limit=1' });
  });

  it('replaces an over-limit response with a 502 charged 0', async () => {
    const f = setup();
    const a = app(f, { maxResponseBytes: 1000 });
    const { res } = await call(f, a, '/data/big');
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: 'response_too_large' });
    const { receipt } = acceptReceipt(f, res);
    expect(receipt.charged).toBe(0n);
    expect(toHex(receipt.responseHash)).toBe(toHex(responseHash(text)));
  });

  it('hashes a streamed response chunk by chunk and hands the hash to the engine', async () => {
    const f = setup();
    const hashes: (Uint8Array | undefined)[] = [];
    const complete = f.engine.complete.bind(f.engine);
    f.engine.complete = async (ticket, outcome) => {
      hashes.push(outcome.responseHash);
      return complete(ticket, outcome);
    };
    const a = app(f);
    const chunks = ['{"part":1,', '"part2":"', 'x'.repeat(5000), '"}'];
    a.get('/data/stream', () => {
      let i = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = chunks[i++];
          if (next === undefined) controller.close();
          else controller.enqueue(utf8(next));
        },
      });
      return new Response(stream, { headers: { 'content-type': 'application/json' } });
    });
    const { res } = await call(f, a, '/data/stream');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toBe(chunks.join(''));
    const { receipt } = acceptReceipt(f, res);
    expect(toHex(receipt.responseHash)).toBe(toHex(responseHash(body)));
    expect(hashes).toHaveLength(1);
    expect(toHex(hashes[0] ?? new Uint8Array())).toBe(toHex(responseHash(body)));
  });

  it('stops reading an endless response at maxResponseBytes and answers 502 charged 0', async () => {
    const f = setup();
    const a = app(f, { maxResponseBytes: 10_000 });
    let pulled = 0;
    let cancelled = false;
    a.get('/data/endless', () => {
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(1024));
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream);
    });
    const { res } = await call(f, a, '/data/endless');
    expect(res.status).toBe(502);
    expect(acceptReceipt(f, res).receipt.charged).toBe(0n);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(20);
  });

  it('completes a call whose body fails part way as a 502 charged 0, with a receipt, and frees the lane', async () => {
    const f = setup();
    const a = app(f);
    a.get('/data/reset', () => {
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) controller.error(new Error('connection reset'));
          else controller.enqueue(utf8('{"partial":'));
          sent = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const { res, init } = await call(f, a, '/data/reset');
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: 'upstream_failed' });
    const { receipt } = acceptReceipt(f, res);
    expect(receipt).toMatchObject({ seq: 1n, charged: 0n });
    expect(toHex(receipt.responseHash)).toBe(toHex(responseHash(text)));
    expect(await f.store.pendingCalls(f.tabId)).toHaveLength(0);
    // The same voucher replays the stored answer; the next voucher on the lane is served at once.
    const replay = await a.request('/data/reset', init);
    expect(replay.status).toBe(502);
    expect(replay.headers.get('PAYMENT-RESPONSE')).toBe(res.headers.get('PAYMENT-RESPONSE'));
    const next = await call(f, a, '/data/x');
    expect(next.res.status).toBe(200);
    expect(acceptReceipt(f, next.res).receipt).toMatchObject({ seq: 2n, charged: CCD });
  });

  it('tells onReceipt about each receipt it signs, never about a replay, and ignores a callback that throws', async () => {
    const f = setup();
    const seen: bigint[] = [];
    const a = app(f, { onReceipt: (r) => seen.push(r.charged) });
    const first = await call(f, a, '/data/x');
    acceptReceipt(f, first.res);
    expect((await a.request('/data/x', first.init)).status).toBe(200);
    acceptReceipt(f, (await call(f, a, '/data/missing')).res);
    expect(seen).toEqual([CCD, 0n]);
    const throwing = app(f, {
      onReceipt: () => {
        throw new Error('metrics down');
      },
    });
    const next = await call(f, throwing, '/data/x');
    expect(next.res.status).toBe(200);
    expect(acceptReceipt(f, next.res).receipt.charged).toBe(CCD);
  });

  it('sends a corrective 402: all lanes in the body, the voucher lane in PAYMENT-REQUIRED', async () => {
    const f = setup();
    const a = app(f);
    await call(f, a, '/data/x', { lane: 0 }).then(({ res }) => acceptReceipt(f, res));
    await call(f, a, '/data/x', { lane: 1 }).then(({ res }) => acceptReceipt(f, res));
    f.buyer.lanes.delete(1); // the buyer lost lane 1
    f.clock.advance(1000n); // a new seq-1 voucher (an identical one would just be replayed)
    const { res } = await call(f, a, '/data/x', { lane: 1 });
    expect(res.status).toBe(402);
    const body = (await res.json()) as { error: string; lanes: { lane: number; receipt: string; sig: string }[] };
    expect(body.error).toBe('lane_out_of_sync');
    expect(body.lanes.map((l) => l.lane)).toEqual([0, 1]);
    const pr = decodeHeader(res.headers.get('PAYMENT-REQUIRED'));
    expect(pr['error']).toBe('lane_out_of_sync');
    const corrective = (pr['extensions'] as Record<string, { corrective: { tabId: string; lanes: { lane: number; receipt: string; sig: string }[] } }>)['ccd-tab/v1']!.corrective;
    expect(corrective.tabId).toBe('7');
    expect(corrective.lanes.map((l) => l.lane)).toEqual([1]);
    const snap = decodeReceiptV1(fromHex(corrective.lanes[0]!.receipt));
    expect(ReceiptV1Codec.verify(snap, fromHex(corrective.lanes[0]!.sig), SELLER_PUB)).toBe(true);
    // Resync from the snapshot and continue.
    f.buyer.accept(fromHex(corrective.lanes[0]!.receipt), fromHex(corrective.lanes[0]!.sig));
    expect((await call(f, a, '/data/x', { lane: 1 })).res.status).toBe(200);
  });

  it('refuses a NoGo tab with 403 and the reason', async () => {
    const f = setup();
    f.bureau.noGo.set(f.tabId, 'OwnerDefaulted');
    const { res } = await call(f, app(f), '/data/x');
    expect(res.status).toBe(403);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeNull();
    expect(await res.json()).toMatchObject({ error: 'owner_defaulted', reason: 'OwnerDefaulted', reasonCode: 4 });
  });

  it('refuses malformed headers (400), other schemes and networks (402) and oversized bodies (413)', async () => {
    const f = setup();
    const a = app(f, { maxRequestBytes: 16 });
    expect((await a.request('/data/x', { headers: { 'PAYMENT-SIGNATURE': 'garbage!' } })).status).toBe(400);
    const { payment } = f.buyer.voucher({ path: '/data/x' });
    const exact = await a.request('/data/x', { headers: { 'PAYMENT-SIGNATURE': f.buyer.header(payment, 'exact') } });
    expect([exact.status, ((await exact.json()) as { error: string }).error]).toEqual([402, 'unsupported_scheme']);
    const net = await a.request('/data/x', { headers: { 'PAYMENT-SIGNATURE': f.buyer.header(payment, 'batch-settlement', 'ccd:9dd9ca4d19e9393877d2c44b70f89acb') } });
    expect([net.status, ((await net.json()) as { error: string }).error]).toEqual([402, 'wrong_network']);
    const big = f.buyer.voucher({ method: 'POST', path: '/data/echo', body: 'x'.repeat(17) });
    const tooLarge = await a.request('/data/echo', { method: 'POST', body: 'x'.repeat(17), headers: { 'PAYMENT-SIGNATURE': f.buyer.header(big.payment) } });
    expect(tooLarge.status).toBe(413);
    const declared = await a.request('/data/echo', {
      method: 'POST',
      body: 'x',
      headers: { 'PAYMENT-SIGNATURE': f.buyer.header(big.payment), 'content-length': '999999' },
    });
    expect(declared.status).toBe(413);
  });

  it("passes unpaid and other-scheme requests on with unpaid: 'next'", async () => {
    const f = setup();
    const a = app(f, { unpaid: 'next' });
    const free = await a.request('/data/free');
    expect([free.status, await free.text()]).toEqual([200, 'free']);
    const { payment } = f.buyer.voucher({ path: '/data/free' });
    const exact = await a.request('/data/free', { headers: { 'PAYMENT-SIGNATURE': f.buyer.header(payment, 'exact') } });
    expect(exact.status).toBe(200);
    expect(exact.headers.get('PAYMENT-RESPONSE')).toBeNull();
  });

  it('answers 500 price_unavailable when the price cannot be computed', async () => {
    const f = setup();
    const a = app(f, {
      price: () => {
        throw new Error('no quote');
      },
    });
    const res = await a.request('/data/x');
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: 'price_unavailable' });
  });
});

describe('close and status routes', () => {
  it('POST /tab/:id/close answers { ack, sig } for a matching close and 409 with a snapshot otherwise', async () => {
    const f = setup({ now: T0 + 60_000n });
    const a = app(f);
    acceptReceipt(f, (await call(f, a, '/data/x')).res);
    const c = f.buyer.closeFromMemory(0, f.clock.now);
    const ok = await a.request('/tab/7/close', { method: 'POST', body: JSON.stringify({ close: toHex(c.bytes), sig: toHex(c.sig) }) });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { ack: string; sig: string };
    expect(decodeCloseAckV1(fromHex(okBody.ack)).issuedAt).toBe(f.clock.now);

    const bad = f.buyer.close(0, [], 0n, f.clock.now);
    const res = await a.request('/tab/7/close', { method: 'POST', body: JSON.stringify({ close: toHex(bad.bytes), sig: toHex(bad.sig) }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'close_mismatch', cycle: 0, mismatches: [{ lane: 0, field: 'omitted_lane' }], lanes: [{ lane: 0, seq: '1' }] });

    expect((await a.request('/tab/7/close', { method: 'POST', body: 'not json' })).status).toBe(400);
    expect((await a.request('/tab/x/close', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await a.request('/tab/7/close', { method: 'POST', body: 'x'.repeat(9000) })).status).toBe(413);
  });

  it('GET /tab/:id reports the tab in decimal strings to its buyer', async () => {
    const f = setup({ now: T0 + 60_000n });
    const a = app(f);
    acceptReceipt(f, (await call(f, a, '/data/x')).res);
    f.clock.now = T0 + HOUR + 60_000n;
    const res = await a.request('/tab/7', { headers: { [TAB_AUTH_HEADER]: statusAuth(f.clock.now) } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      tabId: '7',
      status: 'Active',
      currentCycle: '1',
      receiptedTotal: '1000000',
      settledTotal: '0',
      outstanding: '1000000',
      settlementDue: { cycle: '0', amount: '1000000' },
      pastDue: null,
    });
    expect((await a.request('/tab/99', { headers: { [TAB_AUTH_HEADER]: statusAuth(f.clock.now, 99n) } })).status).toBe(404);
  });

  it('GET /tab/:id?cycle=n answers the lanes as of the end of cycle n, each with the voucher it answers', async () => {
    const f = setup({ now: T0 + 60_000n });
    const a = app(f);
    const first = (await call(f, a, '/data/x')).payment;
    acceptReceipt(f, (await call(f, a, '/data/x', { lane: 1 })).res);
    f.clock.now = T0 + HOUR + 60_000n;
    acceptReceipt(f, (await call(f, a, '/data/x', { lane: 1 })).res);
    const auth = { [TAB_AUTH_HEADER]: statusAuth(f.clock.now) };
    type Lanes = { lanes: { lane: number; seq: string; receipt: string; voucher?: string; voucherSig?: string }[]; cycle?: string };
    // Without the query: each lane's last receipt, with its voucher.
    const now = (await (await a.request('/tab/7', { headers: auth })).json()) as Lanes;
    expect(now.cycle).toBeUndefined();
    expect(now.lanes.map((l) => [l.lane, l.seq])).toEqual([
      [0, '1'],
      [1, '2'],
    ]);
    // As of the end of cycle 0: lane 1 stands at its receipt 1, and the body says which cycle it is.
    const res = await a.request('/tab/7?cycle=0', { headers: auth });
    expect(res.status).toBe(200);
    const end0 = (await res.json()) as Lanes;
    expect(end0.cycle).toBe('0');
    expect(end0.lanes.map((l) => [l.lane, l.seq])).toEqual([
      [0, '1'],
      [1, '1'],
    ]);
    // Every receipt comes with the buyer-signed voucher it answers.
    const lane0 = end0.lanes[0]!;
    expect(lane0.voucher).toBe(toHex(first.voucherBytes));
    expect(lane0.voucherSig).toBe(toHex(first.sig));
    expect(toHex(decodeReceiptV1(fromHex(lane0.receipt)).voucherHash)).toBe(toHex(sha256(fromHex(lane0.voucher!))));
    // A cycle that is not a u32 decimal is refused.
    for (const bad of ['x', '-1', '01', '4294967296']) {
      expect((await a.request(`/tab/7?cycle=${bad}`, { headers: auth })).status).toBe(400);
    }
    // The query does not let anyone else read the tab.
    expect((await a.request('/tab/7?cycle=0')).status).toBe(401);
  });

  it('GET /tab/:id?cycle=n answers a cycle that ends after every voucher with the latest lanes, also on a tab with year-long cycles', async () => {
    // 2^32 cycles of 366 days end past what the store can take as an instant: it used to be a 500.
    const f = setup({ now: T0 + 60_000n, tab: { cycleMs: 366n * 24n * HOUR } });
    const a = app(f);
    acceptReceipt(f, (await call(f, a, '/data/x')).res);
    const auth = { [TAB_AUTH_HEADER]: statusAuth(f.clock.now) };
    for (const n of ['0', '1', '4294967295']) {
      const res = await a.request(`/tab/7?cycle=${n}`, { headers: auth });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { cycle: string; lanes: { lane: number; seq: string; voucher?: string }[] };
      expect(body.cycle).toBe(n);
      expect(body.lanes.map((l) => [l.lane, l.seq, l.voucher !== undefined])).toEqual([[0, '1', true]]);
    }
  });

  it('GET /tab/:id answers 401 without a fresh request signed by the line key, and leaks nothing', async () => {
    const f = setup({ now: T0 + 60_000n });
    const a = app(f);
    acceptReceipt(f, (await call(f, a, '/data/x')).res);
    const refused = async (headers: Record<string, string>) => {
      const res = await a.request('/tab/7', { headers });
      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ error: 'unauthorized' });
      for (const field of ['lanes', 'receiptedTotal', 'outstanding', 'pastDue', 'settlementDue']) expect(body).not.toHaveProperty(field);
    };
    await refused({});
    await refused({ [TAB_AUTH_HEADER]: 'garbage' });
    // Signed by another key, for another tab, stale, or from the future.
    await refused({ [TAB_AUTH_HEADER]: statusAuth(f.clock.now, 7n, OTHER_SEED) });
    await refused({ [TAB_AUTH_HEADER]: statusAuth(f.clock.now, 8n) });
    await refused({ [TAB_AUTH_HEADER]: statusAuth(f.clock.now - 61_000n) });
    await refused({ [TAB_AUTH_HEADER]: statusAuth(f.clock.now + 61_000n) });
    // Unauthenticated callers cannot probe for tabs either.
    expect((await a.request('/tab/99')).status).toBe(401);
    expect((await a.request('/tab/7', { headers: { [TAB_AUTH_HEADER]: statusAuth(f.clock.now) } })).status).toBe(200);
  });
});

/** A CCD-TAB-AUTH value: a TabStatusRequestV1 for `tabId` at `at`, signed by `seed` (the buyer's line key by default). */
function statusAuth(at: bigint, tabId = 7n, seed: Uint8Array = BUYER_SEED): string {
  const bytes = encodeTabStatusRequestV1({ genesis: GENESIS, bureau: BUREAU, tabId, issuedAt: at });
  return encodeTabAuthHeader(bytes, ed25519Sign(bytes, seed));
}
