/**
 * The local services of a run, each with its real code over real HTTP on 127.0.0.1, against the
 * live chain:
 *
 * - the facilitator (services/facilitator: sponsor SPONSOR, relay SPONSOR2), with its ledger in an
 *   in-process Postgres (PGlite);
 * - a small upstream API (`GET /v1/quote`);
 * - one tab-gate per CI seller (services/tab-gate, full mode, x402 `exact` offered too), each with
 *   its own SQLite receipt store, its seller key in keyd, the finalized-block watcher on the public
 *   node, and the default reporter relaying through the facilitator; with the handshake's P1 checks
 *   when the run turns them on (p1.ts). Seller 1's also answers the handshake's A2A binding relayed
 *   by its agent front (front.ts) and serves the `quote` MCP tool at `POST /mcp`;
 * - the buyer clients (@opentab/client) of the CI line, signing through keyd and paying from
 *   CI_WALLET: one dials the handshake's HTTP binding, the other its A2A binding (tab B), and both
 *   send a tool call to an origin with an MCP connection (`routeMcp`) as an MCP `tools/call`.
 */
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { serve } from '@hono/node-server';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { GrpcClientChain, HttpFacilitator, OpenTabClient, SponsoredSender } from '@opentab/client';
import { TESTNET_CIS8, TESTNET_CIS8004, testnetGenesis } from '@opentab/codec';
import { createFacilitator, defaultPolicy, GrpcChain, Ledger, loadKeyFileSigner, migrate, type SqlClient } from '@opentab/facilitator';
import { a2aTransport, fetchTransport, type HandshakeTransport, registryChain } from '@opentab/handshake';
import { type KeydBuyerSigner, KeyFileAccountSigner, type SellerSigner } from '@opentab/keyd';
import { type SellerTools, toolCallFetch } from '@opentab/mcp';
import { RegistryReader } from '@opentab/registry';
import { type ChainEventSourceStats, FinalizedBlockWatcher, GrpcBureauReader, HttpRelayClient, type ReportOutcome, SqliteSellerStore } from '@opentab/seller';
import { createTabGate, type HandshakeChecks, type HandshakeLimits, type McpConfig, parsePrices, type TabGate } from '@opentab/tab-gate';
import { Hono } from 'hono';
import { ACCOUNTS, BUREAU, BUYER, EXACT_PRICE, PRICES } from './config.js';
import type { WireRecord } from './evidence.js';
import { log } from './expect.js';

export interface HttpServer {
  readonly url: string;
  close(): Promise<void>;
}

type Handler = (req: Request, env: unknown) => Response | Promise<Response>;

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

/** The facilitator's ledger in PGlite (in-process Postgres), migrated with the real migrations. */
async function pgliteLedger(): Promise<Ledger> {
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
  return new Ledger(sql);
}

export interface FacilitatorHandle extends HttpServer {
  readonly sponsor: string;
  readonly relay: string;
}

/** Starts the facilitator over the live chain; the key files are read by path and stay in its signers. */
export async function startFacilitator(o: {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly sponsorKeyFile: string;
  readonly relayKeyFile: string;
}): Promise<FacilitatorHandle> {
  const sponsor = await loadKeyFileSigner(o.sponsorKeyFile);
  const relay = await loadKeyFileSigner(o.relayKeyFile);
  if (sponsor.address !== ACCOUNTS.SPONSOR) throw new Error(`the sponsor key file is not SPONSOR's (${sponsor.address})`);
  if (relay.address !== ACCOUNTS.SPONSOR2) throw new Error(`the relay key file is not SPONSOR2's (${relay.address})`);
  const chain = new GrpcChain(o.grpc, { bureau: BUREAU, registry: new RegistryReader(o.grpc) });
  const { app } = createFacilitator({
    chain,
    ledger: await pgliteLedger(),
    sponsor,
    relay,
    // The production policy, with daily EUR budgets sized for a few CI runs a day (a testnet
    // bureau transaction costs about 15-25 CCD in fees at testnet rates).
    policy: { ...defaultPolicy(BUREAU), ownerDailyMicroEur: 25_000_000n, sponsorDailyMicroEur: 60_000_000n, relayDailyMicroEur: 10_000_000n, finalizationTimeoutMs: 120_000 },
    log: (level, msg, fields) => log(`facilitator ${level}: ${msg}`, fields ?? {}),
  });
  const server = await listen((req) => app.fetch(req));
  log('facilitator listening', { url: server.url, sponsor: sponsor.address, relay: relay.address });
  return { ...server, sponsor: sponsor.address, relay: relay.address };
}

