import type { HandshakeChain } from '@opentab/handshake';
import type { LocalSigners } from '@opentab/keyd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientError, OpenTabClient } from '../src/index.js';
import { BUREAU, Clock, FakeChain, FakeFacilitator, FakeSeller, GENESIS, LINE_ID, NETWORK, ORIGIN, PRICE, signers, TAB_ID, testWallet } from './helpers.js';

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const noChain = {} as HandshakeChain;
const code = (c: string) => (e: unknown) => e instanceof ClientError && e.code === c;

let clock: Clock;
let s: LocalSigners;
let chain: FakeChain;

beforeEach(async () => {
  clock = new Clock();
  chain = new FakeChain();
  s = await signers(clock);
});

afterEach(async () => {
  await s.keyring.close();
});

function client(fetchImpl: typeof fetch): OpenTabClient {
  return new OpenTabClient({
    genesis: GENESIS,
    bureau: BUREAU,
    buyerToken: 5n,
    lineId: LINE_ID,
    signer: s.buyer,
    wallet: testWallet('buyer wallet'),
    chain,
    facilitator: new FakeFacilitator(),
    handshakeChain: noChain,
    fetch: fetchImpl,
    now: clock.now,
  });
}

function offer(over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    scheme: 'batch-settlement',
    network: NETWORK,
    asset: 'CCD',
    amount: '1000',
    payTo: '3kBx2h5Y2veb4hZgAJWPrr8RyQESKm5TjzF3ti1QQ4VSYLwK1G',
    maxTimeoutSeconds: 60,
    extra: { binding: 'ccd-tab/v1', bureau: { index: '4242', subindex: '0' }, sellerToken: '77', termsUrl: `${ORIGIN}/terms`, maxPricePerCall: '1000', ...extra },
    ...over,
  };
}

const answer402 = (accepts: unknown[]): typeof fetch => async () =>
  new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': b64({ x402Version: 2, accepts }) } });

describe('discover', () => {
  it('reads the ccd-tab/v1 offer of a 402', async () => {
    const found = await client(answer402([offer()])).discover(`${ORIGIN}/v1/a`);
    expect(found).toMatchObject({ sellerToken: 77n, maxPricePerCall: PRICE, bureau: BUREAU });
  });

  it('refuses answers without a tab offer, on another network or bureau', async () => {
    await expect(client(async () => new Response('ok')).discover(`${ORIGIN}/v1/a`)).rejects.toSatisfy(code('no_tab_offer'));
    await expect(client(answer402([{ ...offer(), scheme: 'exact' }])).discover(`${ORIGIN}/v1/a`)).rejects.toSatisfy(code('no_tab_offer'));
    await expect(client(answer402([offer({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' })])).discover(`${ORIGIN}/v1/a`)).rejects.toSatisfy(code('wrong_network'));
    await expect(client(answer402([offer({}, { bureau: { index: '1', subindex: '0' } })])).discover(`${ORIGIN}/v1/a`)).rejects.toSatisfy(code('wrong_bureau'));
  });
});

describe('openTab', () => {
  it('needs the seller terms document before it handshakes', async () => {
    const c = client(async () => new Response('missing', { status: 404 }));
    await expect(
      c.openTab({ url: ORIGIN, sellerToken: 77n, limit: 1n, cycleMs: 60_000n, maxLanes: 1, maxPricePerCall: PRICE }),
    ).rejects.toSatisfy(code('terms_unavailable'));
  });

  it('hands the seller card and badge checks to the handshake', async () => {
    const seen: string[] = [];
    // Every chain read fails: the handshake fails closed, after starting its reads together.
    const down = new Proxy({}, { get: () => async () => Promise.reject(new Error('node down')) }) as HandshakeChain;
    const c = new OpenTabClient({
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: 5n,
      lineId: LINE_ID,
      signer: s.buyer,
      wallet: testWallet('buyer wallet'),
      chain,
      facilitator: new FakeFacilitator(),
      handshakeChain: down,
      cards: { verifiedCard: async (tokenId) => (seen.push(`card ${tokenId}`), null) },
      badges: { verifyBadge: async (tokenId) => (seen.push(`badge ${tokenId}`), { valid: true, issues: [] }) },
      fetch: async () => new Response('{"terms":"test"}', { status: 200, headers: { 'content-type': 'application/json' } }),
      now: clock.now,
    });
    await expect(
      c.openTab({ url: ORIGIN, sellerToken: 77n, limit: 1n, cycleMs: 60_000n, maxLanes: 1, maxPricePerCall: PRICE }),
    ).rejects.toMatchObject({ name: 'HandshakeError', code: 'chain_unavailable' });
    expect(seen.sort()).toEqual(['badge 77', 'card 77']);
  });
});

describe('attach', () => {
  it('resumes a tab from the chain and the seller lane snapshot', async () => {
    const seller = new FakeSeller(clock);
    const first = await client(seller.fetch).attach(TAB_ID, { url: ORIGIN, maxPricePerCall: PRICE });
    await Promise.all([1, 2, 3].map(() => first.fetch(`${ORIGIN}/v1/a`)));
    const resumed = await client(seller.fetch).attach(TAB_ID, { url: `${ORIGIN}/anything`, maxPricePerCall: PRICE });
    expect(resumed.status().receiptedTotal).toBe(3n * PRICE);
    expect((await resumed.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
  });

  it('refuses an unknown tab and a tab of another line', async () => {
    const seller = new FakeSeller(clock);
    await expect(client(seller.fetch).attach(99n, { url: ORIGIN, maxPricePerCall: PRICE })).rejects.toSatisfy(code('unknown_tab'));
    chain.tab = { ...chain.tab, lineId: 77n };
    await expect(client(seller.fetch).attach(TAB_ID, { url: ORIGIN, maxPricePerCall: PRICE })).rejects.toSatisfy(code('wrong_line'));
  });
});
