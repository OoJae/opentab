/**
 * The seller side of `batch-settlement` on Concordium as an x402 `SchemeNetworkServer`, over the
 * @opentab/seller `SellerEngine` (the seller's voucher and receipt store).
 *
 * The seller is the only party that can decide a voucher: lane continuity (`seq`,
 * `acked_cumulative`, `prev_receipt_hash`) and idempotency are checked against its own receipts.
 * So, like the upstream EVM binding's locally verified vouchers, the per-call work runs in this
 * scheme's hooks and returns x402 `skip` results; no facilitator round trip and no chain
 * transaction happens per call:
 *
 * - `onBeforeVerify`: `engine.begin` (domain, `request_hash` over the raw request, idempotency by
 *   commitmentId, freshness, the tab, the pinned session key signature, `max_price`, check_spend,
 *   lane continuity, PastDue, the limit with in-flight reservations);
 * - `onAfterVerify`: a replayed voucher skips the handler and gets its stored answer;
 * - `onBeforeSettle`: `engine.complete` signs the `ReceiptV1` over the response bytes, charging
 *   `requirements.amount` (the route price, or a lower `Settlement-Overrides` amount: dynamic pricing);
 * - `settleOnCancel`: a call whose handler failed is closed with a zero-charge receipt;
 * - `enrichPaymentRequiredResponse`: a `lane_out_of_sync` 402 carries the seller-signed receipt of
 *   the voucher's lane in the accept's `extra.corrective`.
 */
import { caip2FromGenesis, toHex } from '@opentab/codec';
import {
  batchSettlementRequirement,
  type CallTicket,
  type LaneReceiptJSON,
  parseTabPayment,
  paymentResponseJSON,
  SellerError,
  type SellerEngine,
  type SignedReceipt,
  type StoredResponse,
} from '@opentab/seller';
import type { HTTPTransportContext } from '@x402/core/server';
import type {
  AssetAmount,
  MoneyParser,
  Network,
  PaymentFlowConfig,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
  SchemePaymentRequiredContext,
  SchemeServerHooks,
  SettleContext,
  SettleResponse,
  SupportedKind,
  VerifiedPaymentCanceledContext,
  VerifyContext,
  VerifyResultContext,
} from '@x402/core/types';
import { convertToTokenAmount, parseMoney } from '@x402/core/utils';
import { BATCH_SETTLEMENT, CCD_ASSET, CCD_DECIMALS, CCD_TAB_BINDING } from '../constants.js';
import { u64String } from '../types.js';
import { type CallRequestReader, honoCallRequest } from './request.js';

export interface BatchSettlementServerOptions {
  /** The seller's engine (@opentab/seller): its config names the genesis, bureau and seller token. */
  readonly engine: SellerEngine;
  /** Where the seller serves its terms document (its SHA-256 is every agreement's `terms_hash`). */
  readonly termsUrl: string;
  /** Reads the raw paid request. Default: {@link honoCallRequest} for `@x402/hono`. */
  readonly requestOf?: CallRequestReader;
  /** Responses up to this size are kept for voucher replays. Default 256 KiB. */
  readonly maxRetainedResponseBytes?: number;
}

/** Per-payment state between the hooks, keyed by the payment payload object (as the EVM binding does). */
type CallState =
  | { readonly kind: 'serve'; readonly ticket: CallTicket; cancelStatus?: number }
  | { readonly kind: 'replay'; readonly receipt: SignedReceipt; readonly response: StoredResponse | null; retained: boolean }
  | { readonly kind: 'refused'; readonly error: SellerError };

const NOT_RETAINED = { error: 'response_not_retained', message: 'this voucher was already answered; its response was not kept' };

export class BatchSettlementConcordiumServerScheme implements SchemeNetworkServer {
  readonly scheme = BATCH_SETTLEMENT;
  /** No on-wire assetTransferMethod: value moves at redemption, in native CCD. */
  readonly defaultAssetTransferMethod = 'default';
  /** Verify before the handler, receipt after it. */
  readonly paymentFlows = {
    default: { supported: ['authorization'], default: 'authorization' },
  } as const satisfies Record<string, PaymentFlowConfig>;
  readonly schemeHooks: SchemeServerHooks;
  readonly network: Network;
  readonly #engine: SellerEngine;
  readonly #termsUrl: string;
  readonly #requestOf: CallRequestReader;
  readonly #maxRetained: number;
  readonly #moneyParsers: MoneyParser[] = [];
  readonly #calls = new WeakMap<object, CallState>();

  constructor(opts: BatchSettlementServerOptions) {
    this.#engine = opts.engine;
    this.#termsUrl = opts.termsUrl;
    this.#requestOf = opts.requestOf ?? honoCallRequest();
    this.#maxRetained = opts.maxRetainedResponseBytes ?? 256 << 10;
    this.network = caip2FromGenesis(opts.engine.config.genesis) as Network;
    this.schemeHooks = {
      onBeforeVerify: (ctx) => this.#beforeVerify(ctx),
      onAfterVerify: (ctx) => this.#afterVerify(ctx),
      onBeforeSettle: (ctx) => this.#beforeSettle(ctx),
    };
  }

