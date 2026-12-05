/**
 * Fakes for Scout's ports: chain reads, the indexer (a Hono app behind the real IndexerClient),
 * card fetches, the hosted badge check, payments, and an Anthropic client whose HTTP layer is
 * agent-kit's FakeClaudeClient (so the real SDK tool runner runs against scripted turns).
 */
import { createClaude, type Logger } from '@opentab/agent-kit';
import type { FakeClaudeClient } from '@opentab/agent-kit/testing';
import { type AgentSummary, IndexerClient } from '@opentab/indexer-client';
import type { AccountEvidence, AgentView, CardFetch, Cis8Registration, ExternalKeyId, HostedBadgeCheck } from '@opentab/registry';
import { Hono } from 'hono';
import type { RunConfig, SellerConfig } from '../../src/config.js';
import type { SellerOffer, TabAccept } from '../../src/money/offers.js';
import { type OpenedTabSummary, type PaidResult, PaymentError, type PaymentsPort, type SettlementSummary, type TabTerms } from '../../src/money/payments.js';
import type { HeldTab, PaymentMethod } from '../../src/money/policy.js';
import type { CardFetcher, ChainReader, HostedBadges } from '../../src/ports.js';
import { CCD, NETWORK, T0, type FixtureAgent } from './fixtures.js';

/** A log sink that keeps every line. */
export function memoryLog(): Logger & { lines: { level: string; msg: string; fields: Record<string, unknown> }[] } {
  const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  const log = ((level, msg, fields = {}) => {
    lines.push({ level, msg, fields: { ...fields } });
  }) as Logger & { lines: typeof lines };
  log.lines = lines;
  return log;
}

/** Chain reads from maps. `fail` makes a read throw. */
export class FakeChain implements ChainReader {
  readonly agents = new Map<string, AgentView>();
  readonly keys = new Map<string, Cis8Registration>();
  readonly evidence = new Map<string, AccountEvidence>();
  fail = false;

  addAgent(view: AgentView): this {
    this.agents.set(view.tokenId.toString(), view);
    return this;
  }

  async agentOf(tokenId: bigint | number | string): Promise<AgentView | null> {
    if (this.fail) throw new Error('chain down');
    return this.agents.get(String(tokenId)) ?? null;
  }

  async ownerOfKey(key: ExternalKeyId): Promise<Cis8Registration | null> {
    if (this.fail) throw new Error('chain down');
    return this.keys.get(key.publicKey) ?? null;
  }

  async accountEvidence(address: string): Promise<AccountEvidence> {
    if (this.fail) throw new Error('chain down');
    const e = this.evidence.get(address);
    if (e !== undefined) return e;
    return {
      address,
      accountIndex: 1n,
      accountThreshold: 1,
      isInitialAccount: false,
      credentials: [{ index: 0, type: 'normal', credId: 'aa'.repeat(48), ipIdentity: 0, policy: { createdAt: '202601', validTo: '202812' }, revocationThreshold: 1, arData: [] }],
    };
  }
}

export interface IndexerFixture {
  readonly agents: readonly AgentSummary[];
  /** Seller records by token: the bureau snapshot wallet. */
  readonly sellers?: Readonly<Record<string, string>>;
  /** Standing flags by key (ISO time) for flagged owners. */
  readonly flagged?: Readonly<Record<string, string>>;
  /** Respond 503 to standing reads. */
  readonly standingDown?: boolean;
  readonly pageSize?: number;
}

