/**
 * tab-gate: puts any HTTP API on OpenTab tabs. One Hono app over ports:
 *
 * - `POST /.well-known/ccd-tab/handshake`: the seller side of the handshake (@opentab/handshake),
 *   for the HTTP binding and for the hellos the agent's A2A endpoint relays (`handshakeA2aUrl`);
 * - `GET /.well-known/ccd-tab/terms`: the terms document whose hash every agreement carries;
 * - `POST /tab/:id/close`, `GET /tab/:id`: CloseAckV1 or a corrective snapshot, and the tab's
 *   receipted / settled / due amounts (the "settlement due" signal);
 * - every other route: priced by the price table, paid by a voucher (@opentab/seller middleware:
 *   voucher checks, check_spend, PastDue, ReceiptV1) or by x402 `exact` through the facilitator,
 *   then proxied to the upstream API;
 * - `POST /mcp` (with `mcp` tools configured): the priced routes as MCP tools, each call paid by a
 *   voucher or an exact payment in `_meta["x402/payment"]` through the same middlewares (`mcp.ts`);
 * - `GET /healthz`, `GET /metrics` (handshake latency by outcome, and the timings of its checks
 *   and chain reads: `handshake.ts`).
 *
 * With `aauth` configured, a request that presents an AAuth agent token is verified and the
 * agent named to the upstream (`aauth.ts`); nothing else changes, with it or without it.
 *
 * Every answer carries API_SECURITY_HEADERS (an upstream's own value of one is kept).
 *
 * The reporter submits reportDefault through the facilitator relay once a cycle's report window
 * opens; a chain event source (finalized-block watcher) invalidates the check_spend cache.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AAuthVerifier } from '@opentab/aauth';
import { caip2FromGenesis, type ContractAddress, MAX_LANES, TESTNET_CIS8004 } from '@opentab/codec';
import {
  createHandshakeHandler,
  HANDSHAKE_PATH,
  type HandshakeChain,
  handshakeHonoHandler,
  HandshakeResponder,
  type HandshakeObservation,
  type LocalPolicy,
  type RateLimitOptions,
  type OwnerBudgetStore,
  type ReplayStore,
} from '@opentab/handshake';
import {
  type BureauPort,
  BATCH_SETTLEMENT_SCHEME,
  CHARGE_HEADER,
  type ChainEventSource,
  decodePaymentHeader,
  type Clock,
  DefaultReporter,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  parseTabPayment,
  type ReportOutcome,
  type RelayPort,
  SellerEngine,
  sellerConfig,
  type SellerSigner,
  type SellerStore,
  SpendGate,
  systemClock,
  tabCloseHandler,
  tabPayment,
  type TabPaymentEnv,
  tabStatusHandler,
} from '@opentab/seller';
import { type Context, Hono } from 'hono';
import type { PaymentRequirements } from '@x402/core/types';
import { MCP_PATH } from '@opentab/mcp/wire';
import { GateAAuth, type GateAAuthConfig } from './aauth.js';
import { clientSource } from './clientAddress.js';
import { exactPayload, exactPayment, type ExactOffer, ExactPaymentLog, exactRequirement } from './exact.js';
import { type HandshakeChecks, type HandshakeLimits, proxyModeOfLimits, timedChain, timedChecks } from './handshake.js';
import { type McpConfig, mcpHandler } from './mcp.js';
import { Metrics } from './metrics.js';
import { maxPrice, minPrice, type PriceRule, priceOf } from './prices.js';
import { DEFAULT_MAX_REQUEST_BYTES, forward } from './proxy.js';
import { RecentTabs, RefusalLimiter, REFUSED_STATUSES } from './refusals.js';
import { TERMS_PATH, termsDocument } from './terms.js';

export type TabGateMode = 'full' | 'passthrough';

export interface TabGateConfig {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  /** Public origin buyers dial, e.g. `https://api.example`; the handshake URL is under it. */
  readonly publicUrl: string;
  /** The seller's registry agentWallet (Base58Check): the 402's `payTo`. */
  readonly payTo: string;
  readonly upstream: URL;
  readonly prices: readonly PriceRule[];
  /** `full`: every priced route needs a payment here. `passthrough`: unpaid calls go to the upstream's own x402. */
  readonly mode: TabGateMode;
  /** Passthrough only: the secret tab-paid calls carry to the upstream. */
  readonly passthroughSecret?: string;
  /** Upstream timeout. Default 30 s. */
  readonly upstreamTimeoutMs?: number;
  /**
   * A tab call in flight longer than this is stale (the seller's `pendingTimeoutMs`): a replay of
   * its voucher is served again. Default {@link pendingTimeoutFor}(upstreamTimeoutMs); it must be
   * above `upstreamTimeoutMs`, or a call still running could be served twice.
   */
  readonly pendingTimeoutMs?: number;
  /**
   * The most a tab may owe in charges no voucher acknowledges yet, microCCD (the seller's
   * `maxUnproven`): the last receipt of each lane, which no voucher proves until the buyer calls
   * on that lane again. A call that would pass it is refused `409 unproven_limit`, uncharged.
   * Default {@link defaultMaxUnproven}; null: no bound. It must be at least the highest price.
   */
  readonly maxUnprovenMicroCcd?: bigint | null;
  /** Largest request body read and forwarded, paid or not. Default 1 MiB. */
  readonly maxRequestBytes?: number;
  readonly maxClockSkewMs?: number;
  readonly termsConditions?: string;
  /** Rate limits of the handshake route and how every per-client limit finds the client (`handshake.ts`). Default: none. */
  readonly handshake?: HandshakeLimits;
  /**
   * Refused paid, status and close requests per client (`refusals.ts`): each takes a token before
   * any chain read and gives it back once admitted or not refused; a client with none left is
   * answered `429 rate_limited`. Default: none.
   */
  readonly paidRefusalLimit?: RateLimitOptions;
  /**
   * Tab ids more than this above the highest tab id the gate knows exists are refused as unknown
   * with no chain read (the seller's `maxTabIdAhead`). Default {@link DEFAULT_GATE_MAX_TAB_ID_AHEAD}.
   */
  readonly maxTabIdAhead?: bigint;
  /**
   * The seller agent's A2A endpoint, when the agent serves the handshake's A2A binding (spec §5.1)
   * and relays each hello to this gate's handshake route: a hello dialled there names it in
   * `aud.url`, so the responder answers at it besides `<publicUrl>/.well-known/ccd-tab/handshake`.
   */
  readonly handshakeA2aUrl?: string;
  /** Serve these priced routes as MCP tools at `POST /mcp` (full mode only). Default: no MCP endpoint. */
  readonly mcp?: McpConfig;
  /**
   * Verify AAuth agent tokens from these issuers when a request presents one, and name the agent to
   * the upstream (`aauth.ts`). Default: off (requests' AAuth headers are forwarded untouched, as any header).
   */
  readonly aauth?: GateAAuthConfig;
  /** The CIS-8004 registry an agent token's badge must be in to be a tab's buyer. Default testnet `<12802,0>`. */
  readonly cis8004?: ContractAddress;
}

