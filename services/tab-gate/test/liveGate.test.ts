/**
 * `buildLiveGate` (src/main.ts) keeps the x402 exact payments' delivery state in the SQLite file at
 * STORE_PATH, so a gate restarted on the same file refuses a payment it delivered before, without
 * asking the facilitator or the upstream. exact-restart.test.ts tests the store and app.test.ts a
 * gate handed a store; this tests the live wiring. The node, the bureau and the network are fakes:
 * nothing here leaves the process.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SellerView } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config.js';
import { buildLiveGate } from '../src/main.js';
import { IdempotentFacilitator } from './exactFacilitator.js';
import { EXACT_PRICE, exactHeader, PAY_TO, SELLER_TOKEN } from './helpers.js';

vi.mock('@opentab/registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@opentab/registry')>()),
  createTestnetGrpcClient: () => ({}),
  assertTestnet: async () => undefined,
}));

vi.mock('@opentab/seller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@opentab/seller')>()),
  // The seller is registered; nothing else of the bureau is read by an exact payment.
  GrpcBureauReader: class {
    async sellerOf(): Promise<SellerView> {
      return { wallet: new Uint8Array(32).fill(7) } as unknown as SellerView;
    }
  },
  FinalizedBlockWatcher: class {},
}));

const FACILITATOR = 'http://facilitator.test';
const UPSTREAM = 'http://upstream.test';

let dir: string;
let fac: IdempotentFacilitator;
let upstreamCalls: number;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'tab-gate-live-'));
  fac = new IdempotentFacilitator();
  upstreamCalls = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${FACILITATOR}/supported`) return Response.json({ kinds: [{ extra: { feePayer: PAY_TO } }] });
    if (url.startsWith(FACILITATOR)) return fac.offer.fetch(url.replace(FACILITATOR, 'https://fac.example'), init);
    if (url.startsWith(UPSTREAM)) {
      upstreamCalls += 1;
      return new Response('quote');
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('buildLiveGate', () => {
  it('keeps the exact delivery state in the STORE_PATH file, so a restarted gate refuses a delivered payment', async () => {
    const env = loadEnv({
      PUBLIC_URL: 'https://api.seller.example',
      UPSTREAM_URL: UPSTREAM,
      SELLER_TOKEN: SELLER_TOKEN.toString(),
      BUREAU: '<5150,0>',
      PRICES: '{"GET /v1/quote": "1000"}',
      FACILITATOR_URL: FACILITATOR,
      KEYD_SOCKET: path.join(dir, 'keyd.sock'),
      STORE_PATH: path.join(dir, 'tab-gate.sqlite'),
      PAY_TO,
      EXACT_PRICE_MICROCCD: EXACT_PRICE,
    });
    const log = (): void => undefined;
    const pay = { headers: { 'PAYMENT-SIGNATURE': exactHeader({ marker: 'live-restart' }) } };

    const first = await buildLiveGate(env, log);
    try {
      const served = await first.gate.app.request('/v1/quote', pay);
      expect(served.status).toBe(200);
      expect(await served.text()).toBe('quote');
    } finally {
      first.close();
    }
    expect(fac.posted).toEqual(['/verify', '/settle']);

    const restarted = await buildLiveGate(env, log);
    try {
      const replay = await restarted.gate.app.request('/v1/quote', pay);
      expect(replay.status).toBe(402);
      expect(await replay.json()).toMatchObject({ error: 'exact_payment_refused', message: 'payment_already_used' });
    } finally {
      restarted.close();
    }
    // Refused from the file: no new facilitator request, no second upstream call, one transfer.
    expect(fac.posted).toEqual(['/verify', '/settle']);
    expect(upstreamCalls).toBe(1);
    expect(fac.transfers).toBe(1);
  });
});
