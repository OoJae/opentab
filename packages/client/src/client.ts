/**
 * OpenTabClient: the buyer agent's entry point. It reads a seller's 402 offer, opens a tab with it
 * (mutual handshake, then an agent-sent sponsored `openTab`) and attaches to tabs already open.
 * The returned {@link Tab} pays calls with vouchers and settles once per cycle.
 *
 * {@link OpenTabClient.fetch} pays one request through the tab this client holds with that seller.
 * Without one, it pays a one-off x402 `exact` CCD payment ({@link OpenTabClient.payExact}) only to an
 * origin listed in `exactOrigins`; `payExact` pays on request. `exactBudget` caps all exact
 * payments of the client together.
 *
 * Every seller URL (discover, the terms document, the tab origin, exact payments) must be https and
 * may not name `localhost` or a private, link-local or loopback IP literal, unless `allowPrivateHosts`
 * is set (tests and local development only).
 */
import {
  accountAddressFromBase58,
  agentTokenAddress,
  agreementHash,
  bytesEqual,
  caip2FromGenesis,
  type ContractAddress,
  encodeOpenTabParams,
  sha256,
  type TabLimitBounds,
  type TabView,
  TESTNET_CIS8004,
  toHex,
} from '@opentab/codec';
import {
  a2aTransport,
  type BadgeVerifier,
  type CardSource,
  chooseHandshakeTarget,
  fetchTransport,
  type HandshakeBinding,
  type HandshakeBindingChoice,
  type HandshakeChain,
  HandshakeInitiator,
  type HandshakeOutcome,
  type HandshakeTarget,
  type HandshakeTransport,
} from '@opentab/handshake';
import type { AccountTxSigner } from '@opentab/keyd';
import { deadline, untilAborted } from './deadline.js';
import { ClientError } from './errors.js';
import { ExactPayer, exactOffer, type ExactPurchase, type ExactRequest } from './exact.js';
import type { ClientChain, ClientLog, FacilitatorPort, SubmitResult } from './ports.js';
import { type OpenTabReads, openTabRefused, planOpenTab, readOpenTabFacts } from './room.js';
import { type ReconcileOptions, SponsoredSender, UNRESOLVED_CODES } from './sponsored.js';
import { assertSellerUrl, DEFAULT_CONTROL_TIMEOUT_MS, Tab, type TabSigner } from './tab.js';
import { type BatchSettlementOffer, PAYMENT_REQUIRED_HEADER, parsePaymentRequired, readBody, TERMS_PATH } from './wire.js';

