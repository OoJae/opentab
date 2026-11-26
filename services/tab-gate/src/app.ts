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
 * The reporter submits reportDefault through the facilitator relay once a cycle's report window
 * opens; a chain event source (finalized-block watcher) invalidates the check_spend cache.
 */
import { caip2FromGenesis, type ContractAddress } from '@opentab/codec';
import {
  createHandshakeHandler,
  HANDSHAKE_PATH,
  type HandshakeChain,
  handshakeHonoHandler,
  HandshakeResponder,
  type HandshakeObservation,
  type LocalPolicy,
  type ReplayStore,
} from '@opentab/handshake';
import {
  type BureauPort,
  CHARGE_HEADER,
  type ChainEventSource,
  type Clock,
  DefaultReporter,
  PAYMENT_SIGNATURE_HEADER,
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
import { exactPayload, exactPayment, type ExactOffer, ExactPaymentLog, exactRequirement } from './exact.js';
import { type HandshakeChecks, type HandshakeLimits, handshakeSource, timedChain, timedChecks } from './handshake.js';
import { type McpConfig, mcpHandler } from './mcp.js';
import { Metrics } from './metrics.js';
import { maxPrice, type PriceRule, priceOf } from './prices.js';
import { forward } from './proxy.js';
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
  /** Largest request body read and forwarded, paid or not. Default 1 MiB. */
  readonly maxRequestBytes?: number;
  readonly maxClockSkewMs?: number;
  readonly termsConditions?: string;
  /** Rate limits of the handshake route and how it finds the client (`handshake.ts`). Default: none. */
  readonly handshake?: HandshakeLimits;
  /**
   * The seller agent's A2A endpoint, when the agent serves the handshake's A2A binding (spec §5.1)
   * and relays each hello to this gate's handshake route: a hello dialled there names it in
   * `aud.url`, so the responder answers at it besides `<publicUrl>/.well-known/ccd-tab/handshake`.
   */
  readonly handshakeA2aUrl?: string;
  /** Serve these priced routes as MCP tools at `POST /mcp` (full mode only). Default: no MCP endpoint. */
  readonly mcp?: McpConfig;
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
  readonly replay?: ReplayStore;
  /** Upstream fetch. Default the global fetch. */
  readonly fetch?: typeof fetch;
  readonly clock?: Clock;
  /** Clock of the check_spend cache TTL, ms. Default Date.now. */
  readonly cacheNow?: () => number;
  readonly onReport?: (outcome: ReportOutcome) => void;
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

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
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
  const clock = deps.clock ?? systemClock;
  const network = caip2FromGenesis(cfg.genesis);
  const metrics = new Metrics();
  const seller = sellerConfig({
    genesis: cfg.genesis,
    bureau: cfg.bureau,
    sellerToken: cfg.sellerToken,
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

  const routePrice = (c: Context): bigint | null => priceOf(cfg.prices, c.req.method, new URL(c.req.url).pathname);
  const exact = cfg.mode === 'full' ? deps.exact : undefined;
  const exactAccept = (): PaymentRequirements | undefined =>
    exact === undefined ? undefined : exactRequirement(exact, network, cfg.payTo, cfg.sellerToken);
  const proxy = {
    upstream: cfg.upstream,
    fetch: deps.fetch ?? fetch,
    timeoutMs: cfg.upstreamTimeoutMs ?? 30_000,
    passthroughSecret: cfg.mode === 'passthrough' ? (cfg.passthroughSecret ?? null) : null,
    forwardUnpaidPayment: cfg.mode === 'passthrough',
    ...(cfg.maxRequestBytes === undefined ? {} : { maxRequestBytes: cfg.maxRequestBytes }),
  };

  // One log for HTTP and MCP: an exact payment pays for one call, whichever way it arrives.
  const exactLog = deps.exactPayments ?? new ExactPaymentLog();

  const app = new Hono<TabPaymentEnv>();
  app.get('/healthz', (c) => c.json({ status: 'ok', mode: cfg.mode, sellerToken: cfg.sellerToken.toString() }));
  app.get('/metrics', (c) => c.text(metrics.render(), 200, { 'content-type': 'text/plain; version=0.0.4' }));
  app.get(TERMS_PATH, () => new Response(terms.bytes, { status: 200, headers: { 'content-type': 'application/json' } }));
  app.all(HANDSHAKE_PATH, handshakeHonoHandler(handshake, { sourceOf: handshakeSource(limits.trustProxy ?? false) }));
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
    });
    app.all(MCP_PATH, (c) => mcp(c.req.raw));
  }

  app.use('*', async (c, next) => {
    await next();
    // The upstream's stated charge is for this gate only (the tab and exact paths read it first).
    dropHeader(c, CHARGE_HEADER);
    if (c.get('opentab') !== undefined) metrics.inc('tabgate_paid_calls_total');
    else if (c.res.status === 402 || c.res.status === 403) metrics.inc('tabgate_refusals_total', { status: String(c.res.status) });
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
  });
  const exactMw = exact === undefined ? undefined : exactPayment(exact, () => exactAccept() ?? null, exactLog);
  // An exact payment goes to the facilitator; anything else (a voucher, or no payment) to the tab middleware.
  app.use('*', (c, next) =>
    exactMw !== undefined && exactPayload(c.req.header(PAYMENT_SIGNATURE_HEADER)) !== null ? exactMw(c, next) : tab(c, next),
  );
  app.all('*', async (c) => forward(c, proxy, c.get('opentab') !== undefined));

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
