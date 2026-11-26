import { ed25519KeyId, utf8 } from '@opentab/codec';
import type { HandshakeChain, HandshakeTransport } from '@opentab/handshake';
import type { LocalSigners } from '@opentab/keyd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientError, OpenTabClient, type OpenTabClientOptions } from '../src/index.js';
import { BUREAU, Clock, FakeChain, FakeFacilitator, FakeSeller, GENESIS, LINE_ID, lineView, NETWORK, ORIGIN, PRICE, SELLER_PUB, signers, TAB_ID, testWallet } from './helpers.js';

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

describe('openTab: the handshake binding', () => {
  const SELLER_OWNER = new Uint8Array(32).fill(7);
  const SELLER_WALLET = new Uint8Array(32).fill(8);
  const SELLER_KEY = ed25519KeyId(SELLER_PUB);
  const A2A_URL = `${ORIGIN}/a2a/v1`;

  /** A chain on which the buyer's preflight passes, so the hello is dialled. */
  const ready: HandshakeChain = {
    lineOf: async () => lineView(),
    standingOf: async () => ({ k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 }),
    sellerOf: async () => ({
      owner: SELLER_OWNER,
      wallet: SELLER_WALLET,
      idp: 0,
      createdAt: 0n,
      sessionKey: SELLER_KEY,
      policy: { maxTabLimit: 50_000_000n, minBuyerTier: 0, minBuyerK: 0, minCycleMs: 60_000n, maxCycleMs: 86_400_000n, maxNewTabsPerDay: 100, priceScheduleHash: new Uint8Array(32), admitBadgeInvalid: false },
      registeredAt: 0n,
      day: 0n,
      tabsToday: 0,
    }),
    agentOf: async (tokenId) => ({
      tokenId,
      ownerAccount: SELLER_OWNER,
      agentUri: 'https://seller.example/card.json',
      metadataHash: new Uint8Array(32),
      externalReference: null,
      agentWallet: SELLER_WALLET,
      status: 'Active',
      registeredAt: 0n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    }),
    ownerOfKey: async (key) => ({ owner: SELLER_OWNER, externalKey: key, proofScheme: 'solana-ed25519', metadata: [], status: 'Active', lastUpdated: 0n }),
    registryModulesOk: async () => true,
  };

  /** A seller card declaring `bindings` and an A2A endpoint at {@link A2A_URL}. */
  const sellerCard = (bindings?: string[]) => ({
    supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: A2A_URL }],
    capabilities: { extensions: [{ uri: 'urn:ccd-tab:v1', params: { binding: 'ccd-tab/v1', ...(bindings === undefined ? {} : { handshakeBindings: bindings }) } }] },
  });

  /**
   * Opens a tab with the transports recording where they were dialled (the seller refuses, 503), and
   * expects the open to fail with `refusal`.
   */
  async function dialled(over: Partial<OpenTabClientOptions>, refusal = 'seller_rejected'): Promise<string[]> {
    const seen: string[] = [];
    const refuse = (name: string): HandshakeTransport => ({
      post: async (url) => {
        seen.push(`${name} ${url}`);
        return { status: 503, contentType: 'application/json', body: utf8('{"error":"chain_unavailable","message":"x"}') };
      },
    });
    const c = new OpenTabClient({
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: 5n,
      lineId: LINE_ID,
      signer: s.buyer,
      wallet: testWallet('buyer wallet'),
      chain,
      facilitator: new FakeFacilitator(),
      handshakeChain: ready,
      handshakeTransport: refuse('http'),
      a2aHandshakeTransport: refuse('a2a'),
      fetch: async () => new Response('{"terms":"test"}', { status: 200, headers: { 'content-type': 'application/json' } }),
      now: clock.now,
      ...over,
    });
    await expect(c.openTab({ url: `${ORIGIN}/v1/a`, sellerToken: 77n, limit: 1_000_000n, cycleMs: 600_000n, maxLanes: 1, maxPricePerCall: PRICE })).rejects.toMatchObject({
      code: refusal,
    });
    return seen;
  }

  const cardsOf = (json: unknown, reads: string[] = []) => ({ verifiedCard: async (tokenId: bigint) => (reads.push(`card ${tokenId}`), { tokenId, json }) });

  it('dials the HTTP binding by default', async () => {
    expect(await dialled({})).toEqual([`http ${ORIGIN}/.well-known/ccd-tab/handshake`]);
    expect(await dialled({ cards: cardsOf(sellerCard()) })).toEqual([`http ${ORIGIN}/.well-known/ccd-tab/handshake`]);
    expect(await dialled({ cards: cardsOf(sellerCard(['http', 'a2a'])) })).toEqual([`http ${ORIGIN}/.well-known/ccd-tab/handshake`]);
  });

  it('dials A2A when the seller card declares it alone, reading the card and the badge once', async () => {
    const reads: string[] = [];
    const badges = { verifyBadge: async (tokenId: bigint) => (reads.push(`badge ${tokenId}`), { valid: true, issues: [] }) };
    expect(await dialled({ cards: cardsOf(sellerCard(['a2a']), reads), badges })).toEqual([`a2a ${A2A_URL}`]);
    expect(reads.sort()).toEqual(['badge 77', 'card 77']);
  });

  it('starts the handshake\'s chain reads without waiting for the seller card that picks the binding', async () => {
    const events: string[] = [];
    let release = (): void => undefined;
    const held = new Promise<void>((r) => (release = r));
    // The card answers only once the handshake has read the seller's bureau record (or after 2 s,
    // so a client that waits for the card first fails the order check instead of hanging).
    const fallback = setTimeout(release, 2000);
    const cards = {
      verifiedCard: async (tokenId: bigint) => {
        await held;
        events.push('card');
        return { tokenId, json: sellerCard(['a2a']) };
      },
    };
    const handshakeChain: HandshakeChain = {
      ...ready,
      sellerOf: async (tokenId) => {
        events.push('sellerOf');
        release();
        return ready.sellerOf(tokenId);
      },
    };
    try {
      expect(await dialled({ cards, handshakeChain })).toEqual([`a2a ${A2A_URL}`]);
    } finally {
      clearTimeout(fallback);
    }
    expect(events).toEqual(['sellerOf', 'card']);
  });

  it('reports an early badge failure from the handshake, not as an unhandled rejection', async () => {
    const badges = { verifyBadge: async (): Promise<never> => Promise.reject(new Error('card host down')) };
    const c = new OpenTabClient({
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: 5n,
      lineId: LINE_ID,
      signer: s.buyer,
      wallet: testWallet('buyer wallet'),
      chain,
      facilitator: new FakeFacilitator(),
      handshakeChain: ready,
      cards: cardsOf(sellerCard()),
      badges,
      // The terms are missing: the handshake never runs, and the early badge read must not surface.
      fetch: async () => new Response('missing', { status: 404 }),
      now: clock.now,
    });
    await expect(c.openTab({ url: ORIGIN, sellerToken: 77n, limit: 1_000_000n, cycleMs: 600_000n, maxLanes: 1, maxPricePerCall: PRICE })).rejects.toSatisfy(code('terms_unavailable'));
    const failing = new OpenTabClient({
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: 5n,
      lineId: LINE_ID,
      signer: s.buyer,
      wallet: testWallet('buyer wallet'),
      chain,
      facilitator: new FakeFacilitator(),
      handshakeChain: ready,
      cards: cardsOf(sellerCard()),
      badges,
      fetch: async () => new Response('{"terms":"test"}', { status: 200, headers: { 'content-type': 'application/json' } }),
      now: clock.now,
    });
    await expect(failing.openTab({ url: ORIGIN, sellerToken: 77n, limit: 1_000_000n, cycleMs: 600_000n, maxLanes: 1, maxPricePerCall: PRICE })).rejects.toMatchObject({
      code: 'chain_unavailable',
    });
  });

  it('dials the binding it is told to', async () => {
    expect(await dialled({ handshakeBinding: 'a2a' })).toEqual([`a2a ${A2A_URL}`]);
    expect(await dialled({ handshakeBinding: 'http', cards: cardsOf(sellerCard(['a2a'])) })).toEqual([`http ${ORIGIN}/.well-known/ccd-tab/handshake`]);
  });

  it('never dials a host the seller card alone names', async () => {
    // The card declares the seller's origin and an A2A endpoint on another host, and A2A alone.
    const other = { ...sellerCard(['a2a']), url: ORIGIN, supportedInterfaces: [{ protocolBinding: 'JSONRPC', protocolVersion: '1.0', url: 'https://a2a.seller.example/rpc' }] };
    // `auto` keeps the HTTP binding at the origin the buyer was given.
    expect(await dialled({ cards: cardsOf(other) })).toEqual([`http ${ORIGIN}/.well-known/ccd-tab/handshake`]);
    // Told to use A2A, it would dial the origin's /a2a/v1, which the card does not declare: refused
    // before any dial.
    expect(await dialled({ handshakeBinding: 'a2a', cards: cardsOf(other) }, 'url_not_in_card')).toEqual([]);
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
