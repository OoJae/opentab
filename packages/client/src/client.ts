/**
 * OpenTabClient: the buyer agent's entry point. It reads a seller's 402 offer, opens a tab with it
 * (mutual handshake, then an agent-sent sponsored `openTab`) and attaches to tabs already open.
 * The returned {@link Tab} pays calls with vouchers and settles once per cycle.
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
  type TabView,
  TESTNET_CIS8004,
} from '@opentab/codec';
import {
  type CardSource,
  HANDSHAKE_PATH,
  type HandshakeChain,
  HandshakeInitiator,
  type HandshakeOutcome,
  type HandshakeTransport,
} from '@opentab/handshake';
import type { AccountTxSigner } from '@opentab/keyd';
import { ClientError } from './errors.js';
import type { ClientChain, FacilitatorPort } from './ports.js';
import { SponsoredSender } from './sponsored.js';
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
  /** Default: the handshake's guarded `fetchTransport` (https only). */
  readonly handshakeTransport?: HandshakeTransport;
  /** P1: require the dialled URL to be declared in the seller's registered card. */
  readonly cards?: CardSource;
  /** CIS-8004 registry of the agent badges. Default testnet `<12802,0>`. */
  readonly registry?: ContractAddress;
  /** Buyer-side cap on Σ max_price per cycle, per tab. */
  readonly cycleBudget?: bigint;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Seconds a sponsored transaction stays valid. Default 300. */
  readonly expirySeconds?: number;
  /** Largest paid response accepted. Default 8 MiB. */
  readonly maxResponseBytes?: number;
}

export interface OpenTabRequest {
  /** Any URL on the seller's origin (its 402 resource, for example). */
  readonly url: string;
  readonly sellerToken: bigint;
  /** Tab limit (microCCD), cycle length (ms) and lane count to propose. */
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
  /** The most one call may charge; usually the offer's `maxPricePerCall`. */
  readonly maxPricePerCall: bigint;
  /** The offer's `payTo`; the handshake requires it to be the seller's snapshot wallet. */
  readonly payTo?: string;
}

/** A tab opened by {@link OpenTabClient.openTab}, with the handshake that agreed it. */
export interface OpenedTab {
  readonly tab: Tab;
  readonly handshake: HandshakeOutcome;
  readonly openTx: { readonly txHash: string; readonly blockHash: string };
}

const MAX_TERMS_BYTES = 256 * 1024;

export class OpenTabClient {
  readonly #o: OpenTabClientOptions;
  readonly #sender: SponsoredSender;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #network: string;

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
    });
  }

  /**
   * Requests `url` without payment and reads the seller's ccd-tab/v1 batch-settlement offer from its
   * 402. Throws `no_tab_offer` when the answer is not a 402 offering a tab on this bureau.
   */
  async discover(url: string): Promise<BatchSettlementOffer> {
    const res = await this.#fetch(url, { headers: { accept: 'application/json' }, redirect: 'manual' });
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
   * Opens a tab: fetches the seller's terms document (its hash must be the agreement's
   * `terms_hash`), runs the handshake, sends `openTab` from the buyer wallet through the facilitator
   * and finds the new tab by its agreement hash among the line's open tabs.
   */
  async openTab(req: OpenTabRequest): Promise<OpenedTab> {
    const o = this.#o;
    const origin = new URL(req.url).origin;
    const termsHash = sha256(await this.#terms(origin));
    const initiator = new HandshakeInitiator({
      chain: o.handshakeChain,
      signer: o.signer,
      genesis: o.genesis,
      bureau: o.bureau,
      buyerToken: o.buyerToken,
      lineId: o.lineId,
      now: this.#now,
      ...(o.handshakeTransport === undefined ? {} : { transport: o.handshakeTransport }),
      ...(o.cards === undefined ? {} : { cards: o.cards }),
      ...(o.registry === undefined ? {} : { registry: o.registry }),
    });
    const handshake = await initiator.open({
      url: `${origin}${HANDSHAKE_PATH}`,
      sellerBadge: agentTokenAddress(o.registry ?? TESTNET_CIS8004, req.sellerToken),
      limit: req.limit,
      cycleMs: req.cycleMs,
      maxLanes: req.maxLanes,
      expectedTermsHash: termsHash,
      ...(req.payTo === undefined ? {} : { expectedPayTo: accountAddressFromBase58(req.payTo) }),
    });
    const openTx = await this.#sender.submit(o.wallet, 'openTab', encodeOpenTabParams(handshake.openTab));
    const { tabId, view } = await this.#findTab(agreementHash(handshake.agreement));
    return { tab: this.#tab(tabId, view, origin, req.maxPricePerCall), handshake, openTx };
  }

  /**
   * Attaches to a tab already open on this line (after a restart): reads it from the chain and
   * resyncs every lane from the seller's signed lane snapshot (`GET /tab/:id`).
   */
  async attach(tabId: bigint, opts: { readonly url: string; readonly maxPricePerCall: bigint }): Promise<Tab> {
    const view = await this.#o.chain.tabOf(tabId);
    if (view === null) throw new ClientError('unknown_tab', `tab ${tabId} does not exist`);
    if (view.lineId !== this.#o.lineId) throw new ClientError('wrong_line', `tab ${tabId} belongs to line ${view.lineId}`);
    const tab = this.#tab(tabId, view, new URL(opts.url).origin, opts.maxPricePerCall);
    await tab.resync();
    return tab;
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
