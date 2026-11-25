/**
 * In-process round trip: a buyer `Tab` from @opentab/client (vouchers signed by keyd's in-process
 * LocalSigners) → Meter's public edge → the real tab-gate (seller engine, receipts, SQLite store)
 * → Meter's paid API. Only the chain is faked. Every key is TEST-ONLY, derived from public labels.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaude, silentLogger } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeMessage } from '@opentab/agent-kit/testing';
import { type ClientChain, type FacilitatorPort, SponsoredSender, Tab } from '@opentab/client';
import { contractAddress, ed25519KeyId, ed25519PublicKey, type LineView, sha256, type TabView, testnetGenesis, toHex, utf8 } from '@opentab/codec';
import type { HandshakeChain } from '@opentab/handshake';
import { createLocalSigners, KeyFileAccountSigner, type LocalSigners, parseWalletExport } from '@opentab/keyd';
import { type BureauPort, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, parsePrices, type TabGate } from '@opentab/tab-gate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ASK_ROUTE, AskService, BadgeCache, BuyerRateLimit, CCD, type ChainAgent, CHARGE_HEADER, createMeterApi, createMeterPublic, MeterService, meterCard, meterPricesJson, withFallback } from '../src/index.js';
import { type MemoryData, seeded, T0, testAccount, WALLET } from './fixtures.js';

const seed = (label: string) => sha256(utf8(`opentab meter round trip TEST-ONLY seed: ${label}`));
const BUYER_SEED = seed('buyer session key');
const SELLER_SEED = seed('seller session key');
const BUREAU = contractAddress(13064n, 0n);
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PUBLIC = 'https://meter.opentab.example';
const TAB_ID = 4n;
const LINE_ID = 2n;
const SELLER_TOKEN = 77n;
const CYCLE_MS = 600_000n;

function tabView(): TabView {
  return {
    lineId: LINE_ID,
    sellerToken: SELLER_TOKEN,
    sellerOwner: new Uint8Array(32).fill(1),
    sellerWallet: new Uint8Array(32).fill(2),
    sellerKey: ed25519PublicKey(SELLER_SEED),
    limit: 50n * CCD,
    cycleMs: CYCLE_MS,
    graceMs: 60_000n,
    settleWindowMs: 60_000n,
    maxLanes: 4,
    openedAt: BigInt(T0 - 1_000),
    lanes: Array.from({ length: 4 }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: new Uint8Array(32),
  };
}

function lineView(): LineView {
  return {
    buyerToken: 5n,
    owner: new Uint8Array(32).fill(3),
    buyerWallet: null,
    sessionKey: ed25519KeyId(ed25519PublicKey(BUYER_SEED)),
    tier: 0,
    standingKey: { kind: 'account', account: new Uint8Array(32).fill(3) },
    lineLimit: 500n * CCD,
    perSellerMax: 100n * CCD,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(T0 + 86_400_000),
    openTotal: 50n * CCD,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [TAB_ID],
    termsHash: new Uint8Array(32),
    openedAt: BigInt(T0 - 3_600_000),
  };
}

const bureau: BureauPort = {
  tabOf: async (id) => (id === TAB_ID ? tabView() : null),
  lineOf: async (id) => (id === LINE_ID ? lineView() : null),
  sellerOf: async () => null,
  checkSpend: async () => ({ go: true }),
};

/** Never reached: these calls settle nothing. */
const unused = async (): Promise<never> => {
  throw new Error('not used in this test');
};
const chain: ClientChain = { tabOf: async () => tabView(), lineOf: async () => lineView(), nextNonce: async () => 0n, dryRun: unused };
const facilitator: FacilitatorPort = { supported: unused, submit: unused, redeem: unused };

function testWallet(): KeyFileAccountSigner {
  const s = seed('buyer wallet');
  return new KeyFileAccountSigner(
    parseWalletExport({
      type: 'concordium-browser-wallet-account',
      v: 0,
      environment: 'testnet',
      value: {
        accountKeys: { keys: { 0: { keys: { 0: { signKey: toHex(s), verifyKey: toHex(ed25519PublicKey(s)) } }, threshold: 1 } }, threshold: 1 },
        address: testAccount('buyer wallet'),
        credentials: { 0: 'aa' },
      },
    }),
  );
}

interface PaymentResponse {
  commitmentId: string;
  charged: string;
}