export interface TabGateDeps {
  readonly config: TabGateConfig;
  readonly signer: SellerSigner;
  /** tab_bureau views for the engine and the reporter. */
  readonly bureau: BureauPort;
  readonly store: SellerStore;
  /** The facilitator relay that submits reportDefault. */
  readonly relay: RelayPort;
  /** Chain reads of the handshake responder. */
  readonly handshakeChain: HandshakeChain;
  /** The P1 checks of the handshake (`handshake.ts`); `main.ts` turns them on. Default: none. */
  readonly handshakeChecks?: HandshakeChecks;
  /** Finalized-block events that invalidate the check_spend cache. */
  readonly events?: ChainEventSource;
  /** Offer and accept x402 `exact` (full mode). */
  readonly exact?: ExactOffer;
  /**
   * Which exact payments are being served, their delivery state and reserved nonces. Default: a
   * log over an in-memory store, lost on restart; `main.ts` keeps the state in the SQLite store file.
   */
  readonly exactPayments?: ExactPaymentLog;
  /** Stricter limits than the on-chain SellerPolicy for new tabs. */
  readonly localPolicy?: LocalPolicy;
  /**
   * Where the new tabs per line owner per UTC day are counted. Default: memory, reset by a restart;
   * `main.ts` keeps them in the SQLite store file.
   */
  readonly ownerBudgetStore?: OwnerBudgetStore;
  readonly replay?: ReplayStore;
  /** Upstream fetch. Default the global fetch. */
  readonly fetch?: typeof fetch;
  readonly clock?: Clock;
  /** Clock of the check_spend cache TTL, ms. Default Date.now. */
  readonly cacheNow?: () => number;
  readonly onReport?: (outcome: ReportOutcome) => void;
  /** With `config.aauth`: the verifier (default: one over its issuers with the global fetch; tests). */
  readonly aauthVerifier?: AAuthVerifier;
  /** With `config.aauth`: one line per agent token, and refused AAuth signatures (once a minute per code). */
  readonly aauthLog?: (level: 'info' | 'warn', msg: string, fields: Record<string, unknown>) => void;
}

