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
import { ccdTabExtension, createAgentApp, edgeForward, encodeAgentCard, pricedRoutes, silentLogger as quietAgent } from '@opentab/agent-kit';
import { createFacilitator, defaultPolicy, type Facilitator, Ledger, migrate, type RecoveryReport, silentLogger, type SqlClient } from '@opentab/facilitator';
import { a2aHandshakeExtension, a2aTransport, fetchTransport, gateForward, HANDSHAKE_PATH, type HandshakeBindingChoice } from '@opentab/handshake';
import { KeydClient, type KeydBuyerSigner, KeydServer, LocalKeyring } from '@opentab/keyd';
import type { PaidTool } from '@opentab/mcp/wire';
import { HttpRelayClient, type SellerRecovery, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, DEFAULT_HANDSHAKE, handshakeLimits, parsePrices, type TabGate } from '@opentab/tab-gate';
import { Hono } from 'hono';
import { FakeBureau } from './fakeBureau.js';
import { FakeNode } from './fakeNode.js';
import { type LoopCards, loopCards } from './handshakeChecks.js';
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

/** An {@link HttpServer} whose handler can be swapped and whose open connections can be cut. */
export interface SwitchableServer extends HttpServer {
  setHandler(h: Handler): void;
  /**
   * Destroys every open connection, in-flight requests included, and keeps listening: what clients
   * see when the process behind the port dies and a new one takes the port over.
   */
  dropConnections(): void;
}

/** Serves `handler` on 127.0.0.1 at a free port; the handler may be set once the URL is known. */
export async function listen(handler?: Handler): Promise<SwitchableServer> {
  let current: Handler = handler ?? (() => new Response('not ready', { status: 503 }));
  let server: ReturnType<typeof serve> | undefined;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: (req, env) => current(req, env), hostname: '127.0.0.1', port: 0 }, (info) => resolve(info.port));
  });
  const dropConnections = (): void => (server as { closeAllConnections?: () => void } | undefined)?.closeAllConnections?.();
  return {
    url: `http://127.0.0.1:${port}`,
    setHandler(h) {
      current = h;
    },
    dropConnections,
    close: () =>
      new Promise<void>((resolve) => {
        if (server === undefined) return resolve();
        server.close(() => resolve());
        // A handler a test froze on purpose never answers; its connection must not hold the close.
        dropConnections();
      }),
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
  readonly upstream: Upstream;
  readonly facilitatorUrl: string;
  /** The facilitator in service ({@link Loop.restartFacilitator} replaces it). */
  readonly facilitator: Facilitator;
  /** The facilitator's ledger, over a PGlite database that outlives facilitator restarts. */
  readonly ledger: Ledger;
  /** Seller 1's tab-gate in service ({@link Loop.restartGate1} replaces it). */
  readonly gate1: TabGate;
  readonly gate2: TabGate;
  readonly gate1Url: string;
  readonly gate2Url: string;
  /**
   * With `a2aFront`: seller 1's agent, its public origin. It serves A2A at `/a2a/v1`, relays the
   * handshake's A2A binding to gate 1 and forwards the tab routes and priced routes to it, as Meter
   * and Notary do. Null otherwise.
   */
  readonly front1Url: string | null;
  readonly clientA: OpenTabClient;
  readonly clientB: OpenTabClient;
  /**
   * Another client of buyer A or B over the same keys, wallet, chain and facilitator, whose seller
   * requests go through `fetch` (an MCP buyer proxy's `toolCallFetch`); not recorded in `wire`.
   */
  newClient(buyer: 'a' | 'b', fetch: typeof globalThis.fetch): OpenTabClient;
  /** The buyers' keyd signers (over the buyer daemon's socket), as the clients use them. */
  readonly buyerSigners: { readonly a: KeydBuyerSigner; readonly b: KeydBuyerSigner };
  /**
   * With `handshakeChecks`: every party's card served and pinned, and the adapters the gates and
   * clients run. The gates also run tab-gate's default handshake limits. Null otherwise.
   */
  readonly cards: LoopCards | null;
  /** keyd's audit logs (buyer daemon, seller daemon). */
  readonly auditLogs: readonly [string, string];
  /** Every request the buyer clients sent and the answer they got, as seen on the wire. */
  readonly wire: WireRecord[];
  /** Every request the buyer clients sent to the facilitator (an answer is null when none came). */
  readonly facilitatorWire: FacilitatorRecord[];
  /**
   * Chaos: the buyer clients' next requests to the facilitator wait before they are sent, until the
   * returned function is called (to order a resend after a restarted facilitator's recovery).
   */
  holdFacilitator(): () => void;
  /**
   * Chaos: a new facilitator process takes over the same URL, ledger database, node and accounts.
   * The process it replaces is abandoned where it stands (a chain hook may hold it forever): its
   * open connections are cut and it never runs again. Like `main.ts`, the new process runs
   * `recover()` at start; this returns its report.
   */
  restartFacilitator(): Promise<RecoveryReport>;
  /**
   * Chaos: seller 1's tab-gate restarts on the same SQLite receipt store and URL. With `crash`,
   * every open connection is cut at once and the old process never writes again (calls it was
   * serving get no answer); without it, the old gate finishes its in-flight calls first (a drain).
   * Requests that arrive meanwhile wait (as in a listen backlog). Like `main.ts`, the new process
   * runs `engine.recover()` before it serves; this returns its report.
   */
  restartGate1(opts?: { readonly crash?: boolean }): Promise<SellerRecovery>;
  close(): Promise<void>;
}

