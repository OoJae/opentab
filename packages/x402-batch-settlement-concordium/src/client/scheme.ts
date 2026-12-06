/**
 * The buyer side of `batch-settlement` on Concordium as an x402 `SchemeNetworkClient`.
 *
 * `createPaymentPayload` signs one ccd-tab/v1 `VoucherV1` on a free lane of an open tab (keyd
 * enforces `seq = last + 1`, the on-chain limit above `settled_total` and the cycle budget) and
 * returns `{ tabId, lane, voucher, sig }`, the payload @opentab/client's `Tab` sends. Zero chain
 * transactions per call.
 *
 * Two things a voucher needs are outside the x402 client interface, so the scheme keeps them in
 * a request scope that {@link BatchSettlementConcordiumClientScheme.bindFetch} opens around an
 * x402 fetch (for example `wrapFetchWithPayment` of `@x402/fetch`):
 * - `request_hash` binds the method, path-and-query and body of the paid request, which
 *   `createPaymentPayload(x402Version, requirements)` is never given;
 * - a lane may move on only after its receipt verifies against the exact response bytes, which
 *   the `onPaymentResponse` hook is never given. The bound fetch checks the receipt once the
 *   response arrives; the hook only handles the corrective `lane_out_of_sync` 402 (resync the lane
 *   from the seller-signed snapshot, then `{ recovered: true }` so the transport retries).
 *
 * Tabs come from @opentab/client (`OpenTabClient.openTab` / `attach`); resync and the once-per-cycle
 * settlement are delegated to that `Tab` (`GET /tab/:id`, `CloseVoucherV1`, `CloseAckV1`, one
 * sponsored `settleTab` through the facilitator's `/redeem`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ClientError,
  errorCodeOf,
  headOf,
  type LaneReceipt,
  Lanes,
  parseLaneSnapshot,
  parsePaymentResponse,
  PAYMENT_RESPONSE_HEADER,
  readBody,
  type Settlement,
  type Tab,
  type TabSigner,
  verifyReceipt,
} from '@opentab/client';
import {
  caip2FromGenesis,
  type ContractAddress,
  encodeVoucherV1,
  requestHash,
  sha256,
  type TabView,
  toHex,
  type VoucherV1,
} from '@opentab/codec';
import type { PaymentPolicy, PaymentResponseContext } from '@x402/core/client';
import type {
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeClientHooks,
  SchemeNetworkClient,
} from '@x402/core/types';
import { BATCH_SETTLEMENT, PRE_ADMISSION_CODES } from '../constants.js';
import { BindingError, correctiveOf, decodePaymentResponse, encodeReceiptObject, parseBatchRequirement, type VoucherPayload } from '../types.js';

export interface BatchSettlementClientOptions {
  /** Chain genesis (32 bytes) and the bureau instance every voucher names. */
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  /** keyd's buyer signer for the line's pinned session key (`KeydBuyerSigner` resyncs lanes). */
  readonly signer: TabSigner;
  readonly now?: () => number;
  /** Buyer-side cap on Σ max_price per cycle and tab (keyd enforces it). */
  readonly cycleBudget?: bigint;
  /** Largest paid response accepted. Default 8 MiB. */
  readonly maxResponseBytes?: number;
}

export interface TabRegistration {
  /** The seller's origin; only requests to it are paid from this tab. */
  readonly origin: string;
  /** Buyer-side cap on one voucher's `max_price` (the requirement's `amount`). */
  readonly maxPricePerCall?: bigint;
}

interface TabState {
  readonly tab: Tab;
  readonly origin: string;
  readonly maxPricePerCall: bigint | null;
  readonly lanes: Lanes;
  view: TabView;
  calls: number;
  inFlight: number;
  idle: (() => void)[];
  exclusive: Promise<void> | null;
  /** A lane ended in an unknown state; resync from the seller's snapshot before the next call. */
  needsResync: boolean;
  /** The issued_at of the last voucher signed on each lane: keyd signs only later ones. */
  readonly lastIssued: Map<number, bigint>;
}

interface PendingCall {
  readonly state: TabState;
  readonly lane: number;
  readonly voucher: VoucherV1;
  readonly commitmentId: Uint8Array;
  /** The payload object handed to x402 (hooks find their call by identity). */
  readonly payload: VoucherPayload;
  done: boolean;
}

interface RequestScope {
  readonly method: string;
  readonly url: URL;
  readonly body: Uint8Array;
  readonly calls: PendingCall[];
}