export interface OpenTabClientOptions {
  /** Chain genesis (32 bytes) and the bureau instance every message names. */
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  /** The buyer agent's CIS-8004 token and its credit line. */
  readonly buyerToken: bigint;
  readonly lineId: bigint;
  /** keyd's buyer signer for the line's pinned session key. */
  readonly signer: TabSigner;
  /** The buyer agent's wallet (W): it sends openTab and settleTab. */
  readonly wallet: AccountTxSigner;
  readonly chain: ClientChain;
  readonly facilitator: FacilitatorPort;
  /** Chain reads of the handshake (registry and bureau views). */
  readonly handshakeChain: HandshakeChain;
  /** The HTTP binding's transport. Default: the handshake's guarded `fetchTransport` (https only). */
  readonly handshakeTransport?: HandshakeTransport;
  /**
   * Which binding of the handshake to dial (spec §5.1). `auto` (the default) dials the HTTP binding
   * unless the seller's card, read through `cards`, declares the A2A binding alone; `http` always
   * dials HTTP; `a2a` always dials A2A, at the card's A2A endpoint (else `<origin>/a2a/v1`).
   */
  readonly handshakeBinding?: HandshakeBindingChoice;
  /** The A2A binding's transport. Default: the handshake's guarded `a2aTransport` (https only). */
  readonly a2aHandshakeTransport?: HandshakeTransport;
  /**
   * P1: before a handshake, the seller's card at its `agent_uri` must hash to its on-chain
   * `metadata_hash` and declare the handshake URL dialled (`registryAdapters(...).cards`).
   */
  readonly cards?: CardSource;
  /** P1: before a handshake, the seller's badge must recompute valid (`registryAdapters(...).badges`). */
  readonly badges?: BadgeVerifier;
  /** CIS-8004 registry of the agent badges. Default testnet `<12802,0>`. */
  readonly registry?: ContractAddress;
  /**
   * Buyer-side cap on Σ max_price per cycle, per tab (keyd enforces it; the handshake checks the
   * seller's quoted price against it). `OpenTabRequest.cycleBudget` overrides it for one tab.
   */
  readonly cycleBudget?: bigint;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Seconds a sponsored transaction stays valid. Default 300. */
  readonly expirySeconds?: number;
  /**
   * How a sponsored transaction whose answer was lost (the facilitator stopped or could not be
   * reached) is reconciled: resent unchanged while the chain is read (see `SponsoredSender`).
   */
  readonly reconcile?: ReconcileOptions;
  /** Largest paid response accepted. Default 8 MiB. */
  readonly maxResponseBytes?: number;
  /** Most one x402 exact payment may cost, microCCD. Default 30 CCD. */
  readonly maxExactAmount?: bigint;
  /**
   * Most all x402 exact payments of this client may cost together (through `fetch` and
   * `payExact`), microCCD; a payment over it is refused `exact_budget_exhausted` before it is
   * signed. Default: no total.
   */
  readonly exactBudget?: bigint;
  /**
   * Origins (`https://notary.example`) whose 402 {@link OpenTabClient.fetch} may pay with x402 exact
   * when the client holds no tab there. Default none: `fetch` pays only through tabs, and an exact
   * payment takes an explicit {@link OpenTabClient.payExact}.
   */
  readonly exactOrigins?: readonly string[];
  /** A fresh x402 payment-identifier per exact payment. Default @x402/extensions `generatePaymentId()`. */
  readonly paymentId?: () => string;
  /**
   * When the facilitator refuses a `settleTab` (a 429 such as a used-up daily cap, a 503 of its own,
   * no answer), send it unsponsored from the buyer wallet, which pays the fee. It needs a chain port
   * that can send (`ClientChain.sendSelfPaid`; `GrpcClientChain` can). Default true.
   */
  readonly selfPaidSettle?: boolean;
  /** Told about recoveries the client makes on its own (a self-paid settlement, a settlement without an ack). */
  readonly log?: ClientLog;
  /** Per tab: the most one paid call may take, ms (`TabDeps.callTimeoutMs`). Default 120 000. */
  readonly callTimeoutMs?: number;
  /**
   * The most a control exchange with a seller may take, ms: discover, the terms document, a tab's
   * close and its lane snapshot (`TabDeps.controlTimeoutMs`). Default 15 000.
   */
  readonly controlTimeoutMs?: number;
  /** Per tab: how long `settle()` waits for calls that started before the cycle it settles, ms. Default 30 000. */
  readonly drainTimeoutMs?: number;
  /**
   * TEST AND LOCAL DEVELOPMENT ONLY: allow seller URLs that are `http:`, `localhost` or a private or
   * loopback IP literal. Default false: they are refused `host_not_allowed` before any request.
   */
  readonly allowPrivateHosts?: boolean;
}

export interface OpenTabRequest {
  /** Any URL on the seller's origin (its 402 resource, for example). */
  readonly url: string;
  readonly sellerToken: bigint;
  /**
   * The most the tab may hold (microCCD). It opens at the smaller of this and the room the bureau
   * leaves on the line for this seller ({@link planOpenTab}); `OpenedTab.limit` is what it got.
   */
  readonly limit: bigint;
  /** Cycle length (ms) and lane count to propose. */
  readonly cycleMs: bigint;
  readonly maxLanes: number;
  /**
   * The buyer's own ceiling on what one call may charge, microCCD (each voucher's `max_price`). Set
   * it yourself; do not copy the seller's offer into it (pass the offer's figure as
   * `offeredPricePerCall`, which is checked against it).
   */
  readonly maxPricePerCall: bigint;
  /**
   * The most the seller says one call costs (its 402 offer's `maxPricePerCall`). Above
   * `maxPricePerCall` or the cycle budget, the handshake refuses the tab `price_above_cap` before it
   * dials the seller.
   */
  readonly offeredPricePerCall?: bigint;
  /**
   * The buyer's cap on Σ max_price over one cycle of this tab, microCCD (keyd enforces it). Default
   * the client's `cycleBudget`. Without either, the handshake is given the tab's limit as the
   * budget, and keyd bounds the tab by its limit alone.
   */
  readonly cycleBudget?: bigint;
  /**
   * The smallest tab worth opening (microCCD); less room is refused with `no_room` before the
   * handshake. Default `maxPricePerCall` (room for one call). Pass `limit` to require all of it.
   */
  readonly minLimit?: bigint;
  /** The offer's `payTo`; the handshake requires it to be the seller's snapshot wallet. */
  readonly payTo?: string;
}