function charged(res: Response): string | null {
  const h = res.headers.get('PAYMENT-RESPONSE');
  return h === null ? null : (JSON.parse(Buffer.from(h, 'base64').toString('utf8')) as PaymentResponse).charged;
}

const CHAIN_AGENT_5: ChainAgent = { token: '5', owner: testAccount('owner'), agentWallet: WALLET, uri: null, metadataHash: null, status: 'Active', registeredAt: '2026-11-19T12:00:00.000Z', revokedAt: null };

let indexer: MemoryData;
let signers: LocalSigners;
let store: SqliteSellerStore;
let gate: TabGate;
let fake: FakeClaudeClient;
let publicApp: ReturnType<typeof createMeterPublic>;
let tab: Tab;

beforeEach(async () => {
  const now = () => T0;
  signers = await createLocalSigners({ bureau: BUREAU, now, buyerSeed: BUYER_SEED, sellerSeed: SELLER_SEED });
  const view = tabView();
  signers.tabs.set({ tabId: TAB_ID, maxLanes: view.maxLanes, openedAt: view.openedAt, cycleMs: view.cycleMs, sellerKeys: [view.sellerKey] });
  store = new SqliteSellerStore(join(await mkdtemp(join(tmpdir(), 'meter-rt-')), 'store.sqlite'));

  indexer = seeded();
  // The registry fallback answers agent 5 when the indexer cannot (`indexer.down`).
  const data = withFallback(indexer, { agent: async (token) => (token === 5n ? { source: 'registry', agent: CHAIN_AGENT_5 } : null), cis8Key: async () => null });
  const service = new MeterService({ data, badges: new BadgeCache({ data }), now });
  fake = new FakeClaudeClient();
  const api = createMeterApi({ service, ask: new AskService(createClaude({ client: fake, maxRetries: 0 }), service) });

  gate = createTabGate({
    config: {
      genesis: testnetGenesis(),
      bureau: BUREAU,
      sellerToken: SELLER_TOKEN,
      publicUrl: PUBLIC,
      payTo: WALLET,
      upstream: new URL('http://meter-api.internal:8081'),
      prices: parsePrices(meterPricesJson()),
      mode: 'full',
    },
    signer: signers.seller,
    bureau,
    store,
    relay: { relay: unused },
    handshakeChain: {} as HandshakeChain,
    fetch: async (input, init) => api.fetch(new Request(input, init)),
    clock: () => BigInt(T0),
  });
  publicApp = createMeterPublic({
    card: meterCard({ publicBaseUrl: PUBLIC, bureau: BUREAU }),
    publicBaseUrl: PUBLIC,
    log: silentLogger,
    gate: { url: 'http://tab-gate-meter.internal:8403', fetch: async (input, init) => gate.app.fetch(new Request(input, init)) },
  });
  tab = new Tab({
    tabId: TAB_ID,
    view,
    genesis: testnetGenesis(),
    bureau: BUREAU,
    network: NETWORK,
    origin: PUBLIC,
    signer: signers.buyer,
    wallet: testWallet(),
    chain,
    sender: new SponsoredSender({ chain, facilitator, bureau: BUREAU, now }),
    fetch: async (input, init) => publicApp.fetch(new Request(input, init)),
    now,
    maxPricePerCall: 3n * CCD,
  });
});

afterEach(async () => {
  gate.stop();
  store.close();
  await signers.keyring.close();
});