/** Keeps vouchers before every other accept a 402 offers (register with `x402Client.registerPolicy`). */
export const preferBatchSettlement: PaymentPolicy = (_version, requirements) => {
  const batch = requirements.filter((r) => r.scheme === BATCH_SETTLEMENT);
  return batch.length > 0 ? batch : requirements;
};

export class BatchSettlementConcordiumClientScheme implements SchemeNetworkClient {
  readonly scheme = BATCH_SETTLEMENT;
  readonly schemeHooks: SchemeClientHooks;
  /** CAIP-2 network this scheme pays on. */
  readonly network: string;
  readonly #o: BatchSettlementClientOptions;
  readonly #now: () => number;
  readonly #tabs = new Map<bigint, TabState>();
  readonly #scope = new AsyncLocalStorage<RequestScope>();

  constructor(opts: BatchSettlementClientOptions) {
    if (opts.genesis.length !== 32) throw new RangeError('genesis must be 32 bytes');
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.network = caip2FromGenesis(opts.genesis);
    this.schemeHooks = { onPaymentResponse: (ctx) => this.#onPaymentResponse(ctx) };
  }

  /** Pays requests to `origin` from `tab` (an open @opentab/client `Tab` of this line). */
  addTab(tab: Tab, registration: TabRegistration): void {
    const view = tab.view;
    this.#tabs.set(tab.tabId, {
      tab,
      origin: new URL(registration.origin).origin,
      maxPricePerCall: registration.maxPricePerCall ?? null,
      lanes: new Lanes(view.maxLanes),
      view,
      calls: 0,
      inFlight: 0,
      idle: [],
      exclusive: null,
      needsResync: false,
      lastIssued: new Map(),
    });
  }

  /** The buyer's view of a tab paid through x402: verified heads of each lane. */
  status(tabId: bigint): { calls: number; receiptedTotal: bigint; lanes: { lane: number; seq: bigint; cumulative: bigint; blocked: boolean }[] } {
    const s = this.#state(tabId);
    const heads = s.lanes.heads();
    return {
      calls: s.calls,
      receiptedTotal: heads.reduce((sum, h) => sum + h.cumulative, 0n),
      lanes: heads.map((h, lane) => ({ lane, seq: h.seq, cumulative: h.cumulative, blocked: s.lanes.isBlocked(lane) })),
    };
  }

  /**
   * Wraps an x402 payment fetch so the scheme sees each paid request and its response: it binds
   * `request_hash` to the request and verifies the `ReceiptV1` against the response bytes before
   * the lane moves on. Requests carry `accept-encoding: identity` (the receipt hashes the bytes as
   * received).
   */
  bindFetch(paymentFetch: typeof fetch): typeof fetch {
    return async (input, init) => {
      const req = new Request(input, init);
      const body = new Uint8Array(await req.arrayBuffer());
      const headers = new Headers(req.headers);
      headers.set('accept-encoding', 'identity');
      const scope: RequestScope = { method: req.method, url: new URL(req.url), body, calls: [] };
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      return this.#scope.run(scope, async () => {
        let res: Response;
        try {
          res = await paymentFetch(req.url, { method: req.method, headers, redirect: req.redirect, signal: req.signal, ...(hasBody ? { body } : {}) });
        } catch (e) {
          // The voucher may or may not have reached the seller.
          for (const call of scope.calls) if (!call.done) this.#finish(call, true);
          throw e;
        }
        return this.#complete(scope, res);
      });
    };
  }

  async createPaymentPayload(x402Version: number, requirements: PaymentRequirements, context?: PaymentPayloadContext): Promise<PaymentPayloadResult> {
    if (x402Version !== 2) throw new ClientError('unsupported_version', `batch-settlement on Concordium is x402 v2, not v${x402Version}`);
    let offer;
    try {
      offer = parseBatchRequirement(requirements, this.network, this.#o.bureau);
    } catch (e) {
      if (e instanceof BindingError) throw new ClientError(e.code, e.message);
      throw e;
    }
    const scope = this.#scope.getStore();
    if (scope === undefined) {
      throw new ClientError('unbound_request', 'a voucher binds its request: pay through BatchSettlementConcordiumClientScheme.bindFetch');
    }
    const state = [...this.#tabs.values()].find(
      (s) => s.view.sellerToken === offer.sellerToken && s.origin === scope.url.origin && s.view.status === 'Active',
    );
    if (state === undefined) throw new ClientError('no_tab', `no open tab with seller ${offer.sellerToken} at ${scope.url.origin}`);
    const maxPrice = offer.amount;
    if (state.maxPricePerCall !== null && maxPrice > state.maxPricePerCall) {
      throw new ClientError('price_too_high', `the seller asks ${maxPrice} per call, above this tab's cap ${state.maxPricePerCall}`);
    }
    if (context?.maxAmountPerPayment !== undefined && maxPrice > BigInt(context.maxAmountPerPayment)) {
      throw new ClientError('price_too_high', `the seller asks ${maxPrice} per call, above the spend cap ${context.maxAmountPerPayment}`);
    }

    await this.#enter(state);
    let lane: number | undefined;
    try {
      lane = await state.lanes.acquire();
      const head = state.lanes.head(lane);
      // issued_at strictly increases on a lane (keyd refuses another voucher at the same instant).
      const previous = state.lastIssued.get(lane);
      let issuedAt = BigInt(this.#now());
      if (previous !== undefined && issuedAt <= previous) issuedAt = previous + 1n;
      state.lastIssued.set(lane, issuedAt);
      const voucher: VoucherV1 = {
        genesis: this.#o.genesis,
        bureau: this.#o.bureau,
        tabId: state.tab.tabId,
        lane,
        seq: head.seq + 1n,
        ackedCumulative: head.cumulative,
        maxPrice,
        requestHash: requestHash(scope.method, scope.url.pathname + scope.url.search, scope.body),
        prevReceiptHash: head.receiptHash,
        issuedAt,
      };
      const tabLimit = state.view.settledTotal + state.view.limit;
      const sig = await this.#o.signer.signVoucher(voucher, this.#o.cycleBudget === undefined ? { tabLimit } : { tabLimit, cycleBudget: this.#o.cycleBudget });
      const voucherBytes = encodeVoucherV1(voucher);
      const payload: VoucherPayload = { tabId: state.tab.tabId.toString(), lane, voucher: toHex(voucherBytes), sig: toHex(sig) };
      scope.calls.push({ state, lane, voucher, commitmentId: sha256(voucherBytes), payload, done: false });
      return { x402Version: 2, payload: payload as unknown as Record<string, unknown> };
    } catch (e) {
      if (lane !== undefined) state.lanes.release(lane);
      this.#leave(state);
      throw e;
    }
  }

  /**
   * Settles a tab's cycle through @opentab/client: waits for calls in flight and holds new ones,
   * resyncs the `Tab` from the seller's signed lane snapshot (`GET /tab/:id`; keyd accepts only
   * receipts of vouchers it signed), then `tab.settle()` (CloseVoucherV1, the seller's CloseAckV1,
   * one sponsored `settleTab` through `/redeem` that forwards exactly the CCD due). Null when
   * nothing is due.
   */
  async settle(tab: Tab): Promise<Settlement | null> {
    const state = this.#state(tab.tabId);
    return this.#exclusive(state, async () => {
      await this.#resyncFromTab(state, true);
      const settlement = await state.tab.settle();
      state.view = state.tab.view;
      return settlement;
    });
  }

  /** Resyncs every lane from the seller's signed snapshot (after lanes were blocked). */
  async resync(tabId: bigint): Promise<void> {
    const state = this.#state(tabId);
    await this.#exclusive(state, () => this.#resyncFromTab(state, true));
  }

  // -- the response side --------------------------------------------------------

  /** Verifies the answer to the last voucher of the request and moves its lane on (or back). */
  async #complete(scope: RequestScope, res: Response): Promise<Response> {
    const open = scope.calls.filter((c) => !c.done);
    const call = open.at(-1);
    if (call === undefined) return res;
    for (const earlier of open.slice(0, -1)) this.#finish(earlier, true);

    const bytes = await readBody(res, this.#o.maxResponseBytes ?? 8 << 20);
    const rebuilt = (): Response =>
      new Response(nullBody(res.status, bytes), { status: res.status, statusText: res.statusText, headers: res.headers });
    const header = res.headers.get(PAYMENT_RESPONSE_HEADER);
    const decoded = header === null ? null : decodePaymentResponse(header);

    if (decoded?.kind === 'receipt') {
      try {
        const pr = parsePaymentResponse(encodeReceiptObject(decoded.receipt));
        const json = jsonOf(bytes);
        const retained =
          decoded.retained ?? !(res.status === 409 && errorCodeOf(json)?.error === 'response_not_retained');
        // A replay whose response the seller did not keep can only answer a resend of the same
        // voucher bytes. This scheme sends each voucher once, so on it the seller would charge for
        // a response the buyer never got.
        if (!retained) throw new ClientError('bad_receipt', 'the seller answered the first send of this voucher as a replay whose response it did not keep');
        if (bytes === null) throw new ClientError('response_too_large', 'the paid response exceeds maxResponseBytes');
        const receipt = verifyReceipt({
          voucher: call.voucher,
          commitmentId: call.commitmentId,
          receipt: pr.receipt,
          sig: pr.sig,
          // The openTab snapshot key and, after a seller key rotation, its current key (COR-14).
          sellerKeys: await call.state.tab.sellerKeysFor(pr.sig, pr.receipt),
          body: bytes,
        });
        if (toHex(pr.commitmentId) !== toHex(call.commitmentId) || pr.charged !== receipt.charged) {
          throw new ClientError('bad_receipt', 'PAYMENT-RESPONSE disagrees with its receipt');
        }
        call.state.lanes.advance(call.lane, headOf(receipt, pr.sig));
        call.state.calls++;
        this.#finish(call, false);
      } catch (e) {
        // Nothing the buyer can build on: the lane waits for the seller's snapshot.
        this.#finish(call, true);
        throw e;
      }
      return rebuilt();
    }
    if (decoded?.kind === 'malformed') {
      this.#finish(call, true);
      throw new ClientError('malformed_response', decoded.message);
    }
    // No receipt. A 402 is a refusal before admission, except a voucher the seller holds in flight
    // (the x402 SDK path answers that with 402 too); elsewhere only the known codes are.
    const code = errorCodeOf(jsonOf(bytes))?.error;
    const refused =
      decoded === null && code !== 'voucher_in_flight' && (res.status === 402 || (code !== undefined && PRE_ADMISSION_CODES.has(code)));
    await this.#settleOutcome(call, refused ? 'rewound' : 'blocked');
    return rebuilt();
  }

  /** The corrective 402 (`lane_out_of_sync`): resync the lane from the seller's snapshot and retry. */
  async #onPaymentResponse(ctx: PaymentResponseContext): Promise<void | { recovered: true }> {
    if (ctx.settleResponse !== undefined || ctx.paymentRequired === undefined) return;
    if (ctx.paymentRequired.error !== 'lane_out_of_sync') return;
    const call = this.#scope.getStore()?.calls.find((c) => !c.done && c.payload === (ctx.paymentPayload.payload as unknown));
    if (call === undefined) return;
    const corrective = correctiveOf(ctx.paymentRequired, this.network);
    try {
      if (corrective === null || corrective.tabId !== call.state.tab.tabId) throw new ClientError('malformed_response', 'no usable corrective snapshot');
      await this.#resyncLane(call.state, call.lane, parseLaneSnapshot(corrective.snapshot));
    } catch {
      call.state.lanes.block(call.lane);
    }
    const recovered = !call.state.lanes.isBlocked(call.lane);
    this.#finish(call, !recovered);
    return recovered ? { recovered: true } : undefined;
  }

  async #settleOutcome(call: PendingCall, outcome: 'rewound' | 'blocked'): Promise<void> {
    if (outcome === 'rewound') {
      // The voucher never reached the seller's books: put keyd's lane back on the last verified receipt.
      const last = call.state.lanes.head(call.lane).last;
      const resync = this.#o.signer.resyncLane;
      if (last === null || resync === undefined) {
        this.#finish(call, true);
        return;
      }
      try {
        await resync.call(this.#o.signer, last.receipt, last.sig);
        this.#finish(call, false);
      } catch {
        this.#finish(call, true);
      }
      return;
    }
    this.#finish(call, true);
  }

  /** Releases the call's lane (blocked when its state is unknown) and its in-flight slot. */
  #finish(call: PendingCall, block: boolean): void {
    if (call.done) return;
    call.done = true;
    if (block) {
      call.state.lanes.block(call.lane);
      call.state.needsResync = true;
    }
    call.state.lanes.release(call.lane);
    this.#leave(call.state);
  }

  // -- resync -------------------------------------------------------------------

  /**
   * Moves keyd's and the scheme's lane to a snapshot lane, as @opentab/client's Tab does: the
   * seller-signed receipt (under the tab's seller keys) and the buyer-signed voucher it answers must
   * both verify, and keyd is given both (after a restore keyd takes no receipt without its voucher).
   * A lane never moves back to a receipt older than its head, and moves only when keyd's answer is
   * the receipt itself. Throws when the lane cannot move.
   */
  async #resyncLane(state: TabState, lane: number, snapshot: readonly LaneReceipt[]): Promise<void> {
    const entry = snapshot.find((e) => e.lane === lane);
    if (entry === undefined) throw new ClientError('no_snapshot', `the seller has no receipt on lane ${lane}`);
    const { receipt, answered } = await state.tab.verifyLaneEntry(entry);
    if (receipt.seq < state.lanes.head(lane).seq) throw new ClientError('stale_snapshot', `the seller's receipt on lane ${lane} is older than the lane's head`);
    const resync = this.#o.signer.resyncLane;
    if (resync === undefined) throw new ClientError('no_resync', 'the signer cannot resync lanes');
    const at = syncedAt(await resync.call(this.#o.signer, receipt, entry.sig, answered));
    if (at !== null && (at.seq !== receipt.seq || at.chargedCumulative !== receipt.chargedCumulative)) {
      throw new ClientError('lane_not_moved', `keyd kept lane ${lane} at seq ${at.seq}, not the seller's receipt`);
    }
    state.lanes.reset(lane, headOf(receipt, entry.sig, answered.voucher.issuedAt));
    const previous = state.lastIssued.get(lane);
    if (previous === undefined || answered.voucher.issuedAt > previous) state.lastIssued.set(lane, answered.voucher.issuedAt);
  }

  /**
   * `tab.resync()` (GET /tab/:id through @opentab/client), then adopts the Tab's verified heads.
   * `strict` rethrows a failed resync; the automatic one before a call is best effort (the lane
   * stays blocked and the call takes another).
   */
  async #resyncFromTab(state: TabState, strict: boolean): Promise<void> {
    state.needsResync = false;
    try {
      await state.tab.resync();
    } catch (e) {
      if (strict) throw e;
      return;
    }
    const tabLanes = state.tab.status().lanes;
    for (const l of tabLanes) {
      const head = state.tab.laneHead(l.lane);
      if (l.blocked || head.seq === 0n) continue;
      if (state.lanes.isBlocked(l.lane) || head.seq >= state.lanes.head(l.lane).seq) state.lanes.reset(l.lane, head);
    }
    state.view = state.tab.view;
  }

  // -- concurrency --------------------------------------------------------------

  async #enter(state: TabState): Promise<void> {
    for (;;) {
      while (state.exclusive !== null) await state.exclusive;
      if (!state.needsResync) break;
      await this.#exclusive(state, () => this.#resyncFromTab(state, false));
    }
    state.inFlight++;
  }

  #leave(state: TabState): void {
    state.inFlight--;
    if (state.inFlight === 0) for (const wake of state.idle.splice(0)) wake();
  }

  /** Runs `task` with no call of the tab in flight and new calls held. */
  async #exclusive<T>(state: TabState, task: () => Promise<T>): Promise<T> {
    while (state.exclusive !== null) await state.exclusive;
    let release!: () => void;
    state.exclusive = new Promise<void>((r) => (release = r));
    try {
      if (state.inFlight > 0) await new Promise<void>((r) => state.idle.push(r));
      return await task();
    } finally {
      state.exclusive = null;
      release();
    }
  }

  #state(tabId: bigint): TabState {
    const s = this.#tabs.get(tabId);
    if (s === undefined) throw new ClientError('unknown_tab', `tab ${tabId} is not registered with this scheme`);
    return s;
  }
}

/** keyd's answer to a resync (its `LaneSyncResult`), when the signer returns one. */
function syncedAt(result: unknown): { seq: bigint; chargedCumulative: bigint } | null {
  if (result === null || typeof result !== 'object') return null;
  const { seq, chargedCumulative } = result as { seq?: unknown; chargedCumulative?: unknown };
  return typeof seq === 'bigint' && typeof chargedCumulative === 'bigint' ? { seq, chargedCumulative } : null;
}

function jsonOf(bytes: Uint8Array | null): unknown {
  if (bytes === null) return null;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

/** Response bodies are not allowed for these statuses. */
function nullBody(status: number, bytes: Uint8Array | null): Uint8Array | null {
  return status === 204 || status === 205 || status === 304 || bytes === null ? null : bytes;
}
