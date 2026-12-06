/**
 * The agents' local world, TEST ONLY: the real agents, sellers and payment services around
 * e2e/local's FakeBureau and FakeNode (which check every signature and nonce and record every
 * transaction), with scripted Claude responses instead of the API.
 *
 * - Meter: its paid API (real MeterService over the standing API) behind a real tab-gate whose
 *   `PRICES` is Meter's exported table, behind Meter's public edge, each over real HTTP.
 * - Notary: its bulk-lint API behind its own tab-gate (Notary's table), behind Notary's public app,
 *   which also serves the free lint Scout calls.
 * - The facilitator over HTTP (PGlite ledger): sponsored openTab, settleTab redemption, and the
 *   relay that sends tab-gate's reportDefault.
 * - Scout (buyer) and Lapse-1 (STAGED defaulter): the real buyer client with keyd's in-process
 *   signers; every request and answer they exchange is recorded for the evidence bundle.
 * - The standing API: an in-process app over the subjects and the fake bureau (src/indexer.ts).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { createClaude, silentLogger } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeAnthropic } from '@opentab/agent-kit/testing';
import { BadgeCache, createMeterApi, createMeterPublic, IndexerData, meterCard, meterPricesJson, MeterService } from '@opentab/agent-meter';
import { createNotaryApi, createNotaryPublic, notaryCard, notaryPricesJson } from '@opentab/agent-notary';
import { ClientPayments, ExactGuard, FileReportStore, HttpNotary, NOTARY_BULK_LINT_PATH, type RunConfig, type ScoutDeps, type SellerConfig, TabStateFile } from '@opentab/agent-scout';
import { HttpFacilitator, OpenTabClient } from '@opentab/client';
import {
  type AgentView as ChainAgentView,
  ed25519KeyId,
  ed25519PublicKey,
  type ExternalKeyId,
  jcs,
  type LineView,
  PROOF_SCHEME_SOLANA_ED25519,
  type SellerView,
  sha256,
  TESTNET_CAIP2,
  utf8,
} from '@opentab/codec';
import { BUREAU, CCD, FakeBureau, FakeClock, FakeNode, GENESIS, listen, SETTLE_WINDOW_MS, T0, testAccount, type TestAccount, testSeed, type WireRecord } from '@opentab/e2e-local';
import { createFacilitator, defaultPolicy, Ledger, migrate, silentLogger as facilitatorLog, type SqlClient } from '@opentab/facilitator';
import { fetchTransport } from '@opentab/handshake';
import { LocalKeyring } from '@opentab/keyd';
import type { AccountEvidence, AgentView, CardFetch, Cis8Registration, HostedBadgeCheck, ExternalKeyId as RegistryKeyId } from '@opentab/registry';
import { HttpRelayClient, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, parsePrices, type TabGate } from '@opentab/tab-gate';
import type { Hono } from 'hono';
import { indexerApp, indexerClient } from './indexer.js';
import { population, type Subject, subject } from './population.js';

export interface Party {
  readonly label: string;
  readonly token: bigint;
  readonly owner: TestAccount;
  readonly wallet: TestAccount;
  readonly seed: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly keyId: ExternalKeyId;
}

function party(label: string, token: bigint): Party {
  const seed = testSeed(`agents e2e session key ${label}`);
  const publicKey = ed25519PublicKey(seed);
  return { label, token, owner: testAccount(`agents e2e ${label} owner`), wallet: testAccount(`agents e2e ${label} wallet`), seed, publicKey, keyId: ed25519KeyId(publicKey) };
}

function chainAgent(p: Party, now: bigint): ChainAgentView {
  return { tokenId: p.token, ownerAccount: p.owner.raw, agentUri: null, metadataHash: null, externalReference: null, agentWallet: p.wallet.raw, status: 'Active', registeredAt: now, revokedAt: null, revocationReason: null, onChainMetadata: [] };
}

function line(p: Party, now: bigint, limit: bigint): LineView {
  return {
    buyerToken: p.token,
    owner: p.owner.raw,
    buyerWallet: p.wallet.raw,
    sessionKey: p.keyId,
    tier: 0,
    standingKey: { kind: 'account', account: p.owner.raw },
    lineLimit: limit,
    perSellerMax: limit / 2n,
    maxCycleMs: 86_400_000n,
    validUntil: now + 30n * 86_400_000n,
    openTotal: 0n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: sha256(utf8(`terms of line ${p.token}`)),
    openedAt: now - 3_600_000n,
  };
}

/** The seller record registerSeller leaves: its price_schedule_hash is SHA-256(JCS(PRICES)). */
function seller(p: Party, now: bigint, pricesJson: string, maxTab: bigint, admitBadgeInvalid: boolean): SellerView {
  return {
    owner: p.owner.raw,
    wallet: p.wallet.raw,
    idp: 0,
    createdAt: now - 365n * 86_400_000n,
    sessionKey: p.keyId,
    policy: {
      maxTabLimit: maxTab,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 20,
      priceScheduleHash: sha256(jcs(JSON.parse(pricesJson) as object)),
      admitBadgeInvalid,
    },
    registeredAt: now - 86_400_000n,
    day: now / 86_400_000n,
    tabsToday: 0,
  };
}

