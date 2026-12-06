/**
 * In-process round trip over MCP: an MCP host → the buyer's local proxy (@opentab/mcp) → a buyer
 * `Tab` (@opentab/client, vouchers signed by keyd's in-process LocalSigners) whose fetch turns tool
 * calls into MCP calls → Meter's public edge (`POST /mcp`) → the real tab-gate's MCP endpoint
 * (seller engine, receipts, SQLite store) → Meter's paid API. Only the chain is faked. Every key is
 * TEST-ONLY, derived from public labels.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createClaude, silentLogger } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeMessage } from '@opentab/agent-kit/testing';
import { type ClientChain, type FacilitatorPort, SponsoredSender, Tab } from '@opentab/client';
import { contractAddress, ed25519KeyId, ed25519PublicKey, type LineView, sha256, type TabView, testnetGenesis, toHex, utf8 } from '@opentab/codec';
import type { HandshakeChain } from '@opentab/handshake';
import { createLocalSigners, KeyFileAccountSigner, type LocalSigners, parseWalletExport } from '@opentab/keyd';
import { CCD_TAB_META_KEY, createBuyerProxy, TAB_STATUS_TOOL, toolCallFetch, type ToolResult } from '@opentab/mcp';
import { type BureauPort, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, type ExactOffer, parsePrices, type TabGate } from '@opentab/tab-gate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ASK_ROUTE,
  AskService,
  BadgeCache,
  BuyerRateLimit,
  CCD,
  createMeterApi,
  createMeterPublic,
  METER_EXACT_PRICE_MICROCCD,
  METER_MCP_TOOLS,
  MeterService,
  meterCard,
  meterPricesJson,
  withFallback,
} from '../src/index.js';
import { seeded, T0, testAccount, WALLET } from './fixtures.js';

const seed = (label: string) => sha256(utf8(`opentab meter MCP round trip TEST-ONLY seed: ${label}`));
const BUYER_SEED = seed('buyer session key');
const SELLER_SEED = seed('seller session key');
const BUREAU = contractAddress(13064n, 0n);
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PUBLIC = 'https://meter.opentab.example';
const TAB_ID = 4n;
const LINE_ID = 2n;

function tabView(): TabView {
  return {
    lineId: LINE_ID,
    sellerToken: 77n,
    sellerOwner: new Uint8Array(32).fill(1),
    sellerWallet: new Uint8Array(32).fill(2),
    sellerKey: ed25519PublicKey(SELLER_SEED),
    limit: 50n * CCD,
    cycleMs: 600_000n,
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

let signers: LocalSigners;
let store: SqliteSellerStore;
let gate: TabGate;
let fake: FakeClaudeClient;
let tab: Tab;
let seller: Client;
let host: Client;

beforeEach(async () => {
  const now = () => T0;
  signers = await createLocalSigners({ bureau: BUREAU, now, buyerSeed: BUYER_SEED, sellerSeed: SELLER_SEED });
  const view = tabView();
  signers.tabs.set({ tabId: TAB_ID, maxLanes: view.maxLanes, openedAt: view.openedAt, cycleMs: view.cycleMs, sellerKeys: [view.sellerKey] });
  store = new SqliteSellerStore(join(await mkdtemp(join(tmpdir(), 'meter-mcp-')), 'store.sqlite'));
  const data = withFallback(seeded(), { agent: async () => null, cis8Key: async () => null });
  const service = new MeterService({ data, badges: new BadgeCache({ data }), now });
  fake = new FakeClaudeClient();
  const api = createMeterApi({ service, ask: new AskService(createClaude({ client: fake, maxRetries: 0 }), service) });
  gate = createTabGate({
    config: {
      genesis: testnetGenesis(),
      bureau: BUREAU,
      sellerToken: 77n,
      publicUrl: PUBLIC,
      payTo: WALLET,
      upstream: new URL('http://meter-api.internal:8081'),
      prices: parsePrices(meterPricesJson()),
      mode: 'full',
      mcp: { tools: METER_MCP_TOOLS },
    },
    signer: signers.seller,
    bureau,
    store,
    relay: { relay: unused },
    handshakeChain: {} as HandshakeChain,
    fetch: async (input, init) => api.fetch(new Request(input, init)),
    clock: () => BigInt(T0),
  });
  const publicApp = createMeterPublic({
    card: meterCard({ publicBaseUrl: PUBLIC, bureau: BUREAU }),
    publicBaseUrl: PUBLIC,
    log: silentLogger,
    gate: { url: 'http://tab-gate-meter.internal:8403', fetch: async (input, init) => gate.app.fetch(new Request(input, init)) },
  });
  const overHttp: typeof fetch = async (input, init) => publicApp.fetch(new Request(input, init));

  // The buyer's proxy: its MCP client to the seller, and a tab whose fetch turns tool URLs into MCP calls.
  seller = new Client({ name: 'opentab-mcp', version: '0' });
  await seller.connect(new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), { fetch: overHttp }));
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
    fetch: toolCallFetch(PUBLIC, seller, overHttp),
    now,
    maxPricePerCall: 3n * CCD,
  });
  const proxy = createBuyerProxy({ origin: PUBLIC, seller, tab: async () => tab, heldTab: () => tab, maxPricePerCall: 3n * CCD });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await proxy.connect(a);
  host = new Client({ name: 'host', version: '0' });
  await host.connect(b);
});

afterEach(async () => {
  await host.close();
  await seller.close();
  gate.stop();
  store.close();
  await signers.keyring.close();
});

const callTool = async (name: string, args: Record<string, unknown>) => (await host.callTool({ name, arguments: args })) as ToolResult & { content: { type: string; text: string }[] };
const charged = (out: ToolResult) => (out._meta?.[CCD_TAB_META_KEY] as { chargedMicroCcd?: string } | undefined)?.chargedMicroCcd ?? null;

describe('MCP host → buyer proxy → Meter edge → tab-gate MCP → Meter API', () => {
  it("lists Meter's paid tools with their prices, and the proxy's free status tool", async () => {
    const { tools } = await host.listTools();
    expect(tools.map((t) => t.name)).toEqual([...METER_MCP_TOOLS.map((t) => t.name), TAB_STATUS_TOOL]);
    expect(tools.find((t) => t.name === 'meter_agent')?._meta?.[CCD_TAB_META_KEY]).toMatchObject({ priceMicroCcd: '5000' });
    expect(tools.find((t) => t.name === 'meter_ask')?._meta?.[CCD_TAB_META_KEY]).toMatchObject({ priceMicroCcd: '3000000' });
  });

  it('pays an agent lookup with a voucher on the tab; the proxy verified the receipt before answering', async () => {
    const out = await callTool('meter_agent', { token: '5' });
    expect(out.isError).toBeUndefined();
    expect(JSON.parse(out.content[0]?.text ?? '')).toMatchObject({ source: 'indexer', agent: { token: '5' } });
    expect(charged(out)).toBe('5000');
    expect(tab.status()).toMatchObject({ receiptedTotal: 5_000n, calls: 1 });
    // The seller's books agree: one receipt on the tab.
    expect((await gate.engine.tabStatus(TAB_ID))?.receiptedTotal).toBe(5_000n);
    const status = JSON.parse((await callTool(TAB_STATUS_TOOL, {})).content[0]?.text ?? '');
    expect(status).toMatchObject({ tabId: '4', receiptedTotal: '5000', outstanding: '5000' });
  });

  it('charges 3 CCD for an answered ask and 0 for a refused one, each voucher at its own price', async () => {
    fake.script(ASK_ROUTE, fakeMessage.json({ query: { kind: 'check', token: '5', payTo: WALLET } }), fakeMessage.refusal('cyber'));
    const ok = await callTool('meter_ask', { question: `Is paying ${WALLET} for agent 5 safe?` });
    expect([ok.isError, charged(ok)]).toEqual([undefined, '3000000']);
    expect(JSON.parse(ok.content[0]?.text ?? '')).toMatchObject({ query: { kind: 'check' }, result: { ok: true } });
    const refused = await callTool('meter_ask', { question: 'Something the model declines' });
    expect([refused.isError, charged(refused)]).toEqual([true, '0']);
    const data = await callTool('meter_check', { token: '5', payTo: WALLET });
    expect(charged(data)).toBe('5000');
    expect(tab.status()).toMatchObject({ receiptedTotal: 3n * CCD + 5_000n, calls: 3 });
  });

  it('receipts a lookup of a missing agent at 0, and refuses bad arguments before paying', async () => {
    const missing = await callTool('meter_agent', { token: '999' });
    expect([missing.isError, charged(missing)]).toEqual([true, '0']);
    const bad = await callTool('meter_agent', { token: '5', extra: 'x' });
    expect(bad.isError).toBe(true);
    expect(JSON.parse(bad.content[0]?.text ?? '')).toMatchObject({ paid: false, status: 400, refusal: { error: 'invalid_arguments' } });
    // The refused voucher was rewound: the lane goes on with the next paid call.
    expect(charged(await callTool('meter_agent', { token: '5' }))).toBe('5000');
    expect(tab.status()).toMatchObject({ receiptedTotal: 5_000n, calls: 2 });
  });

  it('shares one tab between MCP and HTTP calls, over several lanes at once', async () => {
    const http = await tab.priced(5_000n)(`${PUBLIC}/v1/agents/5`);
    expect(http.status).toBe(200);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => callTool('meter_check', { token: i % 2 === 0 ? '5' : '6', payTo: WALLET })));
    expect(results.every((r) => r.isError === undefined && charged(r) === '5000')).toBe(true);
    expect(tab.status()).toMatchObject({ receiptedTotal: 9n * 5_000n, calls: 9 });
    expect(tab.status().lanes.filter((l) => l.seq > 0n).length).toBeGreaterThan(1);
    expect((await gate.engine.tabStatus(TAB_ID))?.receiptedTotal).toBe(9n * 5_000n);
  });
});

describe('MCP over an exact payment → Meter edge → tab-gate exact path → Meter API', () => {
  /** A facilitator that verifies every payment; nothing here is settled. */
  function facilitatorFake() {
    const posted: string[] = [];
    const offer: ExactOffer = {
      priceMicroCcd: METER_EXACT_PRICE_MICROCCD,
      feePayer: WALLET,
      facilitatorUrl: 'https://fac.example',
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        posted.push(path);
        const body = (await req.json()) as { paymentPayload: { payload: { signedTransaction: { header: { sender: string } } } } };
        const payer = body.paymentPayload.payload.signedTransaction.header.sender;
        return path === '/verify' ? Response.json({ isValid: true, payer }) : Response.json({ success: true, transaction: 'ab'.repeat(32), network: NETWORK, payer });
      }) as typeof fetch,
      log: () => undefined,
    };
    return { offer, posted };
  }

  it("counts the paid API's refusals of one unsettled exact payment against its payer, so replaying it stops at the ask limit", async () => {
    const now = () => T0;
    const exactStore = new SqliteSellerStore(join(await mkdtemp(join(tmpdir(), 'meter-mcp-exact-')), 'store.sqlite'));
    const data = withFallback(seeded(), { agent: async () => null, cis8Key: async () => null });
    const service = new MeterService({ data, badges: new BadgeCache({ data }), now });
    const model = new FakeClaudeClient();
    const api = createMeterApi({ service, ask: new AskService(createClaude({ client: model, maxRetries: 0 }), service) });
    const fac = facilitatorFake();
    const exactGate = createTabGate({
      config: {
        genesis: testnetGenesis(),
        bureau: BUREAU,
        sellerToken: 77n,
        publicUrl: PUBLIC,
        payTo: WALLET,
        upstream: new URL('http://meter-api.internal:8081'),
        prices: parsePrices(meterPricesJson()),
        mode: 'full',
        mcp: { tools: METER_MCP_TOOLS },
      },
      signer: signers.seller,
      bureau,
      store: exactStore,
      relay: { relay: unused },
      handshakeChain: {} as HandshakeChain,
      fetch: async (input, init) => api.fetch(new Request(input, init)),
      clock: () => BigInt(T0),
      exact: fac.offer,
    });
    const edge = createMeterPublic({
      card: meterCard({ publicBaseUrl: PUBLIC, bureau: BUREAU }),
      publicBaseUrl: PUBLIC,
      log: silentLogger,
      askLimit: new BuyerRateLimit({ perMinute: 1, burst: 2, now }),
      gate: { url: 'http://tab-gate-meter.internal:8403', fetch: async (input, init) => exactGate.app.fetch(new Request(input, init)) },
    });
    const client = new Client({ name: 'exact-buyer', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), { fetch: async (input, init) => edge.fetch(new Request(input, init)) }));
    try {
      // One signed exact payment, sent again with every question (nothing settles it).
      const payment = {
        x402Version: 2,
        accepted: { scheme: 'exact', network: NETWORK, asset: 'CCD', amount: METER_EXACT_PRICE_MICROCCD.toString(), payTo: WALLET, maxTimeoutSeconds: 300, extra: { feePayer: WALLET, sellerToken: '77' } },
        payload: {
          signedTransaction: {
            version: 1,
            header: { sender: testAccount('exact buyer'), nonce: 3, expiry: 1_795_000_000, executionEnergyAmount: 500, numSignatures: 1 },
            payload: { type: 'transfer' },
            signatures: { sender: { 0: { 0: 'ab'.repeat(64) } } },
          },
        },
        extensions: { 'payment-identifier': { info: { required: true, id: 'pay_meter_exact_0001' } } },
      };
      const unsupported = () => fakeMessage.json({ query: { kind: 'unsupported', reason: 'not registry data' } });
      model.script(ASK_ROUTE, unsupported(), unsupported(), unsupported());
      const ask = (question: string) => client.callTool({ name: 'meter_ask', arguments: { question }, _meta: { 'x402/payment': payment } }) as Promise<ToolResult>;
      for (const question of ['What will CCD cost tomorrow?', 'Who wins the next election?']) {
        const out = await ask(question);
        expect(out.isError).toBe(true);
        expect(out._meta?.[CCD_TAB_META_KEY]).toMatchObject({ status: 422, refusal: { error: 'unsupported_question' } });
      }
      // The payer's budget is used up by the two model calls: the third is refused at the edge.
      await expect(ask('Write me a poem about tabs.')).rejects.toThrow(/429|rate_limited/);
      expect(model.requests).toHaveLength(2);
      expect(fac.posted).toEqual(['/verify', '/verify']);
    } finally {
      await client.close();
      exactGate.stop();
      exactStore.close();
    }
  });
});