describe('buyer → Meter edge → tab-gate → Meter API', () => {
  it('pays a data call with a voucher and gets a verified receipt for 0.005 CCD', async () => {
    const res = await tab.fetch(`${PUBLIC}/v1/agents/5`);
    expect(res.status).toBe(200);
    expect(charged(res)).toBe('5000');
    expect(await res.json()).toMatchObject({ source: 'indexer', agent: { token: '5' } });
    expect(tab.status()).toMatchObject({ receiptedTotal: 5_000n, calls: 1 });
  });

  it('charges 3 CCD for an answered ask and 0 for a refused one', async () => {
    fake.script(ASK_ROUTE, fakeMessage.json({ query: { kind: 'check', token: '5', payTo: WALLET } }), fakeMessage.refusal('cyber'));
    const ok = await tab.fetch(`${PUBLIC}/v1/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: `Is paying ${WALLET} for agent 5 safe?` }) });
    expect(ok.status).toBe(200);
    expect(charged(ok)).toBe('3000000');
    expect(await ok.json()).toMatchObject({ query: { kind: 'check' }, result: { ok: true } });

    const refused = await tab.fetch(`${PUBLIC}/v1/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'Something the model declines' }) });
    expect(refused.status).toBe(422);
    expect(charged(refused)).toBe('0');
    expect(await refused.json()).toMatchObject({ error: 'ask_refused' });
    expect(tab.status()).toMatchObject({ receiptedTotal: 3n * CCD, calls: 2 });
  });

  it('refuses an ask over the per-tab limit with 429 before tab-gate and the model, and the lane goes on', async () => {
    publicApp = createMeterPublic({
      card: meterCard({ publicBaseUrl: PUBLIC, bureau: BUREAU }),
      publicBaseUrl: PUBLIC,
      log: silentLogger,
      gate: { url: 'http://tab-gate-meter.internal:8403', fetch: async (input, init) => gate.app.fetch(new Request(input, init)) },
      askLimit: new BuyerRateLimit({ perMinute: 1, burst: 1, now: () => T0 }),
    });
    fake.script(ASK_ROUTE, fakeMessage.refusal('cyber'), fakeMessage.json({ query: { kind: 'agent', token: '5' } }));
    const ask = (question: string) => tab.fetch(`${PUBLIC}/v1/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question }) });

    const refused = await ask('Something the model declines');
    expect([refused.status, charged(refused)]).toEqual([422, '0']);
    const limited = await ask('History of agent 5?');
    expect(limited.status).toBe(429);
    expect(charged(limited)).toBeNull();
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    expect(fake.requests).toHaveLength(1);

    // keyd's lane was rewound: paid data calls go on, receipted as usual.
    const data = await tab.fetch(`${PUBLIC}/v1/agents/5`);
    expect([data.status, charged(data)]).toEqual([200, '5000']);
    expect(tab.status()).toMatchObject({ receiptedTotal: 5_000n, calls: 2 });
  });

  it('charges 0 for a registry-fallback agent record, which the buyer gets without the charge header', async () => {
    indexer.down = true;
    const res = await tab.fetch(`${PUBLIC}/v1/agents/5`);
    expect(res.status).toBe(200);
    expect(charged(res)).toBe('0');
    expect(res.headers.has(CHARGE_HEADER)).toBe(false);
    expect(await res.json()).toEqual({ source: 'registry', agent: CHAIN_AGENT_5 });
    indexer.down = false;
    const full = await tab.fetch(`${PUBLIC}/v1/agents/5`);
    expect([full.status, charged(full)]).toEqual([200, '5000']);
    expect(tab.status()).toMatchObject({ receiptedTotal: 5_000n, calls: 2 });
  });

  it('charges 0 for a lookup of an agent that does not exist', async () => {
    const res = await tab.fetch(`${PUBLIC}/v1/agents/999`);
    expect(res.status).toBe(404);
    expect(charged(res)).toBe('0');
    expect(tab.status().receiptedTotal).toBe(0n);
  });

  it('runs many calls over several lanes with one receipt each', async () => {
    // Unknown query parameters are refused (400, charged 0) by the strict schemas, so vary the token instead.
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => tab.fetch(`${PUBLIC}/v1/check?token=${i % 2 === 0 ? 5 : 6}&payTo=${WALLET}`)));
    expect(results.every((r) => r.status === 200 && charged(r) === '5000')).toBe(true);
    expect(tab.status()).toMatchObject({ receiptedTotal: 12n * 5_000n, calls: 12 });
  });

  it('answers an unpaid call with the 402 offer and keeps the catalog free', async () => {
    const unpaid = await publicApp.request('/v1/agents/5');
    expect(unpaid.status).toBe(402);
    const offer = JSON.parse(Buffer.from(unpaid.headers.get('PAYMENT-REQUIRED') ?? '', 'base64').toString('utf8')) as { accepts: { scheme: string }[] };
    expect(offer.accepts.map((a) => a.scheme)).toContain('batch-settlement');
    // The edge reaches tab-gate on its private address; the 402 names the public URL.
    expect((offer as unknown as { resource: { url: string } }).resource).toEqual({ url: `${PUBLIC}/v1/agents/5` });
    expect((await publicApp.request('/v1/catalog')).status).toBe(200);
    expect(await (await publicApp.request('/.well-known/ccd-tab/terms')).json()).toMatchObject({});
  });
});