/** The indexer API subset Scout reads, as a Hono app. */
export function indexerApp(f: IndexerFixture): Hono {
  const app = new Hono();
  const size = f.pageSize ?? 500;
  app.get('/v1/agents', (c) => {
    const status = c.req.query('status');
    const start = Number(c.req.query('cursor') ?? '0');
    const items = f.agents.filter((a) => status === undefined || a.status === status);
    const page = items.slice(start, start + size);
    return c.json({ items: page, next: start + size < items.length ? String(start + size) : null });
  });
  app.get('/v1/bureau/sellers/:token', (c) => {
    const wallet = f.sellers?.[c.req.param('token')];
    if (wallet === undefined) return c.json({ error: 'not_found', message: 'no such seller' }, 404);
    const ts = new Date(T0 - 86_400_000).toISOString();
    return c.json({
      view: {
        token: c.req.param('token'),
        owner: wallet,
        wallet,
        idp: 0,
        createdAt: ts,
        sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: '11'.repeat(32) },
        policy: { maxTabLimit: '200000000', minBuyerTier: 0, minBuyerK: 0, minCycleMs: '60000', maxCycleMs: '86400000', maxNewTabsPerDay: '100', priceScheduleHash: '22'.repeat(32), admitBadgeInvalid: false },
        registeredAt: ts,
        day: '20000',
        tabsToday: '0',
      },
      events: [],
    });
  });
  app.get('/v1/standing/:key', (c) => {
    if (f.standingDown === true) return c.json({ error: 'unavailable', message: 'down' }, 503);
    const flag = f.flagged?.[c.req.param('key')];
    if (flag === undefined) return c.json({ error: 'not_found', message: 'no standing' }, 404);
    return c.json({ key: c.req.param('key'), tier: 0, k: 0, openLimits: '0', flagUntil: flag, counters: {}, history: [] });
  });
  return app;
}

/** The real IndexerClient over an in-process app. */
export function indexerClient(app: Hono): IndexerClient {
  return new IndexerClient({ baseUrl: 'https://indexer.opentab.example', fetch: async (input, init) => app.fetch(new Request(input, init)) });
}

/** Card fetches from a map of uri → bytes; anything else is a 404. */
export function cardFetcher(agents: readonly FixtureAgent[], overrides: Readonly<Record<string, Uint8Array>> = {}): CardFetcher & { calls: string[] } {
  const byUri = new Map(agents.map((a) => [a.uri, a.card]));
  const calls: string[] = [];
  const fn = (async (uri: string): Promise<CardFetch> => {
    calls.push(uri);
    const body = overrides[uri] ?? byUri.get(uri);
    return body === undefined ? { ok: false, uri, status: 404, error: 'HTTP 404' } : { ok: true, uri, status: 200, finalUrl: uri, body };
  }) as CardFetcher & { calls: string[] };
  fn.calls = calls;
  return fn;
}

/** The hosted check-badge: valid unless listed in `invalid`; throws for `down`. */
export function hostedBadges(invalid: ReadonlySet<string> = new Set(), down = false): HostedBadges {
  return {
    async checkBadge(badge: string): Promise<HostedBadgeCheck> {
      if (down) throw new Error('hosted down');
      return { badgeValid: !invalid.has(badge), tokenId: null, tokenAddress: null, cardSha256: null, checks: {}, issues: [], network: 'testnet', raw: {} };
    },
  };
}

export interface FakeSellerScript {
  readonly offer: SellerOffer;
  /** Body served for a paid call, by path (a GET) or `<path> <json>` (a POST); otherwise a 404. */
  readonly bodies?: Readonly<Record<string, string>>;
  /** Price charged per call. */
  readonly charge?: bigint;
}

/** A PaymentsPort that records every attempted payment and never touches a network. */
export class FakePayments implements PaymentsPort {
  readonly sellers: Map<string, FakeSellerScript>;
  readonly paid: { sellerId: string; method: PaymentMethod; path: string; json?: string }[] = [];
  readonly opened: { sellerId: string; accept: TabAccept; terms: TabTerms }[] = [];
  readonly pins: { sellerId: string; payTo: string; maxAmount: bigint }[] = [];
  readonly #held = new Map<string, HeldTab>();
  failOpen = false;
  /** The error a failing open throws (default: a PaymentError `handshake_failed`). */
  openError: Error | null = null;
  /** The limit a tab opens with, when the line has less room than asked (default: the asked limit). */
  openLimit: bigint | null = null;

  constructor(scripts: Record<string, FakeSellerScript>) {
    this.sellers = new Map(Object.entries(scripts));
  }

  async probe(seller: SellerConfig): Promise<SellerOffer> {
    const s = this.sellers.get(seller.id);
    if (s === undefined) throw new Error('unreachable');
    return s.offer;
  }

  held(seller: SellerConfig): HeldTab | null {
    return this.#held.get(seller.id) ?? null;
  }

  hold(sellerId: string, held: HeldTab): void {
    this.#held.set(sellerId, held);
  }

  /** Forgets the held tab, as ClientPayments does when it finds the tab no longer Active. */
  drop(sellerId: string): void {
    this.#held.delete(sellerId);
  }