  /** Adds a parser for Money prices (tried before the built-in `"<n> CCD"` form). */
  registerMoneyParser(parser: MoneyParser): this {
    this.#moneyParsers.push(parser);
    return this;
  }

  getAssetDecimals(asset: string): number | undefined {
    return asset === CCD_ASSET ? CCD_DECIMALS : undefined;
  }

  /**
   * `{ amount: "<microCCD>", asset: "CCD" }` passes through; Money goes through the registered
   * parsers, then `"<n> CCD"`. There is no USD default: ccd-tab/v1 settles native CCD.
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    if (network !== this.network) throw new Error(`this seller serves ${this.network}, not ${network}`);
    if (typeof price === 'object' && price !== null && 'amount' in price) {
      if (price.asset !== CCD_ASSET) throw new Error(`batch-settlement on Concordium settles ${CCD_ASSET}, not ${price.asset}`);
      if (!u64String.safeParse(price.amount).success) throw new Error('amount must be a u64 decimal count of microCCD');
      return { amount: price.amount, asset: CCD_ASSET, extra: price.extra ?? {} };
    }
    const { amount, symbol } = parseMoney(price);
    for (const parser of this.#moneyParsers) {
      const parsed = await parser(amount, network);
      if (parsed !== null) return parsed;
    }
    if (symbol === CCD_ASSET) return { amount: convertToTokenAmount(amount, CCD_DECIMALS), asset: CCD_ASSET, extra: {} };
    throw new Error(`price ${JSON.stringify(price)}: price batch-settlement in CCD ({ amount, asset: "CCD" } or "<n> CCD")`);
  }

  /**
   * The ccd-tab/v1 accept, built by @opentab/seller's `batchSettlementRequirement` so it is the
   * same object, in the same key order, that tab-gate sends. Extra keys of the route are kept after it.
   */
  async enhancePaymentRequirements(requirements: PaymentRequirements, _kind: SupportedKind, _extensions: string[]): Promise<PaymentRequirements> {
    if (requirements.asset !== CCD_ASSET) throw new Error(`batch-settlement on Concordium settles ${CCD_ASSET}, not ${requirements.asset}`);
    const cfg = this.#engine.config;
    const accept = batchSettlementRequirement({
      network: this.network,
      bureau: cfg.bureau,
      sellerToken: cfg.sellerToken,
      payTo: requirements.payTo,
      termsUrl: this.#termsUrl,
      maxPricePerCall: BigInt(requirements.amount),
      maxTimeoutSeconds: requirements.maxTimeoutSeconds,
    });
    const extra: Record<string, unknown> = { ...accept.extra };
    for (const [k, v] of Object.entries(requirements.extra)) if (!(k in extra)) extra[k] = v;
    return { ...accept, extra };
  }

  validateFacilitatorSupport(network: Network, kind: SupportedKind): string | void {
    const extra = kind.extra ?? {};
    if (extra['binding'] !== CCD_TAB_BINDING) return `the facilitator's ${BATCH_SETTLEMENT} kind on ${network} is not ${CCD_TAB_BINDING}`;
    const bureau = extra['bureau'] as { index?: unknown; subindex?: unknown } | undefined;
    const cfg = this.#engine.config.bureau;
    if (bureau?.index !== cfg.index.toString() || bureau.subindex !== cfg.subindex.toString()) {
      return `the facilitator serves another tab_bureau than <${cfg.index},${cfg.subindex}>`;
    }
  }

  /** A failed or thrown handler: close the admitted call with a zero-charge receipt. */
  settleOnCancel(ctx: VerifiedPaymentCanceledContext): PaymentRequirements | void {
    const state = this.#calls.get(ctx.paymentPayload);
    if (state?.kind !== 'serve') return;
    state.cancelStatus = ctx.responseStatus ?? 500;
    const r = ctx.requirements;
    return { scheme: r.scheme, network: r.network, asset: r.asset, amount: '0', payTo: r.payTo, maxTimeoutSeconds: r.maxTimeoutSeconds, extra: { ...r.extra } };
  }

  /** A `lane_out_of_sync` refusal carries the seller-signed receipt of the voucher's lane. */
  enrichPaymentRequiredResponse = async (ctx: SchemePaymentRequiredContext): Promise<PaymentRequirements[] | void> => {
    if (ctx.paymentPayload === undefined) return;
    const state = this.#calls.get(ctx.paymentPayload);
    if (state?.kind !== 'refused' || state.error.code !== 'lane_out_of_sync') return;
    this.#calls.delete(ctx.paymentPayload);
    const d = state.error.details;
    const lanes = ((d['lanes'] as LaneReceiptJSON[] | undefined) ?? []).filter((l) => l.lane === d['lane']);
    const corrective = { tabId: d['tabId'], lanes };
    return ctx.requirements.map((r) =>
      r.scheme === this.scheme && r.network === this.network ? { ...r, extra: { ...r.extra, corrective } } : r,
    );
  };