/** The upstream API behind the gates. */
export async function startUpstream(): Promise<HttpServer & { served(): number }> {
  let served = 0;
  const api = new Hono();
  api.get('/v1/quote', (c) => {
    served++;
    return c.json({ quote: Number(c.req.query('i') ?? '0') * 7, served, note: 'OpenTab CI upstream (testnet golden path)' });
  });
  const server = await listen((req) => api.fetch(req));
  return { ...server, served: () => served };
}

export interface GateHandle {
  readonly gate: TabGate;
  readonly url: string;
  readonly reports: ReportOutcome[];
  /** The finalized-block watcher's counters: the last block whose events the gate's cache has applied. */
  watcherStats(): ChainEventSourceStats;
  close(): Promise<void>;
}

/** Starts seller `sellerToken`'s tab-gate in full mode in front of `upstreamUrl`. */
export async function startGate(o: {
  /** The gate's price table (default PRICES; seller 3 uses CAP_PRICES). */
  readonly prices?: Readonly<Record<string, string>>;
  readonly grpc: ConcordiumGRPCNodeClient;
  /**
   * The client the finalized-block watcher streams over. The web-sdk applies a client's call
   * deadline to server streams too, so a stream on the 30 s read client is cut every 30 s; this one
   * has a long deadline.
   */
  readonly streamGrpc: ConcordiumGRPCNodeClient;
  readonly sellerToken: bigint;
  readonly payTo: string;
  readonly signer: SellerSigner;
  readonly storePath: string;
  readonly upstreamUrl: string;
  readonly facilitatorUrl: string;
  /** The handshake's P1 checks and rate limits (p1.ts); absent: the P0 handshake only. */
  readonly p1?: { readonly checks: HandshakeChecks; readonly limits: HandshakeLimits };
  /** The seller agent's A2A endpoint (front.ts) whose hellos this gate answers too (`HANDSHAKE_A2A_URL`). */
  readonly handshakeA2aUrl?: string;
  /** Priced routes served as MCP tools at `POST /mcp` (`MCP_TOOLS`). */
  readonly mcp?: McpConfig;
}): Promise<GateHandle> {
  const server = await listen();
  const store = new SqliteSellerStore(o.storePath);
  const reports: ReportOutcome[] = [];
  const events = new FinalizedBlockWatcher(o.streamGrpc, { bureau: BUREAU, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 }, {
    onError: (e) => log('watcher reconnect', { seller: o.sellerToken, error: e instanceof Error ? e.message : String(e) }),
  });
  const gate = createTabGate({
    config: {
      genesis: testnetGenesis(),
      bureau: BUREAU,
      sellerToken: o.sellerToken,
      publicUrl: server.url,
      payTo: o.payTo,
      upstream: new URL(o.upstreamUrl),
      prices: parsePrices(JSON.stringify(o.prices ?? PRICES)),
      mode: 'full',
      ...(o.p1 === undefined ? {} : { handshake: o.p1.limits }),
      ...(o.handshakeA2aUrl === undefined ? {} : { handshakeA2aUrl: o.handshakeA2aUrl }),
      ...(o.mcp === undefined ? {} : { mcp: o.mcp }),
    },
    signer: o.signer,
    bureau: new GrpcBureauReader(o.grpc, BUREAU),
    store,
    relay: new HttpRelayClient({ baseUrl: o.facilitatorUrl, timeoutMs: 180_000 }),
    handshakeChain: registryChain({ client: o.grpc, bureau: BUREAU }),
    ...(o.p1 === undefined ? {} : { handshakeChecks: o.p1.checks }),
    events,
    exact: { priceMicroCcd: EXACT_PRICE, feePayer: ACCOUNTS.SPONSOR, facilitatorUrl: o.facilitatorUrl, fetch },
    onReport: (r) => {
      reports.push(r);
      if (r.kind !== 'skipped') log('reporter', { seller: o.sellerToken, ...r });
    },
  });
  gate.watch();
  server.setHandler((req, env) => gate.app.fetch(req, env as never));
  log('tab-gate listening', {
    seller: o.sellerToken,
    url: server.url,
    store: path.basename(o.storePath),
    ...(o.handshakeA2aUrl === undefined ? {} : { handshakeA2aUrl: o.handshakeA2aUrl }),
    ...(o.mcp === undefined ? {} : { mcpTools: o.mcp.tools.map((t) => t.name) }),
  });
  return {
    gate,
    url: server.url,
    reports,
    watcherStats: () => events.stats,
    async close() {
      gate.stop();
      await server.close();
      store.close();
    },
  };
}

