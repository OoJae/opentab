/**
 * Interop with the real tab-gate (services/tab-gate over @opentab/seller): an `x402Client` with
 * this binding's client scheme pays it, and the wire examples of
 * spec/scheme_batch_settlement_concordium.md are checked against what tab-gate, @opentab/client
 * and the x402 SDK path actually exchange.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodePaymentSignature, SponsoredSender, signSponsoredUpdate, Tab } from '@opentab/client';
import { type CloseVoucherV1, CloseVoucherV1Codec, encodeSettleTabParams, encodeVoucherV1, requestHash, type VoucherV1, VoucherV1Codec, zeroHash } from '@opentab/codec';
import { SqliteSellerStore } from '@opentab/seller';
import { createTabGate, parsePrices, type TabGate, type TabGateDeps } from '@opentab/tab-gate';
import { x402Client } from '@x402/core/client';
import type { PaymentRequired } from '@x402/core/types';
import { wrapFetchWithPayment } from '@x402/fetch';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BatchSettlementConcordiumClientScheme, localFacilitatorClient, x402Redeemer } from '../src/index.js';
import {
  BUREAU,
  BUYER_SEED,
  BUYER_WALLET,
  decodeHeader,
  GENESIS,
  makeBuyer,
  makeWorld,
  NETWORK,
  ORIGIN,
  PRICE,
  SELLER_TOKEN,
  SELLER_WALLET,
  SPONSOR,
  TAB_ID,
  type World,
} from './world.js';

let w: World;
let gate: TabGate;
let store: SqliteSellerStore;
let gateFetch: typeof fetch;
const seen: Request[] = [];

beforeEach(async () => {
  w = await makeWorld();
  store = new SqliteSellerStore(':memory:');
  seen.length = 0;
  gate = createTabGate({
    config: {
      genesis: GENESIS,
      bureau: BUREAU,
      sellerToken: SELLER_TOKEN,
      publicUrl: ORIGIN,
      payTo: SELLER_WALLET.address,
      upstream: new URL('https://upstream.internal'),
      prices: parsePrices(`{"GET /v1/quote": "${PRICE}"}`),
      mode: 'full',
    },
    signer: w.signers.seller,
    bureau: w.bureau,
    store,
    relay: { relay: async () => ({ txHash: 'a'.repeat(64), blockHash: 'b'.repeat(64) }) },
    handshakeChain: {} as TabGateDeps['handshakeChain'],
    fetch: async () => new Response('{"quote":42}', { status: 200, headers: { 'content-type': 'application/json' } }),
    clock: () => BigInt(w.clock.now()),
    cacheNow: w.clock.now,
    exact: { priceMicroCcd: 50_000n, feePayer: SPONSOR.address, facilitatorUrl: 'https://facilitator.example', fetch: async () => new Response('{}') },
  });
  gateFetch = async (input, init) => {
    const req = new Request(input, init);
    seen.push(req.clone());
    return gate.app.fetch(req);
  };
});

afterEach(async () => {
  store.close();
  await w.close();
});

function buyerOf(fetchFn: typeof fetch) {
  const chain = w.bureau.clientChain();
  const tab = new Tab({
    tabId: TAB_ID,
    view: w.bureau.tabs.get(TAB_ID)!,
    genesis: GENESIS,
    bureau: BUREAU,
    network: NETWORK,
    origin: ORIGIN,
    signer: w.signers.buyer,
    wallet: BUYER_WALLET.signer,
    chain,
    sender: new SponsoredSender({ chain, facilitator: { supported: async () => { throw new Error('unused'); }, submit: async () => { throw new Error('unused'); }, redeem: async () => { throw new Error('unused'); } }, bureau: BUREAU, now: w.clock.now }),
    fetch: fetchFn,
    now: w.clock.now,
    maxPricePerCall: PRICE,
  });
  const scheme = new BatchSettlementConcordiumClientScheme({ genesis: GENESIS, bureau: BUREAU, signer: w.signers.buyer, now: w.clock.now });
  scheme.addTab(tab, { origin: ORIGIN });
  const client = new x402Client().register(NETWORK, scheme).setSpendControls({ allowedAssets: [{ network: NETWORK, asset: 'CCD', maxAmountPerPayment: '100000' }] });
  return { tab, scheme, pay: scheme.bindFetch(wrapFetchWithPayment(fetchFn, client)) };
}

describe('x402 client scheme against tab-gate', () => {
  it('pays tab-gate with vouchers: tab-gate reads the x402 v2 form, the scheme reads tab-gate receipts', async () => {
    const { scheme, tab, pay } = buyerOf(gateFetch);
    for (let i = 0; i < 3; i++) {
      const res = await pay(`${ORIGIN}/v1/quote?i=${i}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ quote: 42 });
      expect(Object.keys(decodeHeader(res.headers.get('PAYMENT-RESPONSE')))).toEqual(['commitmentId', 'charged', 'receipt', 'sig']);
    }
    expect(scheme.status(TAB_ID)).toMatchObject({ calls: 3, receiptedTotal: 3n * PRICE });
    expect((await gate.engine.tabStatus(TAB_ID))?.receiptedTotal).toBe(3n * PRICE);
    // @opentab/client's own Tab and the scheme agree on the lanes after a resync from tab-gate.
    await scheme.resync(TAB_ID);
    expect(tab.status().receiptedTotal).toBe(3n * PRICE);
  });
});

/** `<…>` in a spec example is a placeholder for any string (possibly empty). */
function conforms(spec: unknown, real: unknown, path = '$'): string[] {
  if (typeof spec === 'string' && spec.includes('<')) {
    const re = new RegExp(`^${spec.split(/<[^>]*>/).map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`);
    return typeof real === 'string' && re.test(real) ? [] : [`${path}: ${JSON.stringify(real)} does not match ${JSON.stringify(spec)}`];
  }
  if (Array.isArray(spec)) {
    if (!Array.isArray(real) || real.length !== spec.length) return [`${path}: expected an array of ${spec.length}`];
    return spec.flatMap((s, i) => conforms(s, real[i], `${path}[${i}]`));
  }
  if (spec !== null && typeof spec === 'object') {
    if (real === null || typeof real !== 'object' || Array.isArray(real)) return [`${path}: expected an object`];
    const sk = Object.keys(spec);
    const rk = Object.keys(real);
    if (sk.join(',') !== rk.join(',')) return [`${path}: keys ${rk.join(',')} are not ${sk.join(',')}`];
    return sk.flatMap((k) => conforms((spec as Record<string, unknown>)[k], (real as Record<string, unknown>)[k], `${path}.${k}`));
  }
  return Object.is(spec, real) ? [] : [`${path}: ${JSON.stringify(real)} is not ${JSON.stringify(spec)}`];
}

