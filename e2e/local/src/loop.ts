/**
 * Assembles the local loop: every service with its real code, over real HTTP and a real keyd Unix
 * socket, around the {@link FakeBureau} and {@link FakeNode}. TEST ONLY.
 *
 * - two keyd daemons (buyer keys and seller keys), each on its own socket in a 0700 temp directory,
 *   with durable lane state and a hash-chained audit log;
 * - the facilitator (sponsor, redemption, relay) on a PGlite ledger;
 * - a fake upstream API;
 * - two tab-gates in full mode (sellers 201 and 202), each with its own SQLite receipt store;
 * - the buyer clients of two lines (A and B).
 *
 * All protocol clocks read one shared fake clock, so a test can move time across cycle, grace and
 * report-window boundaries; cache TTLs and timeouts keep real time.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { serve } from '@hono/node-server';
import { HttpFacilitator, OpenTabClient } from '@opentab/client';
import {
  type AgentView,
  contractAddress,
  type ContractAddress,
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
import { createFacilitator, defaultPolicy, Ledger, migrate, silentLogger, type SqlClient } from '@opentab/facilitator';
import { fetchTransport } from '@opentab/handshake';
import { KeydClient, type KeydBuyerSigner, KeydServer, LocalKeyring } from '@opentab/keyd';
import { HttpRelayClient, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, parsePrices, type TabGate } from '@opentab/tab-gate';
import { Hono } from 'hono';
import { FakeBureau } from './fakeBureau.js';
import { FakeNode } from './fakeNode.js';
import { testAccount, testSeed, type TestAccount } from './world.js';

export const CCD = 1_000_000n;
/** 18 Nov 2026, 12:00 UTC. */
export const T0 = Date.UTC(2026, 10, 18, 12);
export const BUREAU: ContractAddress = contractAddress(9100n, 0n);
export const GENESIS = testnetGenesis();
export const SETTLE_WINDOW_MS = 60_000n;
/** Price of one upstream call, microCCD. */
export const PRICE = 1_000n;

/** A mutable clock all protocol code reads. */
export class FakeClock {
  ms: number;

  constructor(ms: number) {
    this.ms = ms;
  }

  readonly now = (): number => this.ms;

  advance(ms: number | bigint): void {
    this.ms += Number(ms);
  }
}

export interface HttpServer {
  readonly url: string;
  close(): Promise<void>;
}

/** A request handler of an HTTP server; `env` carries the node socket (for per-source limits). */
export type Handler = (req: Request, env: unknown) => Response | Promise<Response>;

/** Serves `handler` on 127.0.0.1 at a free port; the handler may be set once the URL is known. */
export async function listen(handler?: Handler): Promise<HttpServer & { setHandler(h: Handler): void }> {
  let current: Handler = handler ?? (() => new Response('not ready', { status: 503 }));
  let server: ReturnType<typeof serve> | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: (req, env) => current(req, env), hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    setHandler(h) {
      current = h;
    },
    close: () => new Promise<void>((resolve) => (server === undefined ? resolve() : server.close(() => resolve()))),
  };
}

/** A party of the loop: its agent token, owner and wallet accounts, and session key. */
export interface Party {
  readonly token: bigint;
  readonly owner: TestAccount;
  readonly wallet: TestAccount;
  readonly seed: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly keyId: ExternalKeyId;
}

function party(label: string, token: bigint): Party {
  const seed = testSeed(`session key ${label}`);
  const publicKey = ed25519PublicKey(seed);
  return {
    token,
    owner: testAccount(`${label} owner`),
    wallet: testAccount(`${label} wallet`),
    seed,
    publicKey,
    keyId: ed25519KeyId(publicKey),
  };
}

export interface Loop {
  readonly clock: FakeClock;
  readonly bureau: FakeBureau;
  readonly node: FakeNode;
  readonly sponsor: TestAccount;
  readonly relay: TestAccount;
  readonly buyerA: Party;
  readonly buyerB: Party;
  readonly seller1: Party;
  readonly seller2: Party;
  readonly lineA: bigint;
  readonly lineB: bigint;
  readonly upstream: HttpServer & { readonly served: () => number };
  readonly facilitatorUrl: string;
  readonly gate1: TabGate;
  readonly gate2: TabGate;
  readonly gate1Url: string;
  readonly gate2Url: string;
  readonly clientA: OpenTabClient;
  readonly clientB: OpenTabClient;
  /** keyd's audit logs (buyer daemon, seller daemon). */
  readonly auditLogs: readonly [string, string];
  /** Every request the buyer clients sent and the answer they got, as seen on the wire. */
  readonly wire: WireRecord[];
  close(): Promise<void>;
}

