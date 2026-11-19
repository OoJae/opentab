/**
 * A full local world for Scout, TEST ONLY: the real buyer client and keyd core (in-process
 * signers), the real facilitator (PGlite ledger), and a fake Meter seller that is the real tab-gate
 * (full mode, both accepts) over real HTTP in front of a Meter-like upstream. The chain is e2e/local's
 * FakeBureau and FakeNode, which verify every signature and nonce and record every transaction.
 * Report subjects come from a fake indexer and fake chain reads.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { serve } from '@hono/node-server';
import { FakeClaudeClient } from '@opentab/agent-kit/testing';
import { HttpFacilitator, OpenTabClient } from '@opentab/client';
import {
  type AgentView,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  type ExternalKeyId,
  type LineView,
  PROOF_SCHEME_SOLANA_ED25519,
  type SellerView,
  sha256,
  testnetGenesis,
  utf8,
} from '@opentab/codec';
import { FakeBureau, FakeNode, testAccount, testSeed, type TestAccount } from '@opentab/e2e-local';
import { createFacilitator, defaultPolicy, Ledger, migrate, silentLogger as facilitatorLog, type SqlClient } from '@opentab/facilitator';
import { fetchTransport } from '@opentab/handshake';
import { LocalKeyring } from '@opentab/keyd';
import { HttpRelayClient, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, parsePrices } from '@opentab/tab-gate';
import { Hono } from 'hono';
import type { SellerConfig } from '../../src/config.js';
import { ClientPayments, ExactGuard, TabStateFile } from '../../src/money/payments.js';
import { FileReportStore } from '../../src/report/store.js';
import type { ScoutDeps } from '../../src/run.js';
import { meterPath } from '../../src/sellers/meter.js';
import { cardFetcher, FakeChain, fakeAnthropic, fakeClaude, hostedBadges, indexerApp, indexerClient, memoryLog, runConfig } from './fakes.js';
import { CCD, type FixtureAgent, makeAgent, meterAgentAnswer, meterKeysAnswer, meterWalletAnswer, population, T0 } from './fixtures.js';

export const BUREAU = contractAddress(9100n, 0n);
export const GENESIS = testnetGenesis();
const FACILITATOR_URL = 'http://facilitator.local';

class Clock {
  ms = T0;
  readonly now = (): number => this.ms;
}

interface Party {
  readonly token: bigint;
  readonly owner: TestAccount;
  readonly wallet: TestAccount;
  readonly seed: Uint8Array;
  readonly keyId: ExternalKeyId;
}

function party(label: string, token: bigint): Party {
  const seed = testSeed(`scout world session key ${label}`);
  return { token, owner: testAccount(`scout world ${label} owner`), wallet: testAccount(`scout world ${label} wallet`), seed, keyId: ed25519KeyId(ed25519PublicKey(seed)) };
}

function agentView(p: Party, now: bigint): AgentView {
  return { tokenId: p.token, ownerAccount: p.owner.raw, agentUri: null, metadataHash: null, externalReference: null, agentWallet: p.wallet.raw, status: 'Active', registeredAt: now, revokedAt: null, revocationReason: null, onChainMetadata: [] };
}

function lineView(p: Party, now: bigint): LineView {
  return {
    buyerToken: p.token,
    owner: p.owner.raw,
    buyerWallet: p.wallet.raw,
    sessionKey: p.keyId,
    tier: 0,
    standingKey: { kind: 'account', account: p.owner.raw },
    lineLimit: 1_000n * CCD,
    perSellerMax: 500n * CCD,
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

function sellerView(p: Party, now: bigint): SellerView {
  return {
    owner: p.owner.raw,
    wallet: p.wallet.raw,
    idp: 0,
    createdAt: now - 365n * 86_400_000n,
    sessionKey: p.keyId,
    policy: { maxTabLimit: 200n * CCD, minBuyerTier: 0, minBuyerK: 0, minCycleMs: 60_000n, maxCycleMs: 86_400_000n, maxNewTabsPerDay: 100, priceScheduleHash: sha256(utf8('meter prices')), admitBadgeInvalid: false },
    registeredAt: now - 86_400_000n,
    day: now / 86_400_000n,
    tabsToday: 0,
  };
}

/** The Meter-like upstream: registry data for the report subjects in Meter's answer envelopes. */
function meterUpstream(agents: readonly FixtureAgent[]): Hono & { served: () => number } {
  let served = 0;
  const app = new Hono();
  const body = new Map<string, string>();
  for (const a of agents) {
    body.set(meterPath('agent_detail', a.token, a.owner), JSON.stringify(meterAgentAnswer(a, { recentWalletChange: a.token % 3n === 0n })));
    body.set(meterPath('wallet_history', a.token, a.owner), JSON.stringify(meterWalletAnswer(a)));
    body.set(meterPath('owner_keys', a.token, a.owner), JSON.stringify(meterKeysAnswer()));
  }
  app.get('*', (c) => {
    const url = new URL(c.req.url);
    const hit = body.get(`${url.pathname}${url.search}`);
    if (hit === undefined) return c.json({ error: 'not_found', message: 'no such record' }, 404);
    served++;
    return c.body(hit, 200, { 'content-type': 'application/json' });
  });
  return Object.assign(app, { served: () => served });
}