export interface TabGate {
  readonly app: Hono<TabPaymentEnv>;
  readonly engine: SellerEngine;
  readonly gate: SpendGate;
  readonly reporter: DefaultReporter;
  readonly metrics: Metrics;
  /** The terms document hash every agreement of this gate carries. */
  readonly termsHash: Uint8Array;
  /** Subscribes the check_spend cache to the chain event source (idempotent). */
  watch(): void;
  /** Watches chain events and starts the default reporter. */
  start(reportIntervalMs: number, onError?: (e: unknown) => void): void;
  /** Stops the reporter and the event subscription. */
  stop(): void;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** The seller's default `pendingTimeoutMs` (120 s), and how far above the upstream timeout it stays. */
export const DEFAULT_PENDING_TIMEOUT_MS = 120_000;
export const PENDING_TIMEOUT_MARGIN_MS = 30_000;

/** The default pending timeout for an upstream timeout: the larger of 120 s and the timeout plus 30 s. */
export function pendingTimeoutFor(upstreamTimeoutMs: number): number {
  return Math.max(DEFAULT_PENDING_TIMEOUT_MS, upstreamTimeoutMs + PENDING_TIMEOUT_MARGIN_MS);
}

/**
 * tab-gate's default `maxTabIdAhead`: 100, where the seller SDK's is 1000. Every tab the gate reads
 * or sees opened (`TabOpened`) raises the highest known id, so a new tab is refused unread only when
 * more than 100 tabs opened bureau-wide since the gate last saw one (its finalized-block watcher down
 * that long: `tabgate_watcher_*`). Forged ids beyond it cost no chain read; those within it are read
 * at most once per cache TTL (30 s) each, from all clients together.
 */
export const DEFAULT_GATE_MAX_TAB_ID_AHEAD = 100n;

/** How many calls of the highest price {@link defaultMaxUnproven} lets stand unacknowledged at once. */
export const DEFAULT_UNPROVEN_PRICES = 2n;

/**
 * The default bound on a tab's unacknowledged charges: two calls of the highest price, plus the
 * cheapest call on every lane a tab can have (16). On Meter's prices that is 6.08 CCD: two 3 CCD asks
 * at most stand unacknowledged at a time, while 0.005 CCD data calls still run on all 16 lanes. On a
 * gate with one price (Notary's lint) it never refuses: one call per lane is the most a tab can leave
 * unacknowledged there anyway; set `MAX_UNPROVEN_MICROCCD` to bound it further.
 */
export function defaultMaxUnproven(prices: readonly PriceRule[]): bigint {
  return DEFAULT_UNPROVEN_PRICES * maxPrice(prices) + BigInt(MAX_LANES) * minPrice(prices);
}

/** A limited request's hold on its client's refusal bucket (`refusals.ts`). */
interface RefusalScope {
  /** Refused MCP tool calls of the request (an MCP answer is a 200 either way). */
  refused: number;
  /** The request was admitted to a call: its token goes back (once). */
  admitted(): void;
}

/** Which per-client bucket class a request is, for `tabgate_rate_limited_total{route}`. */
function limitedRoute(c: Context): 'close' | 'status' | 'mcp' | 'paid' | null {
  const path = new URL(c.req.url).pathname;
  if (path === MCP_PATH) return 'mcp';
  if (/^\/tab\/[^/]+\/close$/.test(path)) return 'close';
  if (/^\/tab\/[^/]+$/.test(path)) return 'status';
  // An unpaid request is answered 402 from the price table alone: no chain read to protect.
  return c.req.header(PAYMENT_SIGNATURE_HEADER) !== undefined || c.req.header('x-payment') !== undefined ? 'paid' : null;
}

/** How long a tab whose buyer's signature verified here skips the per-client refusal bucket, ms. */
export const VERIFIED_TAB_MS = 10 * 60_000;

/**
 * The browser security headers of every answer, the upstream's included: the gate serves JSON and
 * MCP to agents, and no page should frame, embed or script it. HSTS and nosniff come from the edge
 * in front of it. Added after a paid audit of Meter's public origin by another registered agent
 * (CIS-8004 agent 1597, 6 Dec 2026) found these four missing.
 */
export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()',
};