/** Whether `req` is a buyer's `POST /tab/:id/close` (the request that collects a CloseAck). */
export function isCloseRequest(req: Request): boolean {
  return req.method === 'POST' && /^\/tab\/(0|[1-9][0-9]*)\/close$/.test(new URL(req.url).pathname);
}

/**
 * A fetch that, while `withhold()` is true, never sends a buyer's `POST /tab/:id/close` and fails it
 * as a network error instead; every other request goes to `inner`. The client then settles without
 * a CloseAck (it never depends on one), which is how the cap-step leg makes an unacked settlement.
 */
export function withholdingFetch(inner: typeof fetch, withhold: () => boolean): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    if (withhold() && isCloseRequest(req)) throw new TypeError('close withheld by the runner: this settlement goes without a CloseAck');
    return inner(req);
  };
}

/**
 * A fetch that records every request and answer (the evidence is rebuilt from it), sending through
 * `inner`. A request with a body (an MCP tool call's JCS arguments) is recorded with it, so the
 * receipt log can recompute the voucher's `request_hash`.
 */
export function recordingFetch(wire: WireRecord[], inner: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const req = new Request(input, init);
    const requestBody = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.clone().arrayBuffer());
    const res = await inner(req);
    const copy = res.clone();
    wire.push({
      url: req.url,
      method: req.method,
      paymentSignature: req.headers.get('PAYMENT-SIGNATURE'),
      status: res.status,
      paymentResponse: res.headers.get('PAYMENT-RESPONSE'),
      body: new Uint8Array(await copy.arrayBuffer()),
      ...(requestBody === null ? {} : { requestBody }),
    });
    return res;
  };
}

/**
 * A fetch that sends a request to an origin with an MCP connection in `routes` through @opentab/mcp's
 * `toolCallFetch` (a `<origin>/mcp/tools/<name>` request becomes a `tools/call` on that connection,
 * its voucher in `_meta["x402/payment"]`, and the tool result comes back as tab-gate's HTTP answer),
 * and everything else to `base`.
 */
export function mcpRoutingFetch(routes: ReadonlyMap<string, SellerTools>, base: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const req = new Request(input, init);
    const origin = new URL(req.url).origin;
    const seller = routes.get(origin);
    return seller === undefined ? base(req) : toolCallFetch(origin, seller, base)(req);
  };
}

/** One handshake exchange as sent and answered (for the curl-reproducible refusal). */
export interface HandshakeExchange {
  readonly url: string;
  readonly requestBody: string;
  readonly status: number;
  readonly responseBody: string;
  readonly at: number;
}

/** Wraps a handshake transport so every exchange is kept. */
export function recordingTransport(inner: HandshakeTransport, out: HandshakeExchange[]): HandshakeTransport {
  return {
    async post(url, body, opts) {
      const res = await inner.post(url, body, opts);
      out.push({ url, requestBody: body, status: res.status, responseBody: new TextDecoder().decode(res.body), at: Date.now() });
      return res;
    },
  };
}