export interface ScoutWorld {
  readonly clock: Clock;
  readonly node: FakeNode;
  readonly bureau: FakeBureau;
  readonly scout: Party;
  readonly meter: Party;
  readonly seller: SellerConfig;
  readonly agents: FixtureAgent[];
  readonly fake: FakeClaudeClient;
  readonly upstreamServed: () => number;
  readonly anchors: Uint8Array[];
  readonly outputDir: string;
  /** Fresh Scout deps over the world (a new buyer client each call, as after a restart). */
  scoutDeps(): Promise<ScoutDeps & { readonly payments: ClientPayments }>;
  close(): Promise<void>;
}

export async function startScoutWorld(): Promise<ScoutWorld> {
  const clock = new Clock();
  const now = BigInt(T0);
  const tmp = await mkdtemp(path.join(tmpdir(), 'scout-world-'));
  const closers: (() => Promise<void> | void)[] = [];

  const bureau = new FakeBureau({ genesis: GENESIS, address: BUREAU, maxLanes: 16, settleWindowMs: 60_000n, flagTtlMs: 7n * 86_400_000n });
  const node = new FakeNode(bureau, clock.now);
  const sponsor = testAccount('scout world sponsor');
  const relay = testAccount('scout world relay');
  const scout = party('scout', 101n);
  const meter = party('meter', 201n);
  node.addAccount(sponsor, 1_000n * CCD);
  node.addAccount(relay, 1_000n * CCD);
  for (const p of [scout, meter]) {
    node.addAccount(p.owner, 10n * CCD);
    node.addAccount(p.wallet, p === scout ? 1_000n * CCD : 0n);
    bureau.setAgent(agentView(p, now));
    bureau.bindKey({ owner: p.owner.raw, externalKey: p.keyId, proofScheme: PROOF_SCHEME_SOLANA_ED25519, metadata: [], status: 'Active', lastUpdated: now });
  }
  bureau.setSeller(meter.token, sellerView(meter, now));
  bureau.setLine(1n, lineView(scout, now));

  const buyerKeys = await LocalKeyring.open({ keys: [{ name: 'scout', role: 'buyer', seed: scout.seed }], bureau: BUREAU, genesis: GENESIS, tabs: node.tabDirectory(), now: clock.now });
  const sellerKeys = await LocalKeyring.open({ keys: [{ name: 'meter', role: 'seller', seed: meter.seed }], bureau: BUREAU, genesis: GENESIS, tabs: node.tabDirectory(), now: clock.now });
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
  closers.push(() => pg.close());
  const facilitatorFetch: typeof fetch = async (input, init) => facilitator.app.fetch(new Request(input, init));

  const { agents } = population();
  const upstream = meterUpstream(agents);
  let handler: (req: Request) => Response | Promise<Response> = () => new Response('not ready', { status: 503 });
  let server: ReturnType<typeof serve> | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: (req) => handler(req), hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port));
  });
  closers.push(() => new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve()))));
  const gateUrl = `http://127.0.0.1:${port}`;
  const store = new SqliteSellerStore(path.join(tmp, 'meter.sqlite'));
  closers.push(() => store.close());
  const gate = createTabGate({
    config: {
      genesis: GENESIS,
      bureau: BUREAU,
      sellerToken: meter.token,
      publicUrl: gateUrl,
      payTo: meter.wallet.address,
      upstream: new URL('http://meter-upstream.local'),
      prices: parsePrices(`{"GET /v1/*": "${CCD}"}`),
      mode: 'full',
    },
    signer: sellerKeys.seller('meter'),
    bureau: node.sellerBureau(),
    store,
    relay: new HttpRelayClient({ baseUrl: FACILITATOR_URL }),
    handshakeChain: node.handshakeChain(),
    events: node.events(),
    exact: { priceMicroCcd: 19n * CCD, feePayer: sponsor.address, facilitatorUrl: FACILITATOR_URL, fetch: facilitatorFetch },
    fetch: async (input, init) => upstream.fetch(new Request(input, init)),
    clock: () => BigInt(clock.now()),
  });
  gate.watch();
  closers.push(() => gate.stop());
  handler = (req) => gate.app.fetch(req);

  const subjects = new FakeChain();
  for (const a of agents) subjects.addAgent(a.view);
  subjects.addAgent(makeAgent(meter.token, meter.owner.address, { wallet: meter.wallet.address }).view);
  const indexer = indexerClient(indexerApp({ agents: agents.map((a) => a.summary), sellers: { [meter.token.toString()]: meter.wallet.address } }));
  const seller: SellerConfig = { id: 'meter', origin: gateUrl, token: meter.token, probePath: '/v1/agents/1000' };
  const fake = new FakeClaudeClient();
  const anchors: Uint8Array[] = [];
  const network = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  const outputDir = path.join(tmp, 'scout');

  return {
    clock,
    node,
    bureau,
    scout,
    meter,
    seller,
    agents,
    fake,
    upstreamServed: upstream.served,
    anchors,
    outputDir,
    async scoutDeps() {
      const guard = new ExactGuard(fetch, network);
      const client = new OpenTabClient({
        genesis: GENESIS,
        bureau: BUREAU,
        buyerToken: scout.token,
        lineId: 1n,
        signer: buyerKeys.buyer('scout'),
        wallet: scout.wallet.signer,
        chain: node.clientChain(),
        facilitator: new HttpFacilitator({ baseUrl: FACILITATOR_URL, fetch: facilitatorFetch }),
        handshakeChain: node.handshakeChain(),
        handshakeTransport: fetchTransport({ allowPrivateHosts: true }),
        fetch: guard.fetch,
        now: clock.now,
        maxExactAmount: 25n * CCD,
      });
      const payments = new ClientPayments({ client, guard, fetch, network, state: new TabStateFile(outputDir) });
      const config = runConfig([seller]);
      await payments.restore(config.sellers);
      return {
        config,
        indexer,
        chain: subjects,
        cards: cardFetcher(agents),
        hosted: hostedBadges(),
        notary: null,
        payments,
        claude: fakeClaude(fake),
        planner: fakeAnthropic(fake),
        store: new FileReportStore(outputDir),
        anchor: {
          anchor: async (data: Uint8Array) => {
            anchors.push(data);
            return { txHash: 'ee'.repeat(32) };
          },
        },
        log: memoryLog(),
        now: clock.now,
      };
    },
    async close() {
      for (const c of closers.reverse()) await c();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}
