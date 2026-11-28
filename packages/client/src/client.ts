/**
 * OpenTabClient: the buyer agent's entry point. It reads a seller's 402 offer, opens a tab with it
 * (mutual handshake, then an agent-sent sponsored `openTab`) and attaches to tabs already open.
 * The returned {@link Tab} pays calls with vouchers and settles once per cycle.
 *
 * {@link OpenTabClient.fetch} pays one request: through the tab this client holds with that seller
 * when there is one, otherwise with a one-off x402 `exact` CCD payment ({@link OpenTabClient.payExact}).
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
import { ClientError } from './errors.js';
import { ExactPayer, type ExactPurchase } from './exact.js';
import type { ClientChain, FacilitatorPort } from './ports.js';
import { type OpenTabReads, openTabRefused, planOpenTab, readOpenTabFacts } from './room.js';
import { type ReconcileOptions, SponsoredSender } from './sponsored.js';
import { Tab, type TabSigner } from './tab.js';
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
  /** Buyer-side cap on Σ max_price per cycle, per tab. */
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
  /** Most one x402 exact payment may cost, microCCD. Default 25 CCD. */
  readonly maxExactAmount?: bigint;
  /** A fresh x402 payment-identifier per exact payment. Default @x402/extensions `generatePaymentId()`. */
  readonly paymentId?: () => string;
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
  /** The most one call may charge; usually the offer's `maxPricePerCall`. */
  readonly maxPricePerCall: bigint;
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

/** `read`, answering `token` with the read already started (when there is one) instead of a second one. */
function reuseRead<T>(read: (token: bigint) => Promise<T>, token: bigint, early: Promise<T> | undefined): (t: bigint) => Promise<T> {
  return early === undefined ? read : (t) => (t === token ? early : read(t));
}

export class OpenTabClient {
  readonly #o: OpenTabClientOptions;
  readonly #sender: SponsoredSender;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #network: string;
  /** The tab this client holds with each seller origin (opened or attached here; the latest wins). */
  readonly #tabs = new Map<string, Tab>();
  #exact: ExactPayer | undefined;