/** A tab opened by {@link OpenTabClient.openTab}, with the handshake that agreed it. */
export interface OpenedTab {
  readonly tab: Tab;
  /** The limit the tab opened with (microCCD): at most the request's, at most the room. */
  readonly limit: bigint;
  /** The bounds the room was computed from, read just before the handshake. */
  readonly bounds: TabLimitBounds;
  readonly handshake: HandshakeOutcome;
  /** The binding the handshake ran over; `handshake.url` is the URL dialled. */
  readonly handshakeBinding: HandshakeBinding;
  readonly openTx: { readonly txHash: string; readonly blockHash: string };
}

const MAX_TERMS_BYTES = 256 * 1024;
/** Further reads of the line's open tabs when the tab an openTab opened is not found at once. */
const FIND_TAB_RETRIES = 3;

/** `read`, answering `token` with the read already started (when there is one) instead of a second one. */
function reuseRead<T>(read: (token: bigint) => Promise<T>, token: bigint, early: Promise<T> | undefined): (t: bigint) => Promise<T> {
  return early === undefined ? read : (t) => (t === token ? early : read(t));
}

/**
 * `e` as a ClientError (same code and status) that also carries `details` and, when given, `note`
 * after its message: what openTab knows of a tab it may have opened.
 */
function withOpening(e: unknown, details: Record<string, unknown>, note?: string): ClientError {
  const code = e instanceof ClientError ? e.code : typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : 'open_tab_failed';
  const message = e instanceof Error ? e.message : String(e);
  return new ClientError(code, note === undefined ? message : `${message}; ${note}`, {
    ...(e instanceof ClientError && e.status !== null ? { status: e.status } : {}),
    details: { ...(e instanceof ClientError ? e.details : {}), ...details },
    cause: e,
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class OpenTabClient {
  readonly #o: OpenTabClientOptions;
  readonly #sender: SponsoredSender;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #network: string;
  readonly #allowPrivate: boolean;
  /** Origins whose 402 `fetch` may pay with exact. */
  readonly #exactOrigins: ReadonlySet<string>;
  /** The tab this client holds with each seller origin (opened or attached here; the latest wins). */
  readonly #tabs = new Map<string, Tab>();
  #exact: ExactPayer | undefined;

  constructor(opts: OpenTabClientOptions) {
    if (opts.genesis.length !== 32) throw new RangeError('genesis must be 32 bytes');
    if (opts.exactBudget !== undefined && opts.exactBudget < 0n) throw new RangeError('exactBudget must not be negative');
    this.#o = opts;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
    this.#network = caip2FromGenesis(opts.genesis);
    this.#allowPrivate = opts.allowPrivateHosts === true;
    this.#exactOrigins = new Set((opts.exactOrigins ?? []).map((o) => new URL(o).origin));
    this.#sender = new SponsoredSender({
      chain: opts.chain,
      facilitator: opts.facilitator,
      bureau: opts.bureau,
      now: this.#now,
      ...(opts.expirySeconds === undefined ? {} : { expirySeconds: opts.expirySeconds }),
      ...(opts.reconcile === undefined ? {} : { reconcile: opts.reconcile }),
      ...(opts.selfPaidSettle === undefined ? {} : { selfPaid: opts.selfPaidSettle }),
      ...(opts.log === undefined ? {} : { log: opts.log }),
    });
  }

  /**
   * Requests `url` without payment and reads the seller's ccd-tab/v1 batch-settlement offer from its
   * 402. Throws `no_tab_offer` when the answer is not a 402 offering a tab on this bureau.
   * `method: 'POST'` asks with an empty JSON object (`{}`), for a seller whose priced route takes
   * only POST (Notary's `POST /v1/lint/bulk`); a tab-gate answers 402 before it reads the body.
   */
  async discover(url: string, opts: { readonly method?: 'GET' | 'POST' } = {}): Promise<BatchSettlementOffer> {
    assertSellerUrl(url, this.#allowPrivate);
    const limit = deadline(this.#o.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS, `discover ${url}`);
    const init: RequestInit =
      opts.method === 'POST'
        ? { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '{}', redirect: 'manual', signal: limit.signal }
        : { headers: { accept: 'application/json' }, redirect: 'manual', signal: limit.signal };
    let res: Response;
    try {
      res = await untilAborted(this.#fetch(url, init), limit.signal);
    } finally {
      limit.clear();
    }
    await res.body?.cancel().catch(() => undefined);
    const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
    if (res.status !== 402 || header === null) throw new ClientError('no_tab_offer', `${url} answered ${res.status} without PAYMENT-REQUIRED`);
    const { batch } = parsePaymentRequired(header);
    if (batch === null) throw new ClientError('no_tab_offer', `${url} offers no ccd-tab/v1 batch-settlement`);
    if (batch.network !== this.#network) throw new ClientError('wrong_network', `the offer is on ${batch.network}`);
    if (batch.bureau.index !== this.#o.bureau.index || batch.bureau.subindex !== this.#o.bureau.subindex) {
      throw new ClientError('wrong_bureau', 'the offer names another bureau instance');
    }
    return batch;
  }

  /**
   * Opens a tab: reads the room the bureau leaves for it ({@link planOpenTab}: the line, the seller
   * record, the line's standing and its open tabs) and refuses before contacting the seller when
   * `openTab` would reject it (`no_room`, `line_full`, `cycle_out_of_range`,
   * `daily_budget_exhausted`, ...); fetches the seller's terms document (its hash must be the
   * agreement's `terms_hash`), runs the handshake at the smaller of `req.limit` and the room over
   * the binding `handshakeBinding` picks, sends `openTab` from the buyer wallet through the
   * facilitator and finds the new tab by its agreement hash among the line's open tabs.
   *
   * A failure once the handshake has agreed the tab never loses it: the error carries
   * `details.agreementHash` (hex), and `details.tabId` when the tab is known to be open on chain.
   * An `openTab` whose answer was lost (`submitted_unconfirmed`, `facilitator_unreachable`) is sent
   * again once, and the line is read again a few times for the new tab. When it still fails, find
   * the tab later with {@link findTab} and {@link attach} it instead of opening another.
   */
  async openTab(req: OpenTabRequest): Promise<OpenedTab> {
    const o = this.#o;
    assertSellerUrl(req.url, this.#allowPrivate);
    const origin = new URL(req.url).origin;
    if (req.limit <= 0n) throw new RangeError('limit must be positive');
    const choice = o.handshakeBinding ?? 'auto';
    const { cards, badges } = o;
    // Without a card (none read, or its read failed). It throws only on an origin that is not
    // http(s), so it runs first: the target below can then never reject.
    const cardless = chooseHandshakeTarget(choice, origin, null);
    const reads: OpenTabReads = {
      lineOf: (id) => o.chain.lineOf(id),
      tabOf: (id) => o.chain.tabOf(id),
      sellerOf: (token) => o.handshakeChain.sellerOf(token),
      standingOf: (key) => o.handshakeChain.standingOf(key),
    };
    const facts = await readOpenTabFacts(reads, o.lineId, req.sellerToken, BigInt(this.#now()));
    const minLimit = req.minLimit ?? req.maxPricePerCall;
    const plan = planOpenTab(facts, { limit: req.limit, minLimit, cycleMs: req.cycleMs, maxLanes: req.maxLanes });
    if (!plan.ok) throw openTabRefused(facts, minLimit, plan);
    // The seller's card picks `auto`'s binding and names the A2A endpoint. It is read once the room
    // check has passed (a refused open fetches nothing from the seller), with the seller's badge
    // check, so neither waits for the terms; the handshake takes the URL as a promise, so its chain
    // reads do not wait for the card either. Its own checks reuse both reads and report their
    // failures (an early failure is never an unhandled rejection).
    const early =
      choice === 'http' || cards === undefined
        ? undefined
        : { card: cards.verifiedCard(req.sellerToken), badge: badges?.verifyBadge(req.sellerToken) };
    early?.badge?.catch(() => undefined);
    const target: Promise<HandshakeTarget> =
      early === undefined
        ? Promise.resolve(cardless)
        : early.card.then(
            (card) => chooseHandshakeTarget(choice, origin, card?.json ?? null),
            () => cardless,
          );
    const termsHash = sha256(await this.#terms(origin));
    const http = o.handshakeTransport ?? fetchTransport();
    const a2a = o.a2aHandshakeTransport ?? a2aTransport();
    // The initiator dials only after its preflight, which has awaited `target`.
    const transport: HandshakeTransport = { post: async (url, body, opts) => ((await target).binding === 'a2a' ? a2a : http).post(url, body, opts) };
    const initiator = new HandshakeInitiator({
      chain: o.handshakeChain,
      signer: o.signer,
      genesis: o.genesis,
      bureau: o.bureau,
      buyerToken: o.buyerToken,
      lineId: o.lineId,
      now: this.#now,
      transport,
      ...(cards === undefined ? {} : { cards: { verifiedCard: reuseRead((t) => cards.verifiedCard(t), req.sellerToken, early?.card) } }),
      ...(badges === undefined ? {} : { badges: { verifyBadge: reuseRead((t) => badges.verifyBadge(t), req.sellerToken, early?.badge) } }),
      ...(o.registry === undefined ? {} : { registry: o.registry }),
    });
    const cycleBudget = req.cycleBudget ?? o.cycleBudget;
    const handshake = await initiator.open({
      url: target.then((t) => t.url),
      sellerBadge: agentTokenAddress(o.registry ?? TESTNET_CIS8004, req.sellerToken),
      limit: plan.limit,
      cycleMs: req.cycleMs,
      maxLanes: req.maxLanes,
      // The buyer's own caps; the seller's quoted price is checked against them.
      maxPricePerCall: req.maxPricePerCall,
      cycleBudget: cycleBudget ?? plan.limit,
      ...(req.offeredPricePerCall === undefined ? {} : { offeredPricePerCall: req.offeredPricePerCall }),
      expectedTermsHash: termsHash,
      ...(req.payTo === undefined ? {} : { expectedPayTo: accountAddressFromBase58(req.payTo) }),
    });
    const hash = agreementHash(handshake.agreement);
    const opening = { agreementHash: toHex(hash), sellerToken: req.sellerToken.toString(), origin };
    let openTx: SubmitResult;
    try {
      openTx = await this.#sendOpen(encodeOpenTabParams(handshake.openTab));
    } catch (e) {
      throw await this.#openUnanswered(e, hash, opening);
    }
    let found: { tabId: bigint; view: TabView };
    try {
      found = await this.#findOpened(hash);
    } catch (e) {
      throw withOpening(e, { ...opening, openTxHash: openTx.txHash }, `openTab ${openTx.txHash} finalized: find the tab by its agreement hash (findTab) and attach it`);
    }
    const tab = this.#tab(found.tabId, found.view, origin, req.maxPricePerCall, cycleBudget);
    this.#tabs.set(origin, tab);
    return { tab, limit: found.view.limit, bounds: plan.bounds, handshake, handshakeBinding: (await target).binding, openTx };
  }

  /**
   * The line's open tab whose agreement hash is `agreementHash` (an openTab whose error carried
   * `details.agreementHash`), or null when the line has none. Attach it with {@link attach}.
   */
  async findTab(agreementHash: Uint8Array): Promise<bigint | null> {
    return (await this.#lookUp(agreementHash))?.tabId ?? null;
  }

  /** `openTab` through the facilitator; an answer that was lost is sent again once (the same transaction). */
  async #sendOpen(parameter: Uint8Array): Promise<SubmitResult> {
    try {
      return await this.#sender.submit(this.#o.wallet, 'openTab', parameter);
    } catch (e) {
      const requestKey = e instanceof ClientError && UNRESOLVED_CODES.has(e.code) ? e.details['requestKey'] : undefined;
      if (typeof requestKey !== 'string') throw e;
      return this.#sender.resendSubmit(requestKey);
    }
  }

  /**
   * The error of an openTab that did not get a clear answer, with what is known of its tab: when the
   * outcome is open, the line is read once more, and a tab found there is named (`details.tabId`).
   */
  async #openUnanswered(e: unknown, hash: Uint8Array, opening: Record<string, unknown>): Promise<ClientError> {
    if (!(e instanceof ClientError && UNRESOLVED_CODES.has(e.code))) return withOpening(e, opening);
    const found = await this.#lookUp(hash).catch(() => null);
    if (found !== null) {
      return withOpening(e, { ...opening, tabId: found.tabId.toString() }, `tab ${found.tabId} with this agreement is open on chain: attach it`);
    }
    return withOpening(e, opening, 'the openTab may still land: find the tab by its agreement hash (findTab) before opening another');
  }

  /**
   * Attaches to a tab already open on this line (after a restart): reads it from the chain and
   * resyncs every lane from the seller's signed lane snapshot (`GET /tab/:id`). `maxPricePerCall`
   * and `cycleBudget` (default the client's) are the buyer's own caps, as at {@link openTab}.
   */
  async attach(tabId: bigint, opts: { readonly url: string; readonly maxPricePerCall: bigint; readonly cycleBudget?: bigint }): Promise<Tab> {
    assertSellerUrl(opts.url, this.#allowPrivate);
    const view = await this.#o.chain.tabOf(tabId);
    if (view === null) throw new ClientError('unknown_tab', `tab ${tabId} does not exist`);
    if (view.lineId !== this.#o.lineId) throw new ClientError('wrong_line', `tab ${tabId} belongs to line ${view.lineId}`);
    const origin = new URL(opts.url).origin;
    const tab = this.#tab(tabId, view, origin, opts.maxPricePerCall, opts.cycleBudget ?? this.#o.cycleBudget);
    await tab.resync();
    this.#tabs.set(origin, tab);
    return tab;
  }

  /** The tab this client opened or attached with the seller at `url`'s origin, if any. */
  tabAt(url: string | URL): Tab | undefined {
    return this.#tabs.get(new URL(url).origin);
  }

  /**
   * Pays one request with the tab this client holds with that seller (a voucher, no chain
   * transaction) and returns the seller's answer. Without a tab there, it pays a one-off x402 `exact`
   * payment ({@link payExact}) only when the origin is listed in `exactOrigins`; otherwise it sends
   * the request unpaid and returns any answer but a 402. Throws, on a 402 it does not pay:
   * `exact_not_allowed` when the origin is not in `exactOrigins` (or its exact accepts are not CCD
   * within `maxExactAmount`), `no_exact_offer` when the seller offers no exact payment (open a tab),
   * and `exact_budget_exhausted` past `exactBudget`.
   */
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(new Request(input, init).url);
    const tab = this.#tabs.get(url.origin);
    if (tab !== undefined) return tab.fetch(input, init);
    if (this.#exactOrigins.has(url.origin)) return (await this.payExact(input, init)).response;
    const { request, send } = await this.#request(input, init);
    const res = await send(new Headers(request.headers));
    if (res.status !== 402) return res;
    const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
    await res.body?.cancel().catch(() => undefined);
    if (header === null || exactOffer(header, this.#network) === null) {
      throw new ClientError('no_exact_offer', `${url.origin} offers no x402 exact payment on ${this.#network}; open a tab instead`, { status: 402 });
    }
    throw new ClientError(
      'exact_not_allowed',
      `${url.origin} asks for an x402 exact payment and this client holds no tab there; fetch pays exact only to exactOrigins (or call payExact)`,
      { status: 402, details: { origin: url.origin } },
    );
  }

  /**
   * Pays one request with x402 `exact`, whatever tabs are open: sends it unpaid, and on a 402 that
   * offers exact on this network pays one CCD transfer from the buyer wallet to the seller's
   * agentWallet (sponsored by the facilitator, a fresh payment-identifier on every payment) and
   * sends it again. An answer that is not a 402 is returned unpaid (`payment: null`). Each payment is
   * at most `maxExactAmount`, and all of them together at most `exactBudget`. Exact payments share
   * the wallet's queue with its sponsored updates, so their nonces never race.
   */
  async payExact(input: string | URL | Request, init?: RequestInit): Promise<ExactPurchase> {
    const { request, send } = await this.#request(input, init);
    this.#exact ??= new ExactPayer({
      wallet: this.#o.wallet,
      network: this.#network,
      nextNonce: (address) => this.#o.chain.nextNonce(address),
      ...(this.#o.maxExactAmount === undefined ? {} : { maxAmount: this.#o.maxExactAmount }),
      ...(this.#o.exactBudget === undefined ? {} : { budget: this.#o.exactBudget }),
      ...(this.#o.paymentId === undefined ? {} : { paymentId: this.#o.paymentId }),
    });
    const wallet = this.#o.wallet.address;
    return this.#exact.purchase(request, send, (task) => this.#sender.exclusive(wallet, task));
  }

  /** microCCD of the x402 exact payments this client has signed (counted against `exactBudget`). */
  exactSpent(): bigint {
    return this.#exact?.spent ?? 0n;
  }

  /**
   * A request to a seller (its URL checked), and how to send it with given headers. The caller's
   * `signal` goes with every send: it is how a caller bounds `fetch` without a tab and `payExact`.
   * It is the caller's own signal, not the copy `new Request` makes of it: the copy follows the
   * caller's signal through a weak reference only, so once nothing else holds the request it can
   * be collected before the caller aborts, and the send would then never end.
   */
  async #request(input: string | URL | Request, init?: RequestInit): Promise<{ request: ExactRequest; send: (headers: Headers) => Promise<Response> }> {
    const req = new Request(input, init);
    const url = new URL(req.url);
    assertSellerUrl(url, this.#allowPrivate);
    const body = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.arrayBuffer());
    const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : null;
    const send = (headers: Headers): Promise<Response> =>
      this.#fetch(url, { method: req.method, headers, redirect: 'manual', ...(signal === null ? {} : { signal }), ...(body === null ? {} : { body }) });
    return { request: { url, method: req.method, headers: req.headers, body }, send };
  }

  #tab(tabId: bigint, view: TabView, origin: string, maxPricePerCall: bigint, cycleBudget: bigint | undefined): Tab {
    const o = this.#o;
    return new Tab({
      tabId,
      view,
      genesis: o.genesis,
      bureau: o.bureau,
      network: this.#network,
      origin,
      signer: o.signer,
      wallet: o.wallet,
      chain: o.chain,
      sender: this.#sender,
      fetch: this.#fetch,
      now: this.#now,
      maxPricePerCall,
      // After a seller key rotation, receipts and acks under the seller's current key verify.
      sellerOf: (token) => o.handshakeChain.sellerOf(token),
      ...(cycleBudget === undefined ? {} : { cycleBudget }),
      ...(o.maxResponseBytes === undefined ? {} : { maxResponseBytes: o.maxResponseBytes }),
      ...(o.callTimeoutMs === undefined ? {} : { callTimeoutMs: o.callTimeoutMs }),
      ...(o.controlTimeoutMs === undefined ? {} : { controlTimeoutMs: o.controlTimeoutMs }),
      ...(o.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: o.drainTimeoutMs }),
      ...(o.log === undefined ? {} : { log: o.log }),
      ...(this.#allowPrivate ? { allowPrivateHosts: true } : {}),
    });
  }

  /** The seller's terms document (`GET <origin>/.well-known/ccd-tab/terms`), read under the control deadline. */
  async #terms(origin: string): Promise<Uint8Array> {
    const url = `${origin}${TERMS_PATH}`;
    assertSellerUrl(url, this.#allowPrivate);
    const limit = deadline(this.#o.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS, `GET ${TERMS_PATH}`);
    try {
      const res = await untilAborted(this.#fetch(url, { redirect: 'manual', signal: limit.signal }), limit.signal);
      const bytes = await readBody(res, MAX_TERMS_BYTES, limit.signal);
      if (!res.ok || bytes === null) throw new ClientError('terms_unavailable', `GET ${TERMS_PATH} answered ${res.status}`, { status: res.status });
      return bytes;
    } finally {
      limit.clear();
    }
  }

  /** The line's open tab whose agreement hash is `hash`, or null. */
  async #lookUp(hash: Uint8Array): Promise<{ tabId: bigint; view: TabView } | null> {
    const line = await this.#o.chain.lineOf(this.#o.lineId);
    if (line === null) throw new ClientError('line_not_found', `line ${this.#o.lineId} does not exist`);
    for (const tabId of line.openTabs) {
      const view = await this.#o.chain.tabOf(tabId);
      if (view !== null && bytesEqual(view.agreementHash, hash)) return { tabId, view };
    }
    return null;
  }

  /**
   * The tab a finalized openTab opened: the line is read again (waits of `reconcile.delayMs`,
   * doubling) when it cannot be read or does not show the tab yet (a node that lags).
   */
  async #findOpened(hash: Uint8Array): Promise<{ tabId: bigint; view: TabView }> {
    let delay = this.#o.reconcile?.delayMs ?? 1_000;
    for (let attempt = 0; ; attempt++) {
      let failure: unknown;
      try {
        const found = await this.#lookUp(hash);
        if (found !== null) return found;
        failure = new ClientError('tab_not_found', 'openTab finalized but the line has no tab with this agreement');
      } catch (e) {
        failure = e;
      }
      if (attempt >= FIND_TAB_RETRIES) throw failure;
      await sleep(delay);
      delay *= 2;
    }
  }
}