  pinExact(seller: SellerConfig, pin: { payTo: string; maxAmount: bigint }): void {
    this.pins.push({ sellerId: seller.id, ...pin });
  }

  async openTab(seller: SellerConfig, accept: TabAccept, terms: TabTerms): Promise<OpenedTabSummary> {
    if (this.failOpen) throw this.openError ?? new PaymentError('handshake_failed', 'refused');
    this.opened.push({ sellerId: seller.id, accept, terms });
    const tabId = BigInt(this.opened.length);
    const limit = this.openLimit !== null && this.openLimit < terms.limit ? this.openLimit : terms.limit;
    this.#held.set(seller.id, { tabId, maxPricePerCall: accept.maxPricePerCall, limit, outstanding: 0n });
    return { tabId, txHash: 'ab'.repeat(32), limit };
  }

  async pay(seller: SellerConfig, method: PaymentMethod, path: string, json?: string): Promise<PaidResult> {
    this.paid.push({ sellerId: seller.id, method, path, ...(json === undefined ? {} : { json }) });
    const s = this.sellers.get(seller.id);
    const body = s?.bodies?.[json === undefined ? path : `${path} ${json}`];
    return { method, status: body === undefined ? 404 : 200, body: new TextEncoder().encode(body ?? '{"error":"not_found","message":"x"}'), charged: s?.charge ?? CCD };
  }

  /** Settlements by seller id that answer instead of the default: a promise to await (one that never settles stalls). */
  readonly settleWith = new Map<string, () => Promise<SettlementSummary | null>>();

  async settle(seller: SellerConfig): Promise<SettlementSummary | null> {
    const scripted = this.settleWith.get(seller.id);
    if (scripted !== undefined) return scripted();
    const held = this.#held.get(seller.id);
    return held === undefined ? null : { sellerId: seller.id, tabId: held.tabId, cycle: 0, amount: 0n, acked: true, txHash: 'cd'.repeat(32) };
  }

  reattached = 0;

  async reattach(): Promise<void> {
    this.reattached += 1;
  }

  readonly repriced: { sellerId: string; maxPricePerCall: bigint }[] = [];

  async reprice(seller: SellerConfig, maxPricePerCall: bigint): Promise<HeldTab> {
    const held = this.#held.get(seller.id);
    if (held === undefined) throw new PaymentError('no_tab', 'none');
    this.repriced.push({ sellerId: seller.id, maxPricePerCall });
    const next = { ...held, maxPricePerCall };
    this.#held.set(seller.id, next);
    return next;
  }
}

/** A tab + exact offer from `payTo` for seller `token`. */
export function offerFor(sellerId: string, token: bigint, payTo: string, opts: { tabPrice?: bigint; exactAmount?: bigint; noTab?: boolean; noExact?: boolean } = {}): SellerOffer {
  return {
    sellerId,
    status: 402,
    schemes: ['exact', 'batch-settlement'],
    tab: opts.noTab === true ? null : { payTo, sellerToken: token, bureau: { index: 13064n, subindex: 0n }, termsUrl: 'https://meter.opentab.example/.well-known/ccd-tab/terms', maxPricePerCall: opts.tabPrice ?? CCD },
    exact: opts.noExact === true ? null : { payTo, amount: opts.exactAmount ?? 19n * CCD, feePayer: null },
    error: null,
  };
}

/** A run configuration with one seller and roomy limits. */
export function runConfig(sellers: readonly SellerConfig[], overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    network: NETWORK,
    sellers,
    policy: {
      maxPricePerCall: CCD,
      maxExactPerCall: 25n * CCD,
      sellerBudget: 200n * CCD,
      runBudget: 300n * CCD,
      maxCalls: 600,
      tab: { limit: 100n * CCD, cycleMs: 3_600_000n, lanes: 16 },
    },
    scope: { owners: null, maxAgents: 200, recentDays: 30 },
    plannerMaxTurns: 20,
    ...overrides,
  };
}

/** Scout's planner turns and the SDK client over the fake come from agent-kit's testing helpers. */
export { type FakeApiCall as ApiCall, fakeAnthropic, toolTurn } from '@opentab/agent-kit/testing';

/** Scout's single-turn Claude over the same fake. */
export function fakeClaude(fake: FakeClaudeClient) {
  return createClaude({ client: fake, sleep: async () => {} });
}