  constructor(opts: OpenTabClientOptions) {
    if (opts.genesis.length !== 32) throw new RangeError('genesis must be 32 bytes');
    this.#o = opts;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
    this.#network = caip2FromGenesis(opts.genesis);
    this.#sender = new SponsoredSender({
      chain: opts.chain,
      facilitator: opts.facilitator,
      bureau: opts.bureau,
      now: this.#now,
      ...(opts.expirySeconds === undefined ? {} : { expirySeconds: opts.expirySeconds }),
      ...(opts.reconcile === undefined ? {} : { reconcile: opts.reconcile }),
    });
  }

  /**
   * Requests `url` without payment and reads the seller's ccd-tab/v1 batch-settlement offer from its
   * 402. Throws `no_tab_offer` when the answer is not a 402 offering a tab on this bureau.
   * `method: 'POST'` asks with an empty JSON object (`{}`), for a seller whose priced route takes
   * only POST (Notary's `POST /v1/lint/bulk`); a tab-gate answers 402 before it reads the body.
   */
  async discover(url: string, opts: { readonly method?: 'GET' | 'POST' } = {}): Promise<BatchSettlementOffer> {
    const init: RequestInit =
      opts.method === 'POST'
        ? { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '{}', redirect: 'manual' }
        : { headers: { accept: 'application/json' }, redirect: 'manual' };
    const res = await this.#fetch(url, init);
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
   */
  async openTab(req: OpenTabRequest): Promise<OpenedTab> {
    const o = this.#o;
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
    const handshake = await initiator.open({
      url: target.then((t) => t.url),
      sellerBadge: agentTokenAddress(o.registry ?? TESTNET_CIS8004, req.sellerToken),
      limit: plan.limit,
      cycleMs: req.cycleMs,
      maxLanes: req.maxLanes,
      expectedTermsHash: termsHash,
      ...(req.payTo === undefined ? {} : { expectedPayTo: accountAddressFromBase58(req.payTo) }),
    });
    const openTx = await this.#sender.submit(o.wallet, 'openTab', encodeOpenTabParams(handshake.openTab));
    const { tabId, view } = await this.#findTab(agreementHash(handshake.agreement));
    const tab = this.#tab(tabId, view, origin, req.maxPricePerCall);
    this.#tabs.set(origin, tab);
    return { tab, limit: view.limit, bounds: plan.bounds, handshake, handshakeBinding: (await target).binding, openTx };
  }

  /**
   * Attaches to a tab already open on this line (after a restart): reads it from the chain and
   * resyncs every lane from the seller's signed lane snapshot (`GET /tab/:id`).
   */
  async attach(tabId: bigint, opts: { readonly url: string; readonly maxPricePerCall: bigint }): Promise<Tab> {
    const view = await this.#o.chain.tabOf(tabId);
    if (view === null) throw new ClientError('unknown_tab', `tab ${tabId} does not exist`);
    if (view.lineId !== this.#o.lineId) throw new ClientError('wrong_line', `tab ${tabId} belongs to line ${view.lineId}`);
    const origin = new URL(opts.url).origin;
    const tab = this.#tab(tabId, view, origin, opts.maxPricePerCall);
    await tab.resync();
    this.#tabs.set(origin, tab);
    return tab;
  }

  /** The tab this client opened or attached with the seller at `url`'s origin, if any. */
  tabAt(url: string | URL): Tab | undefined {
    return this.#tabs.get(new URL(url).origin);
  }

  /**
   * Pays one request: with the tab this client holds with that seller when there is one (a voucher,
   * no chain transaction), otherwise with a one-off x402 `exact` payment ({@link payExact}). Returns
   * the seller's answer. Throws `no_exact_offer` when there is no tab and the seller's 402 offers no
   * exact payment (open a tab), and `exact_not_allowed` when its exact accepts are not CCD within
   * `maxExactAmount`.
   */
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const tab = this.tabAt(new Request(input, init).url);
    if (tab !== undefined) return tab.fetch(input, init);
    return (await this.payExact(input, init)).response;
  }

  /**
   * Pays one request with x402 `exact`, whatever tabs are open: sends it unpaid, and on a 402 that
   * offers exact on this network pays one CCD transfer from the buyer wallet to the seller's
   * agentWallet (sponsored by the facilitator, a fresh payment-identifier on every payment) and
   * sends it again. An answer that is not a 402 is returned unpaid (`payment: null`). Exact payments
   * share the wallet's queue with its sponsored updates, so their nonces never race.
   */
  async payExact(input: string | URL | Request, init?: RequestInit): Promise<ExactPurchase> {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.arrayBuffer());
    const send = (headers: Headers): Promise<Response> =>
      this.#fetch(url, { method: req.method, headers, redirect: 'manual', ...(body === null ? {} : { body }) });
    this.#exact ??= new ExactPayer({
      wallet: this.#o.wallet,
      network: this.#network,
      nextNonce: (address) => this.#o.chain.nextNonce(address),
      ...(this.#o.maxExactAmount === undefined ? {} : { maxAmount: this.#o.maxExactAmount }),
      ...(this.#o.paymentId === undefined ? {} : { paymentId: this.#o.paymentId }),
    });
    const wallet = this.#o.wallet.address;
    return this.#exact.purchase({ url, method: req.method, headers: req.headers, body }, send, (task) => this.#sender.exclusive(wallet, task));
  }

  #tab(tabId: bigint, view: TabView, origin: string, maxPricePerCall: bigint): Tab {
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
      ...(o.cycleBudget === undefined ? {} : { cycleBudget: o.cycleBudget }),
      ...(o.maxResponseBytes === undefined ? {} : { maxResponseBytes: o.maxResponseBytes }),
    });
  }

  async #terms(origin: string): Promise<Uint8Array> {
    const res = await this.#fetch(`${origin}${TERMS_PATH}`, { redirect: 'manual' });
    const bytes = await readBody(res, MAX_TERMS_BYTES);
    if (!res.ok || bytes === null) throw new ClientError('terms_unavailable', `GET ${TERMS_PATH} answered ${res.status}`, { status: res.status });
    return bytes;
  }

  /** The line's open tab whose agreement hash is `hash`. */
  async #findTab(hash: Uint8Array): Promise<{ tabId: bigint; view: TabView }> {
    const line = await this.#o.chain.lineOf(this.#o.lineId);
    if (line === null) throw new ClientError('line_not_found', `line ${this.#o.lineId} does not exist`);
    for (const tabId of line.openTabs) {
      const view = await this.#o.chain.tabOf(tabId);
      if (view !== null && bytesEqual(view.agreementHash, hash)) return { tabId, view };
    }
    throw new ClientError('tab_not_found', 'openTab finalized but the line has no tab with this agreement');
  }
}