/**
 * The tab a limited request names: the id in the path of a status request or a close, the voucher's
 * tab of a tab payment; null for anything else (an MCP request, an exact payment, a malformed one).
 */
function limitedTabId(c: Context, route: 'close' | 'status' | 'mcp' | 'paid'): bigint | null {
  if (route === 'close' || route === 'status') {
    const m = /^\/tab\/([0-9]{1,20})(?:\/close)?$/.exec(new URL(c.req.url).pathname);
    return m?.[1] === undefined ? null : BigInt(m[1]);
  }
  if (route !== 'paid') return null;
  const header = c.req.header(PAYMENT_SIGNATURE_HEADER);
  if (header === undefined) return null;
  try {
    const decoded = decodePaymentHeader(header);
    return decoded.scheme === BATCH_SETTLEMENT_SCHEME ? parseTabPayment(decoded.payload).voucher.tabId : null;
  } catch {
    return null;
  }
}

/** The URL a buyer dials for a request this gate received: the public origin plus its path and query. */
export function publicResourceUrl(publicOrigin: string, requestUrl: string): string {
  const u = new URL(requestUrl);
  return `${new URL(publicOrigin).origin}${u.pathname}${u.search}`;
}

/** Removes a header from the answer; an answer with immutable headers is copied (its body still streamed). */
function dropHeader(c: Context, name: string): void {
  if (!c.res.headers.has(name)) return;
  try {
    c.res.headers.delete(name);
  } catch {
    const res = c.res;
    const headers = new Headers(res.headers);
    headers.delete(name);
    (c as unknown as { res: Response | undefined }).res = undefined;
    c.res = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export function createTabGate(deps: TabGateDeps): TabGate {
  const cfg = deps.config;
  if (cfg.mode === 'passthrough' && (cfg.passthroughSecret === undefined || cfg.passthroughSecret.length < 32)) {
    throw new Error('passthrough mode needs a passthroughSecret of at least 32 characters');
  }
  // In passthrough mode unpaid calls reach the upstream's own x402, which has no MCP binding.
  if (cfg.mcp !== undefined && cfg.mode !== 'full') throw new Error('the MCP endpoint needs full mode');
  const publicUrl = new URL(cfg.publicUrl).origin;
  const upstreamTimeoutMs = cfg.upstreamTimeoutMs ?? 30_000;
  const pendingTimeoutMs = cfg.pendingTimeoutMs ?? pendingTimeoutFor(upstreamTimeoutMs);
  if (upstreamTimeoutMs >= pendingTimeoutMs) {
    throw new Error(
      `the upstream timeout (${upstreamTimeoutMs} ms) must be below the pending timeout (${pendingTimeoutMs} ms): a call still running past it would be treated as stale and served twice`,
    );
  }
  const topPrice = maxPrice(cfg.prices);
  const maxUnproven = cfg.maxUnprovenMicroCcd === undefined ? defaultMaxUnproven(cfg.prices) : cfg.maxUnprovenMicroCcd;
  if (maxUnproven !== null && maxUnproven < topPrice) {
    throw new Error(`maxUnprovenMicroCcd (${maxUnproven}) is below the highest price (${topPrice}): every call of that route would be refused`);
  }
  const clock = deps.clock ?? systemClock;
  const network = caip2FromGenesis(cfg.genesis);
  const metrics = new Metrics();
  const seller = sellerConfig({
    genesis: cfg.genesis,
    bureau: cfg.bureau,
    sellerToken: cfg.sellerToken,
    pendingTimeoutMs,
    maxTabIdAhead: cfg.maxTabIdAhead ?? DEFAULT_GATE_MAX_TAB_ID_AHEAD,
    ...(maxUnproven === null ? {} : { maxUnproven }),
    ...(cfg.maxClockSkewMs === undefined ? {} : { maxClockSkewMs: cfg.maxClockSkewMs }),
  });
  const gate = new SpendGate(deps.bureau, deps.cacheNow === undefined ? {} : { now: deps.cacheNow });
  const engine = new SellerEngine({ config: seller, gate, store: deps.store, signer: deps.signer, clock });
  const reporter = new DefaultReporter({
    config: seller,
    bureau: deps.bureau,
    store: deps.store,
    signer: deps.signer,
    relay: deps.relay,
    clock,
    onOutcome: (o) => {
      metrics.inc('tabgate_reports_total', { outcome: o.kind });
      deps.onReport?.(o);
    },
  });
  const terms = termsDocument({
    network,
    bureau: cfg.bureau,
    sellerToken: cfg.sellerToken,
    publicUrl,
    prices: cfg.prices,
    ...(cfg.termsConditions === undefined ? {} : { conditions: cfg.termsConditions }),
  });
  const limits = cfg.handshake ?? {};
  const checks = timedChecks(deps.handshakeChecks ?? {}, (check, result, seconds) =>
    metrics.observe('tabgate_handshake_check_duration_seconds', { check, result }, seconds),
  );
  const responder = new HandshakeResponder({
    chain: timedChain(deps.handshakeChain, (read, result, seconds) =>
      metrics.observe('tabgate_handshake_chain_read_duration_seconds', { read, result }, seconds),
    ),
    signer: deps.signer,
    genesis: cfg.genesis,
    bureau: cfg.bureau,
    sellerToken: cfg.sellerToken,
    // One responder for both bindings: one nonce store, one per-badge budget, one set of metrics.
    publicUrls: [`${publicUrl}${HANDSHAKE_PATH}`, ...(cfg.handshakeA2aUrl === undefined ? [] : [cfg.handshakeA2aUrl])],
    termsHash: terms.hash,
    now: () => Number(clock()),
    ...checks,
    ...(limits.perBadgeLimit === undefined ? {} : { perBadgeLimit: limits.perBadgeLimit }),
    ...(deps.localPolicy === undefined ? {} : { localPolicy: deps.localPolicy }),
    ...(deps.ownerBudgetStore === undefined ? {} : { ownerBudgetStore: deps.ownerBudgetStore }),
    ...(deps.replay === undefined ? {} : { replay: deps.replay }),
  });
  const handshake = createHandshakeHandler(responder, {
    ...(limits.perSourceLimit === undefined ? {} : { perSourceLimit: limits.perSourceLimit }),
    // A monotonic clock: durations below a millisecond, and the per-source buckets refill in real time.
    now: () => performance.now(),
    observe: (o: HandshakeObservation) => {
      const outcome = o.code ?? 'accepted';
      metrics.inc('tabgate_handshakes_total', { code: outcome });
      metrics.observe('tabgate_handshake_duration_seconds', { outcome }, o.durationMs / 1000);
    },
  });
  metrics.gauge('tabgate_check_spend_reads', () => gate.stats.chainReads);
  metrics.gauge('tabgate_check_spend_invalidations', () => gate.stats.invalidations);
  // The finalized-block watcher: a stream stuck reconnecting leaves the cache on its TTL alone.
  const events = deps.events;
  if (events?.stats !== undefined) {
    metrics.gauge('tabgate_watcher_streams_total', () => events.stats?.streams ?? 0);
    metrics.gauge('tabgate_watcher_errors_total', () => events.stats?.errors ?? 0);
    metrics.gauge('tabgate_watcher_blocks_total', () => events.stats?.blocks ?? 0);
    metrics.gauge('tabgate_watcher_last_block_height', () => events.stats?.lastBlockHeight ?? 0n);
    metrics.gauge('tabgate_watcher_last_block_seconds', () => Math.floor((events.stats?.lastBlockAtMs ?? 0) / 1000));
  }
  /** Charged calls, by payment and binding: receipts with `charged > 0`, and delivered exact payments. */
  const paidCall = (payment: 'tab' | 'exact', via: 'http' | 'mcp') => metrics.inc('tabgate_paid_calls_total', { payment, via });

  const routePrice = (c: Context): bigint | null => priceOf(cfg.prices, c.req.method, new URL(c.req.url).pathname);
  const exact = cfg.mode === 'full' ? deps.exact : undefined;
  const exactAccept = (): PaymentRequirements | undefined =>
    exact === undefined ? undefined : exactRequirement(exact, network, cfg.payTo, cfg.sellerToken);
  const aauth =
    cfg.aauth === undefined
      ? undefined
      : new GateAAuth({
          config: cfg.aauth,
          publicUrl,
          registry: { network, cis8004: cfg.cis8004 ?? TESTNET_CIS8004 },
          metrics,
          // The tab middleware has just read the tab and its line: both are in the cache.
          buyerOf: async (tabId) => {
            const tab = await gate.tab(tabId);
            const line = tab === null ? null : await gate.line(tab.lineId);
            return line === null ? null : { buyerToken: line.buyerToken, owner: line.owner, sessionKey: line.sessionKey };
          },
          maxRequestBytes: cfg.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
          ...(deps.aauthVerifier === undefined ? {} : { verifier: deps.aauthVerifier }),
          ...(deps.aauthLog === undefined ? {} : { log: deps.aauthLog }),
        });
  const proxy = {
    upstream: cfg.upstream,
    fetch: deps.fetch ?? fetch,
    timeoutMs: upstreamTimeoutMs,
    passthroughSecret: cfg.mode === 'passthrough' ? (cfg.passthroughSecret ?? null) : null,
    forwardUnpaidPayment: cfg.mode === 'passthrough',
    ...(cfg.maxRequestBytes === undefined ? {} : { maxRequestBytes: cfg.maxRequestBytes }),
    ...(aauth === undefined ? {} : { stripAAuthHeaders: true }),
  };

  // One log for HTTP and MCP: an exact payment pays for one call, whichever way it arrives.
  const exactLog = deps.exactPayments ?? new ExactPaymentLog();

  const proxyMode = proxyModeOfLimits(limits);
  const sourceOf = clientSource(proxyMode);
  const refusals = cfg.paidRefusalLimit === undefined ? undefined : new RefusalLimiter(cfg.paidRefusalLimit);
  /** Tabs whose buyer's signature verified here recently: their requests skip the refusal bucket. */
  const verifiedTabs = new RecentTabs(VERIFIED_TAB_MS);
  /** The refusal bucket's hold on the request being served (an MCP request's tool calls share it). */
  const refusalScope = new AsyncLocalStorage<RefusalScope>();
  /** The request was admitted to a call (its voucher or payment checked out): it gives its token back. */
  const admitted = (): void => refusalScope.getStore()?.admitted();

  const app = new Hono<TabPaymentEnv>();
  app.use('*', async (c, next) => {
    await next();
    const missing = Object.entries(API_SECURITY_HEADERS).filter(([k]) => !c.res.headers.has(k));
    if (missing.length === 0) return;
    // A response passed through from fetch has immutable headers: copy it once (the body streams on).
    const res = new Response(c.res.body, c.res);
    for (const [k, v] of missing) res.headers.set(k, v);
    c.res = undefined;
    c.res = res;
  });
  app.get('/healthz', (c) => c.json({ status: 'ok', mode: cfg.mode, sellerToken: cfg.sellerToken.toString() }));
  app.get('/metrics', (c) => c.text(metrics.render(), 200, { 'content-type': 'text/plain; version=0.0.4' }));
  app.get(TERMS_PATH, () => new Response(terms.bytes, { status: 200, headers: { 'content-type': 'application/json' } }));
  // AAuth: every later route (the handshake, status, close, MCP and paid calls) sees the verified agent.
  if (aauth !== undefined) app.use('*', aauth.middleware());
  app.all(HANDSHAKE_PATH, handshakeHonoHandler(handshake, { sourceOf }));
  // Before any chain read of a paid call, a status request or a close, the request takes a token of
  // its client's bucket (requests sent at once are counted at once). It gives it back once it is
  // admitted to a call, or when its answer is not a refusal: a client whose requests keep being
  // refused (forged vouchers for fresh tab ids, say) waits, and served calls never count.
  if (refusals !== undefined) {
    app.use('*', async (c, next) => {
      const route = limitedRoute(c);
      if (route === null) return next();
      const tabId = limitedTabId(c, route);
      // A tab whose buyer's signature verified here recently is not limited by its client's address
      // (an address can be shared): forged requests naming it cost no chain read of their own.
      if (tabId !== null && verifiedTabs.has(tabId)) {
        let verified = false;
        await refusalScope.run({ refused: 0, admitted: () => void (verified = true) }, () => next());
        if (verified || !REFUSED_STATUSES.has(c.res.status)) verifiedTabs.note(tabId);
        return;
      }
      const key = sourceOf(c);
      const wait = refusals.admit(key);
      if (wait !== null) {
        metrics.inc('tabgate_rate_limited_total', { route });
        return json(429, { error: 'rate_limited', message: 'too many refused requests from this client; retry later' }, { 'retry-after': String(wait) });
      }
      let holding = true;
      const scope: RefusalScope = {
        refused: 0,
        admitted: () => {
          if (!holding) return;
          holding = false;
          refusals.refund(key);
        },
      };
      try {
        await refusalScope.run(scope, () => next());
      } finally {
        // The answer is a refusal of the gate's own only when nothing admitted the request: an
        // upstream's answer (a 4xx of the paid API) is never the gate refusing.
        const own = holding && REFUSED_STATUSES.has(c.res.status) && !c.res.headers.has(PAYMENT_RESPONSE_HEADER) ? 1 : 0;
        // The buyer's signature verified: its paid call was admitted, or its status request or close answered.
        if (tabId !== null && (!holding || (route !== 'paid' && own === 0))) verifiedTabs.note(tabId);
        const count = own + scope.refused;
        if (!holding) refusals.charge(key, count);
        else if (count === 0) scope.admitted();
        else refusals.charge(key, count - 1);
      }
    });
  }
  app.post('/tab/:id/close', tabCloseHandler(engine));
  app.get('/tab/:id', tabStatusHandler(engine));
  if (cfg.mcp !== undefined) {
    const mcp = mcpHandler({
      config: cfg.mcp,
      prices: cfg.prices,
      publicUrl,
      network,
      engine,
      payTo: cfg.payTo,
      termsUrl: `${publicUrl}${TERMS_PATH}`,
      ...(exact === undefined ? {} : { exact }),
      exactAccept,
      exactLog,
      proxy,
      metrics,
      ...(cfg.maxRequestBytes === undefined ? {} : { maxRequestBytes: cfg.maxRequestBytes }),
      dropHeader,
      onPaid: (payment) => paidCall(payment, 'mcp'),
      onAdmitted: admitted,
      onRefused: () => {
        const scope = refusalScope.getStore();
        if (scope !== undefined) scope.refused++;
      },
      ...(aauth === undefined ? {} : { upstreamHeaders: (tabId: bigint | null) => aauth.upstreamHeaders(tabId) }),
    });
    app.all(MCP_PATH, (c) => mcp(c.req.raw));
  }

  app.use('*', async (c, next) => {
    await next();
    // The upstream's stated charge is for this gate only (the tab and exact paths read it first).
    dropHeader(c, CHARGE_HEADER);
    if (c.get('opentab') === undefined && (c.res.status === 402 || c.res.status === 403)) {
      metrics.inc('tabgate_refusals_total', { status: String(c.res.status) });
    }
  });
  // Unpriced routes are not part of the paid API.
  app.use('*', async (c, next) => {
    if (routePrice(c) === null) return json(404, { error: 'no_such_route', message: 'this route is not served' });
    return next();
  });
  const tab = tabPayment({
    engine,
    price: (c) => routePrice(c) ?? maxPrice(cfg.prices),
    offer: {
      payTo: cfg.payTo,
      termsUrl: `${publicUrl}${TERMS_PATH}`,
      // Behind the agent's edge `c.req.url` names this gate's private address; the 402 names the URL buyers dial.
      resourceUrl: (c) => publicResourceUrl(publicUrl, c.req.url),
      ...(exact === undefined ? {} : { exact: () => exactAccept() }),
    },
    unpaid: cfg.mode === 'passthrough' ? 'next' : 'reject',
    ...(cfg.maxRequestBytes === undefined ? {} : { maxRequestBytes: cfg.maxRequestBytes }),
    onReceipt: (receipt) => {
      if (receipt.charged > 0n) paidCall('tab', 'http');
    },
  });
  const exactMw = exact === undefined ? undefined : exactPayment(exact, () => exactAccept() ?? null, exactLog, { onDelivered: () => paidCall('exact', 'http') });
  // An exact payment goes to the facilitator; anything else (a voucher, or no payment) to the tab middleware.
  app.use('*', (c, next) =>
    exactMw !== undefined && exactPayload(c.req.header(PAYMENT_SIGNATURE_HEADER)) !== null ? exactMw(c, next) : tab(c, next),
  );
  app.all('*', async (c) => {
    admitted();
    const paid = c.get('opentab');
    const extra = aauth === undefined ? {} : await aauth.upstreamHeaders(paid?.tabId ?? null);
    return forward(c, proxy, paid !== undefined, extra);
  });

  let detach: (() => void) | undefined;
  const watch = (): void => {
    if (deps.events !== undefined) detach ??= gate.attach(deps.events);
  };
  return {
    app,
    engine,
    gate,
    reporter,
    metrics,
    termsHash: terms.hash,
    watch,
    start(reportIntervalMs, onError) {
      watch();
      reporter.start(reportIntervalMs, onError);
    },
    stop() {
      reporter.stop();
      detach?.();
      detach = undefined;
    },
  };
}