export interface WireRecord {
  readonly url: string;
  readonly method: string;
  readonly paymentSignature: string | null;
  readonly status: number;
  readonly paymentResponse: string | null;
  readonly body: Uint8Array;
}

function agent(p: Party, now: bigint): AgentView {
  return {
    tokenId: p.token,
    ownerAccount: p.owner.raw,
    agentUri: null,
    metadataHash: null,
    externalReference: null,
    agentWallet: p.wallet.raw,
    status: 'Active',
    registeredAt: now,
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
  };
}

function line(p: Party, now: bigint): LineView {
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

function seller(p: Party, now: bigint): SellerView {
  return {
    owner: p.owner.raw,
    wallet: p.wallet.raw,
    idp: 0,
    createdAt: now - 365n * 86_400_000n,
    sessionKey: p.keyId,
    policy: {
      maxTabLimit: 200n * CCD,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 100,
      priceScheduleHash: sha256(utf8(`price schedule of ${p.token}`)),
      admitBadgeInvalid: false,
    },
    registeredAt: now - 86_400_000n,
    day: now / 86_400_000n,
    tabsToday: 0,
  };
}

/** Starts a keyd daemon on a socket in `dir`; returns its client and a closer. */
async function daemon(
  dir: string,
  keys: { name: string; role: 'buyer' | 'seller'; seed: Uint8Array }[],
  node: FakeNode,
  clock: FakeClock,
): Promise<{ client: KeydClient; audit: string; close(): Promise<void> }> {
  await mkdir(dir, { mode: 0o700 });
  const audit = path.join(dir, 'audit.jsonl');
  const keyring = await LocalKeyring.open({
    keys,
    bureau: BUREAU,
    genesis: GENESIS,
    tabs: node.tabDirectory(),
    stateDir: path.join(dir, 'state'),
    auditLog: audit,
    now: clock.now,
  });
  const socketPath = path.join(dir, 'run', 'keyd.sock');
  const server = await KeydServer.listen({ socketPath, backend: keyring.backend() });
  const client = new KeydClient({ socketPath });
  return {
    client,
    audit,
    async close() {
      client.close();
      await server.close();
      await keyring.close();
    },
  };
}

async function ledger(clock: FakeClock): Promise<Ledger> {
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
  return new Ledger(sql, () => new Date(clock.now()));
}

/** Starts the whole loop at {@link T0}. */
export async function startLoop(): Promise<Loop> {
  const clock = new FakeClock(T0);
  const now = BigInt(T0);
  const tmp = await mkdtemp(path.join(tmpdir(), 'ote-'));
  const closers: (() => Promise<void> | void)[] = [];

  const bureau = new FakeBureau({ genesis: GENESIS, address: BUREAU, maxLanes: 16, settleWindowMs: SETTLE_WINDOW_MS, flagTtlMs: 7n * 86_400_000n });
  const node = new FakeNode(bureau, clock.now);
  const sponsor = testAccount('sponsor');
  const relay = testAccount('relay');
  const buyerA = party('buyer A', 101n);
  const buyerB = party('buyer B', 102n);
  const seller1 = party('seller 1', 201n);
  const seller2 = party('seller 2', 202n);
  node.addAccount(sponsor, 1_000n * CCD);
  node.addAccount(relay, 1_000n * CCD);
  for (const p of [buyerA, buyerB, seller1, seller2]) {
    node.addAccount(p.owner, 10n * CCD);
    node.addAccount(p.wallet, p === buyerA || p === buyerB ? 100n * CCD : 0n);
    bureau.setAgent(agent(p, now));
    bureau.bindKey({ owner: p.owner.raw, externalKey: p.keyId, proofScheme: PROOF_SCHEME_SOLANA_ED25519, metadata: [], status: 'Active', lastUpdated: now });
  }
  bureau.setSeller(seller1.token, seller(seller1, now));
  bureau.setSeller(seller2.token, seller(seller2, now));
  const lineA = 1n;
  const lineB = 2n;
  bureau.setLine(lineA, line(buyerA, now));
  bureau.setLine(lineB, line(buyerB, now));

  const buyerKeyd = await daemon(path.join(tmp, 'b'), [
    { name: 'buyer-a', role: 'buyer', seed: buyerA.seed },
    { name: 'buyer-b', role: 'buyer', seed: buyerB.seed },
  ], node, clock);
  closers.push(() => buyerKeyd.close());
  const sellerKeyd = await daemon(path.join(tmp, 's'), [
    { name: 'seller-1', role: 'seller', seed: seller1.seed },
    { name: 'seller-2', role: 'seller', seed: seller2.seed },
  ], node, clock);
  closers.push(() => sellerKeyd.close());

  const facilitator = createFacilitator({
    chain: node,
    ledger: await ledger(clock),
    sponsor: sponsor.signer,
    relay: relay.signer,
    policy: { ...defaultPolicy(BUREAU), finalizationTimeoutMs: 5_000 },
    log: silentLogger,
    now: clock.now,
  });
  const facilitatorServer = await listen((req) => facilitator.app.fetch(req));
  closers.push(() => facilitatorServer.close());

  let served = 0;
  const api = new Hono();
  api.get('/v1/quote', (c) => {
    served++;
    return c.json({ quote: Number(c.req.query('i') ?? '0') * 7, served });
  });
  const upstreamServer = await listen((req) => api.fetch(req));
  closers.push(() => upstreamServer.close());

  const gates: { gate: TabGate; url: string }[] = [];
  for (const [p, key] of [[seller1, 'seller-1'], [seller2, 'seller-2']] as const) {
    const server = await listen();
    closers.push(() => server.close());
    const store = new SqliteSellerStore(path.join(tmp, `${key}.sqlite`));
    closers.push(() => store.close());
    const gate = createTabGate({
      config: {
        genesis: GENESIS,
        bureau: BUREAU,
        sellerToken: p.token,
        publicUrl: server.url,
        payTo: p.wallet.address,
        upstream: new URL(upstreamServer.url),
        prices: parsePrices(`{"GET /v1/*": "${PRICE}"}`),
        mode: 'full',
      },
      signer: sellerKeyd.client.seller(key),
      bureau: node.sellerBureau(),
      store,
      relay: new HttpRelayClient({ baseUrl: facilitatorServer.url }),
      handshakeChain: node.handshakeChain(),
      events: node.events(),
      clock: () => BigInt(clock.now()),
    });
    gate.watch();
    closers.push(() => gate.stop());
    server.setHandler((req, env) => gate.app.fetch(req, env));
    gates.push({ gate, url: server.url });
  }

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
  const client = (p: Party, lineId: bigint, signer: KeydBuyerSigner): OpenTabClient =>
    new OpenTabClient({
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: p.token,
      lineId,
      signer,
      wallet: p.wallet.signer,
      chain: node.clientChain(),
      facilitator: facilitatorPort,
      handshakeChain: node.handshakeChain(),
      handshakeTransport: fetchTransport({ allowPrivateHosts: true }),
      fetch: recordingFetch,
      now: clock.now,
    });

  const [g1, g2] = gates as [{ gate: TabGate; url: string }, { gate: TabGate; url: string }];
  return {
    clock,
    bureau,
    node,
    sponsor,
    relay,
    buyerA,
    buyerB,
    seller1,
    seller2,
    lineA,
    lineB,
    upstream: { ...upstreamServer, served: () => served },
    facilitatorUrl: facilitatorServer.url,
    gate1: g1.gate,
    gate2: g2.gate,
    gate1Url: g1.url,
    gate2Url: g2.url,
    clientA: client(buyerA, lineA, buyerKeyd.client.buyer('buyer-a')),
    clientB: client(buyerB, lineB, buyerKeyd.client.buyer('buyer-b')),
    auditLogs: [buyerKeyd.audit, sellerKeyd.audit],
    wire,
    async close() {
      for (const close of closers.reverse()) await close();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}