/** The fake upstream API: `GET /v1/quote?i=<n>` answers `{ quote, served }`. */
export interface Upstream extends HttpServer {
  /** Calls the API answered (fault answers excluded). */
  readonly served: () => number;
  /** Chaos: answers the upstream gives instead of the API (an MCP or API server's 429, a hang); null: the API answers. */
  fault: ((req: Request) => Response | Promise<Response> | null) | null;
}

export interface FacilitatorRecord {
  readonly path: string;
  readonly body: string | null;
  /** Null when the connection failed (no answer). */
  readonly status: number | null;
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

/** The facilitator's database: one in-process Postgres (PGlite), migrated once; it outlives restarts. */
async function database(): Promise<SqlClient> {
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
  return sql;
}

export interface LoopOptions {
  /**
   * Run the handshake's P1 checks as the hosted services do: each gate recomputes the buyer's badge,
   * checks the line owner's credentials and its own card (fresh caches per gate process), with
   * tab-gate's default rate limits; each client checks the seller's card and badge. Default off.
   */
  readonly handshakeChecks?: boolean;
  /**
   * Put seller 1 behind its agent (`Loop.front1Url`): gate 1's public URL is the agent's origin, and
   * it answers the handshake's A2A binding at the agent's `/a2a/v1` too. With `handshakeChecks`,
   * seller 1's pinned card declares that endpoint and `seller1Bindings` as its handshake bindings
   * (default `["http", "a2a"]`). Default off.
   */
  readonly a2aFront?: boolean;
  readonly seller1Bindings?: readonly string[];
  /** The buyer clients' `handshakeBinding` (default `auto`). */
  readonly handshakeBinding?: HandshakeBindingChoice;
  /** Both gates also serve these priced routes as MCP tools at `POST /mcp`. Default: no MCP endpoint. */
  readonly mcpTools?: readonly PaidTool[];
}

/**
 * Seller `p`'s agent in front of its gate, as Meter and Notary run: agent-kit's app with a TEST ONLY
 * card and A2A skill, the handshake's A2A binding relayed to the gate, and the edge forwarding the
 * tab routes and priced routes.
 */
function agentFront(p: Party, gateUrl: string, publicUrl: string): Handler {
  const card = encodeAgentCard({
    name: `loop seller ${p.token}`,
    description: 'TEST ONLY seller agent of the local loop',
    version: '1.0.0',
    supportedInterfaces: [{ url: `${publicUrl}/a2a/v1`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: {
      extensions: [ccdTabExtension({ bureau: BUREAU, handshakeUrl: `${publicUrl}${HANDSHAKE_PATH}`, termsUrl: `${publicUrl}/.well-known/ccd-tab/terms` })],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [{ id: 'quote', name: 'Quote', description: 'TEST ONLY: quotes, sold over HTTP on tabs', tags: [] }],
  });
  const app = createAgentApp({
    name: `seller-${p.token}`,
    card,
    skills: [{ id: 'quote', handle: () => ({ parts: [{ text: 'quotes are sold over HTTP on tabs' }] }) }],
    publicBaseUrl: publicUrl,
    a2a: { extensions: [a2aHandshakeExtension(gateForward({ gateUrl }))] },
    log: quietAgent,
  });
  app.all('*', edgeForward({ gateUrl, priced: pricedRoutes({ 'GET /v1/*': PRICE.toString() }) }));
  return (req, env) => app.fetch(req, env);
}

/** Starts the whole loop at {@link T0}. */
export async function startLoop(opts: LoopOptions = {}): Promise<Loop> {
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

  // The facilitator: one process at a time over one database; a restart builds a new one.
  const sql = await database();
  const newFacilitator = (): { facilitator: Facilitator; ledger: Ledger } => {
    const ledger = new Ledger(sql, () => new Date(clock.now()));
    const facilitator = createFacilitator({
      chain: node,
      ledger,
      sponsor: sponsor.signer,
      relay: relay.signer,
      // A stopped facilitator here is frozen for good and never sends again, so a new process may
      // recover its rows at once (deployed, `recoveryGraceMs` waits for a previous process).
      policy: { ...defaultPolicy(BUREAU), finalizationTimeoutMs: 5_000, recoveryGraceMs: 0 },
      log: silentLogger,
      now: clock.now,
    });
    return { facilitator, ledger };
  };
  let fac = newFacilitator();
  const facilitatorServer = await listen();
  const serveFacilitator = (f: Facilitator): void => facilitatorServer.setHandler((req) => f.app.fetch(req));
  serveFacilitator(fac.facilitator);
  closers.push(() => facilitatorServer.close());

  let served = 0;
  const api = new Hono();
  api.get('/v1/quote', (c) => {
    served++;
    return c.json({ quote: Number(c.req.query('i') ?? '0') * 7, served });
  });
  const upstreamServer = await listen();
  const upstream: Upstream = {
    url: upstreamServer.url,
    close: () => upstreamServer.close(),
    served: () => served,
    fault: null,
  };
  upstreamServer.setHandler(async (req) => (await upstream.fault?.(req)) ?? api.fetch(req));
  closers.push(() => upstreamServer.close());

  let cards: LoopCards | null = null;
  if (opts.handshakeChecks === true) {
    const cardServer = await listen();
    closers.push(() => cardServer.close());
    cards = loopCards(bureau, cardServer);
    for (const p of [buyerA, buyerB]) cards.pin(p.token, `https://buyer-${p.token}.example/a2a/v1`);
  }

  /** One tab-gate process: its own store connection, check_spend cache and event subscription. */
  interface GateProcess {
    readonly gate: TabGate;
    readonly store: SqliteSellerStore;
    /** The process's request handler; it counts the requests it is serving. */
    readonly handler: Handler;
    readonly inFlight: () => number;
  }
  interface GateSlot {
    current: GateProcess;
    readonly server: SwitchableServer;
    readonly start: () => GateProcess;
  }
  const slots: GateSlot[] = [];
  const front1 = opts.a2aFront === true ? await listen() : null;
  if (front1 !== null) closers.push(() => front1.close());
  for (const [p, key] of [[seller1, 'seller-1'], [seller2, 'seller-2']] as const) {
    const server = await listen();
    closers.push(() => server.close());
    const front = p === seller1 ? front1 : null;
    // Buyers dial the seller's public origin: its agent when it has one, else its gate. Its card
    // declares A2A there.
    const publicUrl = front?.url ?? server.url;
    cards?.pin(p.token, `${publicUrl}/a2a/v1`, front === null ? {} : { ccdTab: { binding: 'ccd-tab/v1', handshakeBindings: opts.seller1Bindings ?? ['http', 'a2a'] } });
    const storePath = path.join(tmp, `${key}.sqlite`);
    const start = (): GateProcess => {
      const store = new SqliteSellerStore(storePath);
      const gate = createTabGate({
        config: {
          genesis: GENESIS,
          bureau: BUREAU,
          sellerToken: p.token,
          publicUrl,
          ...(front === null ? {} : { handshakeA2aUrl: `${front.url}/a2a/v1` }),
          payTo: p.wallet.address,
          upstream: new URL(upstreamServer.url),
          prices: parsePrices(`{"GET /v1/*": "${PRICE}"}`),
          mode: 'full',
          ...(cards === null ? {} : { handshake: handshakeLimits(DEFAULT_HANDSHAKE) }),
          ...(opts.mcpTools === undefined ? {} : { mcp: { tools: opts.mcpTools } }),
        },
        signer: sellerKeyd.client.seller(key),
        bureau: node.sellerBureau(),
        store,
        relay: new HttpRelayClient({ baseUrl: facilitatorServer.url }),
        handshakeChain: node.handshakeChain(),
        // A new process starts with empty caches, as after a deploy.
        ...(cards === null ? {} : { handshakeChecks: cards.adapters() }),
        events: node.events(),
        clock: () => BigInt(clock.now()),
      });
      gate.watch();
      let inFlight = 0;
      const handler: Handler = async (req, env) => {
        inFlight++;
        try {
          return await gate.app.fetch(req, env);
        } finally {
          inFlight--;
        }
      };
      return { gate, store, handler, inFlight: () => inFlight };
    };
    const slot: GateSlot = { current: start(), server, start };
    server.setHandler(slot.current.handler);
    closers.push(() => {
      slot.current.gate.stop();
      slot.current.store.close();
    });
    slots.push(slot);
  }
  const [slot1, slot2] = slots as [GateSlot, GateSlot];
  front1?.setHandler(agentFront(seller1, slot1.server.url, front1.url));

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
  const facilitatorWire: FacilitatorRecord[] = [];
  let facilitatorHold: Promise<void> | null = null;
  const facilitatorFetch: typeof fetch = async (input, init) => {
    if (facilitatorHold !== null) await facilitatorHold;
    const req = new Request(input, init);
    const body = req.method === 'POST' ? await req.clone().text() : null;
    const record = { path: new URL(req.url).pathname, body, status: null as number | null };
    facilitatorWire.push(record);
    const res = await fetch(req);
    record.status = res.status;
    return res;
  };
  const facilitatorPort = new HttpFacilitator({ baseUrl: facilitatorServer.url, fetch: facilitatorFetch });
  const buyerChecks = cards?.adapters() ?? null;
  const client = (p: Party, lineId: bigint, signer: KeydBuyerSigner, sellerFetch: typeof fetch = recordingFetch): OpenTabClient =>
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
      a2aHandshakeTransport: a2aTransport({ allowPrivateHosts: true }),
      ...(opts.handshakeBinding === undefined ? {} : { handshakeBinding: opts.handshakeBinding }),
      ...(buyerChecks === null ? {} : { cards: buyerChecks.cards, badges: buyerChecks.badges }),
      fetch: sellerFetch,
      now: clock.now,
      // TEST ONLY: the loop's sellers listen on http://127.0.0.1.
      allowPrivateHosts: true,
      // A redemption whose answer was lost is resent quickly here (the default waits are seconds).
      reconcile: { delayMs: 20, maxDelayMs: 200 },
    });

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
    upstream,
    facilitatorUrl: facilitatorServer.url,
    get facilitator() {
      return fac.facilitator;
    },
    get ledger() {
      return fac.ledger;
    },
    get gate1() {
      return slot1.current.gate;
    },
    get gate2() {
      return slot2.current.gate;
    },
    gate1Url: slot1.server.url,
    gate2Url: slot2.server.url,
    front1Url: front1?.url ?? null,
    clientA: client(buyerA, lineA, buyerKeyd.client.buyer('buyer-a')),
    clientB: client(buyerB, lineB, buyerKeyd.client.buyer('buyer-b')),
    newClient: (buyer, sellerFetch) =>
      buyer === 'a' ? client(buyerA, lineA, buyerKeyd.client.buyer('buyer-a'), sellerFetch) : client(buyerB, lineB, buyerKeyd.client.buyer('buyer-b'), sellerFetch),
    buyerSigners: { a: buyerKeyd.client.buyer('buyer-a'), b: buyerKeyd.client.buyer('buyer-b') },
    cards,
    auditLogs: [buyerKeyd.audit, sellerKeyd.audit],
    wire,
    facilitatorWire,
    holdFacilitator() {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      facilitatorHold = held;
      return () => {
        if (facilitatorHold === held) facilitatorHold = null;
        release();
      };
    },
    async restartFacilitator() {
      // The old process is gone: nothing routes to it and its connections are cut. Whatever it
      // was doing stays frozen where a chain hook holds it.
      fac = newFacilitator();
      serveFacilitator(fac.facilitator);
      facilitatorServer.dropConnections();
      return fac.facilitator.recover();
    },
    async restartGate1(opts = {}) {
      const old = slot1.current;
      // New requests wait (as in the listen backlog) until the new process serves.
      let ready!: () => void;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      slot1.server.setHandler(async (req, env) => {
        await started;
        return slot1.current.handler(req, env);
      });
      if (opts.crash === true) {
        // Killed: its open connections are cut at once, so calls in flight never get an answer
        // from it, and it writes nothing more (its store connection is gone; a call it was serving
        // fails at its next store write).
        slot1.server.dropConnections();
      } else {
        // Drained: the old process finishes the calls it is serving.
        while (old.inFlight() > 0) await new Promise((r) => setTimeout(r, 5));
      }
      old.gate.stop();
      old.store.close();
      const next = slot1.start();
      // As main.ts does: the calls the old process left in flight are released before serving.
      const recovery = await next.gate.engine.recover();
      slot1.current = next;
      slot1.server.setHandler(next.handler);
      ready();
      return recovery;
    },
    async close() {
      for (const close of closers.reverse()) await close();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}
