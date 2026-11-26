import { ed25519KeyId, PROOF_SCHEME_SOLANA_ED25519, type SellerView, type Standing, utf8 } from '@opentab/codec';
import type { HandshakeChain, HandshakeTransport } from '@opentab/handshake';
import type { LocalSigners } from '@opentab/keyd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientError, OpenTabClient, type OpenTabClientOptions } from '../src/index.js';
import { BUREAU, Clock, FakeChain, FakeFacilitator, FakeSeller, GENESIS, LINE_ID, NETWORK, ORIGIN, PRICE, SELLER_PUB, signers, TAB_ID, T0, testWallet } from './helpers.js';

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const noChain = {} as HandshakeChain;
const code = (c: string) => (e: unknown) => e instanceof ClientError && e.code === c;
const CCD = 1_000_000n;
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
/** The owner and wallet of the seller of the fake chain's tab 9 (token 77). */
const SELLER_OWNER = new Uint8Array(32).fill(1);
const SELLER_WALLET = new Uint8Array(32).fill(2);

/** A seller record of SELLER_OWNER (any token): another seller of the owner of tab 9's seller. */
function sellerRecord(): SellerView {
  return {
    owner: SELLER_OWNER,
    wallet: SELLER_WALLET,
    idp: 0,
    createdAt: 0n,
    sessionKey: ed25519KeyId(SELLER_PUB),
    policy: { maxTabLimit: 100n * CCD, minBuyerTier: 0, minBuyerK: 0, minCycleMs: 60_000n, maxCycleMs: 86_400_000n, maxNewTabsPerDay: 10, priceScheduleHash: new Uint8Array(32), admitBadgeInvalid: false },
    registeredAt: 0n,
    day: BigInt(T0) / 86_400_000n,
    tabsToday: 0,
  };
}

/** The handshake's chain reads: the room's reads answer, every other read fails. */
const roomOnly = { sellerOf: async () => sellerRecord(), standingOf: async () => ZERO } as unknown as HandshakeChain;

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

function client(fetchImpl: typeof fetch, over: Partial<OpenTabClientOptions> = {}): OpenTabClient {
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
    ...over,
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
    const c = client(async () => new Response('missing', { status: 404 }), { handshakeChain: roomOnly });
    await expect(
      c.openTab({ url: ORIGIN, sellerToken: 77n, limit: 1n, cycleMs: 60_000n, maxLanes: 1, maxPricePerCall: PRICE }),
    ).rejects.toSatisfy(code('terms_unavailable'));
  });

  it('hands the seller card and badge checks to the handshake', async () => {
    const seen: string[] = [];
    // The room's reads answer, then every other chain read fails: the handshake fails closed, after
    // starting its reads together.
    const down = new Proxy({}, { get: (_, name) => (name in roomOnly ? roomOnly[name as keyof HandshakeChain] : async () => Promise.reject(new Error('node down'))) }) as HandshakeChain;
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

  // Seller 78 has the owner of tab 9's seller (77), whose tab holds 10 CCD of the line.
  it('refuses no_room before it contacts the seller when the room is under room for one call', async () => {
    chain.line = { ...chain.line, perSellerMax: 10n * CCD + 500n };
    let fetched = 0;
    const facilitator = new FakeFacilitator();
    const c = client(async () => (fetched++, new Response('missing', { status: 404 })), { handshakeChain: roomOnly, facilitator });
    const open = (minLimit?: bigint) =>
      c.openTab({ url: ORIGIN, sellerToken: 78n, limit: 20n * CCD, cycleMs: 600_000n, maxLanes: 1, maxPricePerCall: PRICE, ...(minLimit === undefined ? {} : { minLimit }) });
    const refused = await open().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ClientError);
    expect(refused).toMatchObject({ code: 'no_room', details: { room: '500', minLimit: String(PRICE), exposure: String(10n * CCD) } });
    expect((refused as Error).message).toContain('under the minimum 1000');
    expect((refused as Error).message).toContain('tab 9 (seller 77, same owner) 10000000');
    expect([fetched, facilitator.submitted.length, chain.dryRuns]).toEqual([0, 0, 0]);
    // A caller that accepts a smaller tab goes on to the seller (here: its terms are missing).
    await expect(open(500n)).rejects.toSatisfy(code('terms_unavailable'));
    expect(fetched).toBe(1);
  });

  it('proposes the room, not the requested limit, in its hello', async () => {
    chain.line = { ...chain.line, perSellerMax: 15n * CCD };
    const hellos: { hello: { terms: { limit: string } } }[] = [];
    const transport: HandshakeTransport = {
      post: async (_url, body) => {
        hellos.push(JSON.parse(body) as (typeof hellos)[number]);
        return { status: 503, contentType: 'application/json', body: utf8('{"error":"busy","message":"try again later"}') };
      },
    };
    const handshakeChain: HandshakeChain = {
      agentOf: async (tokenId) => ({
        tokenId,
        ownerAccount: SELLER_OWNER,
        agentUri: null,
        metadataHash: null,
        externalReference: null,
        agentWallet: SELLER_WALLET,
        status: 'Active',
        registeredAt: 0n,
        revokedAt: null,
        revocationReason: null,
        onChainMetadata: [],
      }),
      ownerOfKey: async (externalKey) => ({ owner: SELLER_OWNER, externalKey, proofScheme: PROOF_SCHEME_SOLANA_ED25519, metadata: [], status: 'Active', lastUpdated: 0n }),
      lineOf: (id) => chain.lineOf(id),
      sellerOf: async () => sellerRecord(),
      standingOf: async () => ZERO,
      registryModulesOk: async () => true,
    };
    const c = client(async () => new Response('{"terms":"test"}', { status: 200 }), { handshakeChain, handshakeTransport: transport });
    await expect(
      c.openTab({ url: ORIGIN, sellerToken: 78n, limit: 20n * CCD, cycleMs: 600_000n, maxLanes: 1, maxPricePerCall: PRICE }),
    ).rejects.toMatchObject({ name: 'HandshakeError', code: 'seller_rejected' });
    // per_seller_max 15 CCD less the owner's 10 CCD on tab 9: 5 CCD.
    expect(hellos.map((h) => h.hello.terms.limit)).toEqual([String(5n * CCD)]);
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