  // -- hooks --------------------------------------------------------------------

  async #beforeVerify(ctx: VerifyContext): Promise<void | { skip: true; result: { isValid: boolean; invalidReason?: string; invalidMessage?: string; extra?: Record<string, unknown> } }> {
    const req = ctx.requirements;
    if (req.scheme !== this.scheme || req.network !== this.network) return;
    try {
      const payment = parseTabPayment(ctx.paymentPayload.payload);
      const request = await this.#requestOf(ctx.transportContext);
      const begun = await this.#engine.begin(payment, request, BigInt(req.amount));
      if (begun.kind === 'serve') {
        this.#calls.set(ctx.paymentPayload, { kind: 'serve', ticket: begun.ticket });
        return { skip: true, result: { isValid: true, extra: { commitmentId: toHex(begun.ticket.commitmentId) } } };
      }
      this.#calls.set(ctx.paymentPayload, { kind: 'replay', receipt: begun.receipt, response: begun.response, retained: false });
      return { skip: true, result: { isValid: true, extra: { commitmentId: toHex(begun.receipt.receipt.voucherHash), replayed: true } } };
    } catch (e) {
      if (!(e instanceof SellerError)) throw e;
      this.#calls.set(ctx.paymentPayload, { kind: 'refused', error: e });
      return { skip: true, result: { isValid: false, invalidReason: e.code, invalidMessage: e.message } };
    }
  }

  async #afterVerify(ctx: VerifyResultContext): Promise<void | { skipHandler: true; response: { contentType: string; body: unknown } }> {
    const state = this.#calls.get(ctx.paymentPayload);
    if (state?.kind !== 'replay' || !ctx.result.isValid) return;
    const replay = replayAnswer(state.response);
    state.retained = replay.retained;
    return { skipHandler: true, response: { contentType: replay.contentType, body: replay.body } };
  }

  async #beforeSettle(ctx: SettleContext): Promise<void | { abort: true; reason: string; message?: string } | { skip: true; result: SettleResponse }> {
    const state = this.#calls.get(ctx.paymentPayload);
    if (ctx.requirements.scheme !== this.scheme || ctx.requirements.network !== this.network) return;
    if (state === undefined || state.kind === 'refused') return { abort: true, reason: 'not_verified', message: 'no admitted voucher for this payment' };
    this.#calls.delete(ctx.paymentPayload);
    if (state.kind === 'replay') return { skip: true, result: this.#settled(state.receipt, state.retained) };

    let response: StoredResponse;
    if (ctx.phase === 'cancel') {
      response = { status: state.cancelStatus ?? 500, contentType: null, body: new Uint8Array() };
    } else {
      const t = ctx.transportContext as HTTPTransportContext | undefined;
      const contentType = Object.entries(t?.responseHeaders ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? null;
      // @x402/hono settles only answers below 400.
      response = { status: 200, contentType, body: t?.responseBody === undefined ? new Uint8Array() : new Uint8Array(t.responseBody) };
    }
    try {
      const done = await this.#engine.complete(state.ticket, {
        charge: BigInt(ctx.requirements.amount),
        response,
        retain: ctx.phase !== 'cancel' && response.body.byteLength <= this.#maxRetained,
      });
      return { skip: true, result: this.#settled(done.receipt, done.fresh) };
    } catch (e) {
      return { abort: true, reason: 'receipt_unavailable', message: (e as Error).message };
    }
  }

  /**
   * The x402 settlement result of a receipt: no transaction (value moves at redemption), the
   * commitment identifier and the signed receipt in `extra`, exactly the object tab-gate sends
   * as its PAYMENT-RESPONSE, plus `retained: false` when the body sent is not the one receipted.
   */
  #settled(receipt: SignedReceipt, retained: boolean): SettleResponse {
    return {
      success: true,
      transaction: '',
      network: this.network,
      amount: '',
      extra: { ...paymentResponseJSON(receipt), ...(retained ? {} : { retained: false }) },
    };
  }
}

/**
 * What a replay can send back through x402's skip-handler response, which re-serializes the body
 * (`c.json` / `c.html`): the stored body only when that re-serialization gives the same bytes the
 * receipt hashed, otherwise a `response_not_retained` notice (the receipt then binds no body).
 */
function replayAnswer(stored: StoredResponse | null): { contentType: string; body: unknown; retained: boolean } {
  if (stored !== null) {
    const ct = stored.contentType ?? '';
    let text: string | null = null;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stored.body);
    } catch {
      text = null;
    }
    if (text !== null && ct.includes('text/html')) return { contentType: ct, body: text, retained: true };
    if (text !== null && ct.includes('json')) {
      try {
        const value = JSON.parse(text) as unknown;
        if (value && JSON.stringify(value) === text) return { contentType: ct, body: value, retained: true };
      } catch {
        // not JSON after all
      }
    }
  }
  return { contentType: 'application/json', body: NOT_RETAINED, retained: false };
}