export interface BuyerHandle {
  /** The buyer over the handshake's HTTP binding (the default; tabs A and D, the refusal at seller 2). */
  readonly client: OpenTabClient;
  /**
   * The same buyer (keys, wallet, chain, facilitator and wire) over the handshake's A2A binding: it
   * dials `<origin>/a2a/v1` (tab B, through seller 1's agent front).
   */
  readonly a2aClient: OpenTabClient;
  readonly wallet: KeyFileAccountSigner;
  readonly wire: WireRecord[];
  /** Every hello sent over the HTTP binding, with its answer (the companion's curl of the refusal at seller 2 is made from one). */
  readonly handshakes: HandshakeExchange[];
  /** While set, the client's close requests are withheld, so its settlements carry no CloseAck. */
  withholdCloseAck: boolean;
  /** Sends both clients' `<origin>/mcp/tools/<name>` requests as `tools/call`s on `seller` (recorded on the wire like any paid call). */
  routeMcp(origin: string, seller: SellerTools): void;
}

/**
 * The buyer client of line `lineId`: keyd's line key, the agent wallet's key file, the local
 * facilitator. The buyer is the CI probe 1307 (CI_WALLET) unless `buyer` names another CI agent.
 */
export async function startBuyer(o: {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly lineId: bigint;
  readonly signer: KeydBuyerSigner;
  readonly walletKeyFile: string;
  readonly facilitatorUrl: string;
  readonly buyer?: { readonly token: bigint; readonly wallet: string };
}): Promise<BuyerHandle> {
  const buyer = o.buyer ?? { token: BUYER.token, wallet: BUYER.wallet };
  const wallet = await KeyFileAccountSigner.fromFile(o.walletKeyFile);
  if (wallet.address !== buyer.wallet) {
    wallet.destroy();
    throw new Error(`the wallet key file is not the buyer wallet's (${wallet.address})`);
  }
  const wire: WireRecord[] = [];
  const handshakes: HandshakeExchange[] = [];
  const mcpRoutes = new Map<string, SellerTools>();
  const handle: { withholdCloseAck: boolean } = { withholdCloseAck: false };
  const common = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    buyerToken: buyer.token,
    lineId: o.lineId,
    signer: o.signer,
    wallet,
    chain: new GrpcClientChain(o.grpc, { bureau: BUREAU }),
    facilitator: new HttpFacilitator({ baseUrl: o.facilitatorUrl, timeoutMs: 180_000 }),
    handshakeChain: registryChain({ client: o.grpc, bureau: BUREAU }),
    handshakeTransport: recordingTransport(fetchTransport({ allowPrivateHosts: true }), handshakes),
    fetch: withholdingFetch(recordingFetch(wire, mcpRoutingFetch(mcpRoutes)), () => handle.withholdCloseAck),
    maxExactAmount: EXACT_PRICE,
    // The run's sellers are its own local tab-gates and agent front on http://127.0.0.1.
    allowPrivateHosts: true,
  };
  const client = new OpenTabClient(common);
  // The binding is a client option. `auto` would read the seller's card only through `cards` (the
  // registry's agent_uri and metadata hash), and the CI sellers' registered cards are placeholders,
  // so this client is told `a2a`. Each client has its own sponsored sender for the one wallet; the
  // run never has both send at once (each reads the wallet's next nonce before it signs).
  const a2aClient = new OpenTabClient({
    ...common,
    handshakeBinding: 'a2a',
    a2aHandshakeTransport: a2aTransport({ allowPrivateHosts: true }),
  });
  return Object.assign(handle, {
    client,
    a2aClient,
    wallet,
    wire,
    handshakes,
    routeMcp: (origin: string, seller: SellerTools) => void mcpRoutes.set(new URL(origin).origin, seller),
  });
}

/** A sender of sponsored bureau updates for another wallet (the seller wallet's closeTab). */
export function sponsoredSender(grpc: ConcordiumGRPCNodeClient, facilitatorUrl: string): SponsoredSender {
  return new SponsoredSender({
    chain: new GrpcClientChain(grpc, { bureau: BUREAU }),
    facilitator: new HttpFacilitator({ baseUrl: facilitatorUrl, timeoutMs: 180_000 }),
    bureau: BUREAU,
    now: Date.now,
  });
}