/** Lane entries may carry `voucher` and `voucherSig`, which the spec lets clients ignore. */
function withoutVoucherFields<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (k, v) => (k === 'voucher' || k === 'voucherSig' ? undefined : v))) as T;
}

describe('spec/scheme_batch_settlement_concordium.md wire examples', () => {
  it('match what tab-gate, @opentab/client, the x402 SDK path and the facilitator exchange', async () => {
    const spec = readFileSync(fileURLToPath(new URL('../../../spec/scheme_batch_settlement_concordium.md', import.meta.url)), 'utf8');
    const examples = new Map<string, unknown>();
    for (const m of spec.matchAll(/<!-- wire: ([a-z0-9-]+) -->\s*```json\n([\s\S]*?)```/g)) examples.set(m[1] as string, JSON.parse(m[2] as string));
    const real = new Map<string, unknown>();

    // tab-gate: the unpaid 402, a paid call from an x402Client, and a corrective 402.
    const unpaid = await gateFetch(`${ORIGIN}/v1/quote`);
    real.set('tab-gate-payment-required', decodeHeader(unpaid.headers.get('PAYMENT-REQUIRED')));
    real.set('tab-gate-402-body', await unpaid.json());
    const { pay } = buyerOf(gateFetch);
    const paid = await pay(`${ORIGIN}/v1/quote?i=1`);
    real.set('tab-gate-payment-response', decodeHeader(paid.headers.get('PAYMENT-RESPONSE')));
    real.set('x402-payment-signature', decodeHeader(seen.find((r) => r.headers.has('PAYMENT-SIGNATURE'))!.headers.get('PAYMENT-SIGNATURE')));
    const v: VoucherV1 = {
      genesis: GENESIS,
      bureau: BUREAU,
      tabId: TAB_ID,
      lane: 0,
      seq: 9n,
      ackedCumulative: PRICE,
      maxPrice: PRICE,
      requestHash: requestHash('GET', '/v1/quote'),
      prevReceiptHash: zeroHash(),
      issuedAt: BigInt(w.clock.now()),
    };
    const compact = encodePaymentSignature(NETWORK, TAB_ID, 0, encodeVoucherV1(v), VoucherV1Codec.sign(v, BUYER_SEED));
    real.set('compact-payment-signature', decodeHeader(compact));
    const corrective = await gateFetch(`${ORIGIN}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': compact } });
    expect(corrective.status).toBe(402);
    real.set('tab-gate-corrective-extensions', withoutVoucherFields(decodeHeader(corrective.headers.get('PAYMENT-REQUIRED'))['extensions']));

    // The x402 SDK resource server (x402ResourceServer + this package's server scheme), with its own keyd.
    const sdk = await makeWorld();
    try {
      await sdkExamples(sdk, compact, real);
    } finally {
      await sdk.close();
    }

    // The facilitator: /supported and a redemption through x402Redeemer.
    real.set('facilitator-supported-kind', w.facilitator.getSupported().kinds[0]);
    const close: CloseVoucherV1 = { genesis: GENESIS, bureau: BUREAU, tabId: TAB_ID, cycle: 0, lanes: [{ lane: 0, seq: 1n, chargedCumulative: PRICE, lastReceiptHash: zeroHash() }], total: PRICE, issuedAt: BigInt(w.clock.now()) };
    const transaction = await signSponsoredUpdate({
      sender: BUYER_WALLET.signer,
      sponsor: SPONSOR.address,
      bureau: BUREAU,
      entrypoint: 'settleTab',
      parameter: encodeSettleTabParams({ close, buyerSig: CloseVoucherV1Codec.sign(close, BUYER_SEED), ackSig: null }),
      amount: PRICE,
      executionEnergy: 3_600n,
      nonce: 7n,
      expiry: BigInt(Math.floor(w.clock.now() / 1000) + 300),
    });
    const local = localFacilitatorClient(w.facilitator);
    const redeemer = x402Redeemer({
      facilitator: {
        settle: async (payload, requirements) => {
          real.set('redeem-payment-payload', payload);
          const res = await local.settle(payload, requirements);
          real.set('redeem-settle-response', res);
          return res;
        },
      },
      network: NETWORK,
      bureau: BUREAU,
      chain: w.bureau.clientChain(),
    });
    expect(await redeemer.redeem(TAB_ID, transaction)).toMatchObject({ amount: PRICE });

    expect([...examples.keys()].sort()).toEqual([...real.keys()].sort());
    for (const [name, example] of examples) {
      expect(conforms(example, real.get(name)), name).toEqual([]);
    }
  });
});

async function sdkExamples(sdk: World, compact: string, real: Map<string, unknown>): Promise<void> {
  const unpaid = await sdk.sellerFetch(`${ORIGIN}/v1/quote`);
  const offer = decodeHeader(unpaid.headers.get('PAYMENT-REQUIRED')) as unknown as PaymentRequired;
  real.set('x402-payment-required', offer);
  const paid = await makeBuyer(sdk).pay(`${ORIGIN}/v1/quote?i=1`);
  real.set('x402-payment-response', decodeHeader(paid.headers.get('PAYMENT-RESPONSE')));
  const header = Buffer.from(JSON.stringify({ x402Version: 2, payload: decodeHeader(compact)['payload'], resource: offer.resource, accepted: offer.accepts[0] })).toString('base64');
  const corrective = await sdk.sellerFetch(`${ORIGIN}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': header } });
  expect(corrective.status).toBe(402);
  real.set('x402-corrective-extra', withoutVoucherFields((decodeHeader(corrective.headers.get('PAYMENT-REQUIRED')) as unknown as PaymentRequired).accepts[0]?.extra));
}