/** A registry view (as @opentab/registry reads it) of a party's agent. */
function registryView(p: Party, now: number): AgentView {
  return { tokenId: p.token, ownerAccount: p.owner.address, agentUri: null, metadataHash: null, externalReference: null, agentWallet: p.wallet.address, status: 'Active', registeredAt: BigInt(now), revokedAt: null, revocationReason: null, onChainMetadata: [] };
}

/** Registry reads for Scout and Notary over the subjects and the parties. */
class RegistryFake {
  readonly #views = new Map<string, AgentView>();

  constructor(subjects: readonly Subject[], parties: readonly Party[], now: number) {
    for (const s of subjects) this.#views.set(s.token.toString(), s.view);
    for (const p of parties) if (!this.#views.has(p.token.toString())) this.#views.set(p.token.toString(), registryView(p, now));
  }

  async agentOf(tokenId: bigint | number | string): Promise<AgentView | null> {
    return this.#views.get(String(tokenId)) ?? null;
  }

  async ownerOfKey(_key: RegistryKeyId): Promise<Cis8Registration | null> {
    return null;
  }

  async accountEvidence(address: string): Promise<AccountEvidence> {
    return {
      address,
      accountIndex: 1n,
      accountThreshold: 1,
      isInitialAccount: false,
      credentials: [{ index: 0, type: 'normal', credId: 'aa'.repeat(48), ipIdentity: 0, policy: { createdAt: '202601', validTo: '202812' }, revocationThreshold: 1, arData: [] }],
    };
  }
}

/** Fetches subjects' cards by URI; anything else is a 404. */
function cardFetcher(subjects: readonly Subject[]): (uri: string) => Promise<CardFetch> {
  const byUri = new Map(subjects.map((s) => [s.uri, s.card]));
  return async (uri) => {
    const body = byUri.get(uri);
    return body === undefined ? { ok: false, uri, status: 404, error: 'HTTP 404' } : { ok: true, uri, status: 200, finalUrl: uri, body };
  };
}

interface Server {
  readonly url: string;
  setHandler(h: (req: Request, env: unknown) => Response | Promise<Response>): void;
  close(): Promise<void>;
}

export interface SellerSide {
  readonly party: Party;
  /** The public origin buyers dial (the agent's edge). */
  readonly url: string;
  readonly gate: TabGate;
  readonly gateUrl: string;
  /** Upstream calls the paid API answered. */
  readonly served: () => number;
}

export interface AgentsWorld {
  readonly clock: FakeClock;
  readonly bureau: FakeBureau;
  readonly node: FakeNode;
  readonly sponsor: TestAccount;
  readonly relay: TestAccount;
  readonly scout: Party;
  readonly lapse: Party;
  readonly meter: SellerSide;
  readonly notary: SellerSide;
  readonly subjects: readonly Subject[];
  readonly fake: FakeClaudeClient;
  readonly anchors: Uint8Array[];
  /** Every request Scout and Lapse sent and the answer they got. */
  readonly wire: WireRecord[];
  readonly scoutLine: bigint;
  readonly lapseLine: bigint;
  readonly outputDir: string;
  /** Fresh Scout deps; with `notarySeller`, Notary is allow-listed as a second seller (its detailed lint on a tab). */
  scoutDeps(opts?: { readonly notarySeller?: boolean }): Promise<ScoutDeps & { readonly payments: ClientPayments }>;
  lapseClient(): OpenTabClient;
  close(): Promise<void>;
}

const NETWORK = TESTNET_CAIP2;

export async function startAgentsWorld(): Promise<AgentsWorld> {
  const clock = new FakeClock(T0);
  const now = BigInt(T0);
  const tmp = await mkdtemp(path.join(tmpdir(), 'agents-e2e-'));
  const closers: (() => Promise<void> | void)[] = [];

  const bureau = new FakeBureau({ genesis: GENESIS, address: BUREAU, maxLanes: 16, settleWindowMs: SETTLE_WINDOW_MS, flagTtlMs: 7n * 86_400_000n });
  const node = new FakeNode(bureau, clock.now);
  const sponsor = testAccount('agents e2e sponsor');
  const relay = testAccount('agents e2e relay');
  const scout = party('Scout', 101n);
  const meterParty = party('Meter', 201n);
  const notaryParty = party('Notary', 202n);
  const lapse = party('Lapse-1', 1008n);
  node.addAccount(sponsor, 1_000n * CCD);
  node.addAccount(relay, 1_000n * CCD);
  for (const p of [scout, meterParty, notaryParty, lapse]) {
    node.addAccount(p.owner, 10n * CCD);
    node.addAccount(p.wallet, p === scout || p === lapse ? 1_000n * CCD : 0n);
    bureau.setAgent(chainAgent(p, now));
    bureau.bindKey({ owner: p.owner.raw, externalKey: p.keyId, proofScheme: PROOF_SCHEME_SOLANA_ED25519, metadata: [], status: 'Active', lastUpdated: now });
  }
  bureau.setSeller(meterParty.token, seller(meterParty, now, meterPricesJson(), 500n * CCD, false));
  bureau.setSeller(notaryParty.token, seller(notaryParty, now, notaryPricesJson(), 200n * CCD, true));
  const scoutLine = 1n;
  const lapseLine = 3n;
  bureau.setLine(scoutLine, line(scout, now, 1_000n * CCD));
  bureau.setLine(lapseLine, line(lapse, now, 200n * CCD));

  const subjects = population(T0, [subject(lapse.token, lapse.owner.address, lapse.wallet.address, T0, true)]);
  const registry = new RegistryFake(subjects, [scout, meterParty, notaryParty, lapse], T0);
  const fetchCard = cardFetcher(subjects);
  const standingApi = indexerApp(() => subjects, bureau, clock.now);
  const standing = indexerClient(standingApi);

  const buyerKeys = await LocalKeyring.open({
    keys: [
      { name: 'scout', role: 'buyer', seed: scout.seed },
      { name: 'lapse1', role: 'buyer', seed: lapse.seed },
    ],
    bureau: BUREAU,
    genesis: GENESIS,
    tabs: node.tabDirectory(),
    now: clock.now,
  });
  const sellerKeys = await LocalKeyring.open({
    keys: [
      { name: 'meter', role: 'seller', seed: meterParty.seed },
      { name: 'notary', role: 'seller', seed: notaryParty.seed },
    ],
    bureau: BUREAU,
    genesis: GENESIS,
    tabs: node.tabDirectory(),
    now: clock.now,
  });
  closers.push(() => buyerKeys.close(), () => sellerKeys.close());

  const pg = new PGlite();
  const sql: SqlClient = {
    async query<R>(text: string, params: readonly unknown[] = []) {
      return { rows: (await pg.query<R>(text, [...params])).rows };
    },
    async exec(text: string) {
      await pg.exec(text);
    },
  };
  await migrate(sql);
  const facilitator = createFacilitator({
    chain: node,
    ledger: new Ledger(sql, () => new Date(clock.now())),
    sponsor: sponsor.signer,
    relay: relay.signer,
    policy: { ...defaultPolicy(BUREAU), finalizationTimeoutMs: 5_000 },
    log: facilitatorLog,
    now: clock.now,
  });
  const facilitatorServer = await listen((req) => facilitator.app.fetch(req));
  closers.push(() => facilitatorServer.close(), () => pg.close());

  /** One seller: paid API → tab-gate (the seller's own PRICES) → the agent's public app with its edge. */
  async function sellerSide(
    p: Party,
    keyName: string,
    pricesJson: string,
    api: Hono,
    publicApp: (url: string, gateUrl: string) => { fetch: (req: Request) => Response | Promise<Response> },
  ): Promise<SellerSide> {
    let served = 0;
    const publicServer: Server = await listen();
    const gateServer: Server = await listen();
    closers.push(() => publicServer.close(), () => gateServer.close());
    const store = new SqliteSellerStore(path.join(tmp, `${keyName}.sqlite`));
    closers.push(() => store.close());
    const gate = createTabGate({
      config: {
        genesis: GENESIS,
        bureau: BUREAU,
        sellerToken: p.token,
        // The audience buyers dial is the agent's public origin; its edge forwards here.
        publicUrl: publicServer.url,
        payTo: p.wallet.address,
        upstream: new URL(`http://${keyName}-api.internal`),
        prices: parsePrices(pricesJson),
        mode: 'full',
      },
      signer: sellerKeys.seller(keyName),
      bureau: node.sellerBureau(),
      store,
      relay: new HttpRelayClient({ baseUrl: facilitatorServer.url }),
      handshakeChain: node.handshakeChain(),
      events: node.events(),
      fetch: async (input, init) => {
        served++;
        return api.fetch(new Request(input, init));
      },
      clock: () => BigInt(clock.now()),
    });
    gate.watch();
    closers.push(() => gate.stop());
    gateServer.setHandler((req, env) => gate.app.fetch(req, env));
    const app = publicApp(publicServer.url, gateServer.url);
    publicServer.setHandler((req) => app.fetch(req));
    return { party: p, url: publicServer.url, gate, gateUrl: gateServer.url, served: () => served };
  }

  const meterData = new IndexerData(standing);
  const meter = await sellerSide(
    meterParty,
    'meter',
    meterPricesJson(),
    createMeterApi({ service: new MeterService({ data: meterData, badges: new BadgeCache({ data: meterData }) }), ask: null, log: silentLogger }),
    (url, gateUrl) => createMeterPublic({ card: meterCard({ publicBaseUrl: url, bureau: BUREAU }), publicBaseUrl: url, gate: { url: gateUrl }, log: silentLogger }),
  );
  const notary = await sellerSide(
    notaryParty,
    'notary',
    notaryPricesJson(),
    createNotaryApi({ chain: registry, fetchCard, log: silentLogger }),
    (url, gateUrl) =>
      createNotaryPublic({ card: notaryCard({ publicBaseUrl: url, bureau: BUREAU }), publicBaseUrl: url, chain: registry, fetchCard, repair: null, hosted: null, gate: { url: gateUrl }, log: silentLogger }),
  );

  const wire: WireRecord[] = [];
  const recordingFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const res = await fetch(req);
    const copy = res.clone();
    wire.push({
      url: req.url,
      method: req.method,
      paymentSignature: req.headers.get('PAYMENT-SIGNATURE'),
      status: res.status,
      paymentResponse: res.headers.get('PAYMENT-RESPONSE'),
      body: new Uint8Array(await copy.arrayBuffer()),
    });
    return res;
  };
  const facilitatorPort = new HttpFacilitator({ baseUrl: facilitatorServer.url });
  const buyerClient = (p: Party, lineId: bigint, key: string, fetchImpl: typeof fetch): OpenTabClient =>
    new OpenTabClient({
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: p.token,
      lineId,
      signer: buyerKeys.buyer(key),
      wallet: p.wallet.signer,
      chain: node.clientChain(),
      facilitator: facilitatorPort,
      handshakeChain: node.handshakeChain(),
      handshakeTransport: fetchTransport({ allowPrivateHosts: true }),
      fetch: fetchImpl,
      now: clock.now,
      maxExactAmount: 30n * CCD,
      // TEST ONLY: the agents listen on http://127.0.0.1.
      allowPrivateHosts: true,
    });

  const fake = new FakeClaudeClient();
  const anchors: Uint8Array[] = [];
  const outputDir = path.join(tmp, 'scout');
  const meterSeller: SellerConfig = { id: 'meter', origin: meter.url, token: meterParty.token, probePath: '/v1/agents/1000' };
  const notarySeller: SellerConfig = { id: 'notary', origin: notary.url, token: notaryParty.token, probePath: NOTARY_BULK_LINT_PATH, api: 'notary', maxPricePerCall: 2n * CCD };
  const hosted = {
    async checkBadge(): Promise<HostedBadgeCheck> {
      return { badgeValid: true, tokenId: null, tokenAddress: null, cardSha256: null, checks: {}, issues: [], network: 'testnet', raw: {} };
    },
  };

  return {
    clock,
    bureau,
    node,
    sponsor,
    relay,
    scout,
    lapse,
    meter,
    notary,
    subjects,
    fake,
    anchors,
    wire,
    scoutLine,
    lapseLine,
    outputDir,
    async scoutDeps(opts = {}) {
      const guard = new ExactGuard(recordingFetch, NETWORK);
      const client = buyerClient(scout, scoutLine, 'scout', guard.fetch);
      const payments = new ClientPayments({ client, guard, fetch: recordingFetch, network: NETWORK, state: new TabStateFile(outputDir) });
      const config: RunConfig = {
        network: NETWORK,
        sellers: opts.notarySeller === true ? [meterSeller, notarySeller] : [meterSeller],
        policy: { maxPricePerCall: CCD, maxExactPerCall: 30n * CCD, sellerBudget: 200n * CCD, runBudget: 300n * CCD, maxCalls: 600, tab: { limit: 100n * CCD, cycleMs: 3_600_000n, lanes: 16 } },
        scope: { owners: null, maxAgents: 200, recentDays: 30 },
        plannerMaxTurns: 20,
      };
      await payments.restore(config.sellers);
      return {
        config,
        indexer: standing,
        chain: registry,
        cards: fetchCard,
        hosted,
        notary: new HttpNotary({ baseUrl: notary.url }),
        payments,
        claude: createClaude({ client: fake, sleep: async () => {} }),
        planner: fakeAnthropic(fake),
        store: new FileReportStore(outputDir),
        anchor: {
          anchor: async (data: Uint8Array) => {
            anchors.push(data);
            return { txHash: 'ee'.repeat(32) };
          },
        },
        log: silentLogger,
        now: clock.now,
      };
    },
    lapseClient: () => buyerClient(lapse, lapseLine, 'lapse1', recordingFetch),
    async close() {
      for (const c of closers.reverse()) await c();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}
