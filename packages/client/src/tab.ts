/**
 * One open tab from the buyer's side: metered calls on up to 16 lanes, each paid by a VoucherV1
 * and answered by a verified ReceiptV1 (zero chain transactions per call), and one settlement per
 * cycle (CloseVoucherV1, the seller's CloseAckV1, a sponsored `settleTab` through `/redeem`).
 *
 * A call: take a free lane, ask keyd to sign the voucher that continues the lane's last verified
 * receipt (`seq + 1`, its cumulative, its hash; keyd enforces the tab limit and cycle budget and
 * persists the lane first), send it in PAYMENT-SIGNATURE, and verify the receipt in PAYMENT-RESPONSE
 * against the voucher, the response body and the tab's seller key before the lane moves on.
 *
 * Refusals:
 * - a corrective `402 lane_out_of_sync` carries the seller's signed lane snapshot; the client checks
 *   it, resyncs keyd's lane from it and retries the call once;
 * - `409 voucher_in_flight` means the voucher is on the seller's books and will be receipted: the
 *   same voucher is resent (the seller replays its receipt once it is done). keyd is never rewound
 *   past it; if the seller is still serving it after the retries, the lane waits for a resync;
 * - any other refusal never reached the seller's books, so keyd's lane is rewound to the last
 *   verified receipt (`resyncLane`), and the seller's answer is returned to the caller. A lane
 *   refused before its first receipt needs no rewind: keyd signs seq 1 again (acked 0) for the next
 *   call. keyd keeps every voucher it replaced at a lane position, so if the seller had one of them
 *   after all, the corrective receipt still resyncs the lane (one voucher per position is ever
 *   receipted, so nothing is charged twice).
 *
 * Cycles: a call belongs to the cycle of its voucher's issued_at. {@link Tab.settle} settles the
 * finished cycles by default: it names the previous cycle and states each lane at its last receipt
 * of that cycle, so calls go on in the current cycle while it settles (settleTab accepts the
 * previous cycle, and each lane only has to be at least its recorded state).
 *
 * A redemption whose answer was lost (the facilitator stopped, for instance after the node took the
 * settleTab) is reconciled by the `SponsoredSender`: the same transaction is sent again while the
 * chain is read, and the facilitator answers it from its ledger. If its outcome is still open when
 * `settle()` gives up (`submitted_unconfirmed`, `facilitator_unreachable`), the tab keeps it, and the
 * next `settle()` sends that redemption again first and returns its {@link Settlement}, instead of
 * finding nothing due because the settlement already landed.
 */
import {
  type CloseVoucherV1,
  type ContractAddress,
  encodeCloseVoucherV1,
  encodeSettleTabParams,
  encodeVoucherV1,
  type ReceiptV1,
  requestHash,
  sha256,
  type TabView,
  toHex,
  type VoucherV1,
} from '@opentab/codec';
import {
  type AccountTxSigner,
  type BuyerSigner,
  encodeTabAuthHeader,
  encodeTabStatusRequestV1,
  TAB_AUTH_HEADER,
  type TabStatusRequestV1,
  type VoucherPolicy,
} from '@opentab/keyd';
import { ClientError } from './errors.js';
import { headOf, type LaneHead, Lanes } from './lanes.js';
import type { ClientChain } from './ports.js';
import { snapshotVoucherTime, verifyCloseAck, verifyReceipt, verifySnapshotReceipt } from './receipts.js';
import type { RedeemResult } from './ports.js';
import { type SponsoredSender, UNRESOLVED_CODES } from './sponsored.js';
import {
  encodePaymentSignature,
  errorCodeOf,
  type LaneReceipt,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  parseCloseAck,
  parseLaneSnapshot,
  parsePaymentResponse,
  readBody,
  readJson,
} from './wire.js';

/**
 * keyd's buyer signer. `resyncLane` (keyd's `KeydBuyerSigner`) lets lanes recover from refusals;
 * `signStatusRequest` proves the line key to the seller's `GET /tab/:id` ({@link Tab.resync}).
 */
export type TabSigner = BuyerSigner & {
  resyncLane?(receipt: ReceiptV1, signature: Uint8Array): Promise<unknown>;
  signStatusRequest?(request: TabStatusRequestV1): Promise<Uint8Array>;
};

export interface TabDeps {
  readonly tabId: bigint;
  /** The tab as `tabOf` returned it when the client attached. */
  readonly view: TabView;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  /** CAIP-2 network of the seller's batch-settlement accept. */
  readonly network: string;
  /** The seller's origin: calls, `POST /tab/:id/close` and `GET /tab/:id` go here. */
  readonly origin: string;
  readonly signer: TabSigner;
  /** The buyer wallet that sends `settleTab`. */
  readonly wallet: AccountTxSigner;
  readonly chain: ClientChain;
  readonly sender: SponsoredSender;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  /** The most one call may charge (each voucher's `max_price`). */
  readonly maxPricePerCall: bigint;
  /** Buyer-side cap on Σ max_price per cycle (keyd enforces it). */
  readonly cycleBudget?: bigint;
  /** Largest response body accepted from the seller. Default 8 MiB. */
  readonly maxResponseBytes?: number;
  /** Resends of a voucher the seller answers `409 voucher_in_flight`. Default 5. */
  readonly inFlightRetries?: number;
  /** First wait before such a resend, doubling each time. Default 250 ms. */
  readonly inFlightDelayMs?: number;
}

/** What {@link Tab.settle} settles. */
export interface SettleOptions {
  /**
   * `previous`: the finished cycles. The close names the previous cycle and states each lane at
   * its last receipt of that cycle (by voucher issued_at); calls go on meanwhile, and in the
   * current cycle afterwards. Nothing is settled in cycle 0. Call it once per cycle, inside the
   * grace period after a cycle ends, to settle on time.
   *
   * `current`: everything receipted, naming the current cycle (a final settlement, before the
   * tab is closed). It holds new calls while it runs, and keyd refuses vouchers in a cycle a
   * signed close names, so calls fail `cycle_closed` until the next cycle.
   *
   * `auto` (default): `previous` from cycle 1 on; in cycle 0, which has no finished cycle,
   * `current` (an early payment; every cycle-0 settlement is OnTime). An agent that calls without
   * pause from the start and settles on a timer should pass `previous`.
   */
  readonly through?: 'auto' | 'previous' | 'current';
}

/** The outcome of {@link Tab.settle}. */
export interface Settlement {
  readonly cycle: number;
  /** The tab's lane total the close states. */
  readonly total: bigint;
  /** microCCD forwarded to the seller's snapshot wallet. */
  readonly amount: bigint;
  /** Whether the seller acknowledged the close (only acked settlements earn ladder steps). */
  readonly acked: boolean;
  readonly txHash: string;
  readonly blockHash: string;
  readonly close: CloseVoucherV1;
  readonly closeSig: Uint8Array;
  readonly ackSig: Uint8Array | null;
}

export interface TabStatus {
  readonly tabId: bigint;
  readonly limit: bigint;
  readonly settledTotal: bigint;
  /** Σ over lanes of the last verified receipt's cumulative. */
  readonly receiptedTotal: bigint;
  readonly outstanding: bigint;
  /** Receipts verified since the client attached. */
  readonly calls: number;
  readonly lanes: readonly { readonly lane: number; readonly seq: bigint; readonly cumulative: bigint; readonly blocked: boolean }[];
}

type CallOutcome = { readonly kind: 'done'; readonly response: Response } | { readonly kind: 'retry' };

/**
 * Answers to a resent redemption that mean its transaction never executed and never will (or that
 * this sender no longer holds it): the tab settles anew.
 */
const SETTLE_ANEW: ReadonlySet<string> = new Set(['not_submitted', 'unknown_request', 'nonce_mismatch', 'transaction_expired']);

/** A settlement whose redemption got no answer: what {@link Tab.settle} sends again first. */
interface Unanswered {
  /** The facilitator's key of the request (`SponsoredSender.resendRedeem`). */
  readonly requestKey: string;
  readonly cycle: number;
  readonly total: bigint;
  readonly amount: bigint;
  readonly close: CloseVoucherV1;
  readonly closeSig: Uint8Array;
  readonly ackSig: Uint8Array | null;
}

/** Path of the tab endpoints at the seller. */
function tabPath(tabId: bigint, suffix = ''): string {
  return `/tab/${tabId}${suffix}`;
}

export class Tab {
  readonly tabId: bigint;
  readonly #d: TabDeps;
  readonly #lanes: Lanes;
  readonly #sellerKeys: Uint8Array[];
  #view: TabView;
  #calls = 0;
  /** Calls in flight: id → when they started (ms). */
  readonly #active = new Map<number, bigint>();
  #nextCall = 0;
  /** Woken whenever a call ends. */
  #ended: (() => void)[] = [];
  /** Set while a `current` settlement holds new calls. */
  #hold: Promise<void> | null = null;
  /** Settlements run one at a time. */
  #settleQueue: Promise<void> = Promise.resolve();
  /** A redemption whose outcome is still open; the next settle() sends it again first. */
  #unanswered: Unanswered | null = null;
  /**
   * Per lane, the last receipt of its previous cycle segment and the cycle of the voucher after
   * it: the lane's last receipt of every cycle before `before` (from the receipt's own cycle on).
   */
  readonly #boundaries = new Map<number, { readonly head: LaneHead; readonly before: number }>();
  #buyerKey: Uint8Array | null = null;
  /** The issued_at of the last voucher signed per lane: each voucher gets a later one, so no two are alike. */
  readonly #lastIssued = new Map<number, bigint>();

  constructor(deps: TabDeps) {
    this.#d = deps;
    this.tabId = deps.tabId;
    this.#view = deps.view;
    this.#lanes = new Lanes(deps.view.maxLanes);
    this.#sellerKeys = [Uint8Array.from(deps.view.sellerKey)];
  }

  /** The tab as last read from the chain. */
  get view(): TabView {
    return this.#view;
  }

  /**
   * A fetch that pays with the tab. Requests must go to the seller's origin. Returns the seller's
   * answer: a paid response (its receipt verified), or the seller's refusal (402, 403, ...).
   */
  readonly fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => this.#pay(this.#d.maxPricePerCall, input, init);

  /**
   * A fetch whose vouchers authorize at most `maxPrice` per call, a price at or below the tab's
   * `maxPricePerCall`: for a seller whose routes cost different amounts (an MCP tool list with a
   * price per tool), so a cheap call never authorizes, and keyd never reserves, the dearest price.
   * The seller refuses a voucher below its route price (`402 max_price_too_low`, nothing charged).
   * Throws a RangeError for a `maxPrice` above `maxPricePerCall`: that cap is the tab's own bound
   * on one call, which no caller may raise.
   */
  priced(maxPrice: bigint): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
    if (maxPrice < 0n || maxPrice >= 1n << 64n) throw new RangeError('maxPrice must be a u64');
    if (maxPrice > this.#d.maxPricePerCall) throw new RangeError(`maxPrice ${maxPrice} is above this tab's maxPricePerCall of ${this.#d.maxPricePerCall}`);
    return (input, init) => this.#pay(maxPrice, input, init);
  }

  async #pay(maxPrice: bigint, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== this.#d.origin) throw new ClientError('wrong_origin', `tab ${this.tabId} pays ${this.#d.origin}, not ${url.origin}`);
    const body = new Uint8Array(await req.arrayBuffer());
    const call = await this.#enter();
    let lane: number | undefined;
    try {
      lane = await this.#lanes.acquire();
      for (let attempt = 0; ; attempt++) {
        const out = await this.#callOnLane(lane, req, url, body, attempt > 0, maxPrice);
        if (out.kind === 'done') return out.response;
      }
    } finally {
      if (lane !== undefined) this.#lanes.release(lane);
      this.#leave(call);
    }
  }

  /** One voucher on `lane` authorizing at most `maxPrice`. `last` stops a second corrective retry. */
  async #callOnLane(lane: number, req: Request, url: URL, body: Uint8Array, last: boolean, maxPrice: bigint): Promise<CallOutcome> {
    const d = this.#d;
    const head = this.#lanes.head(lane);
    const previous = this.#lastIssued.get(lane);
    let issuedAt = BigInt(d.now());
    if (previous !== undefined && issuedAt <= previous) issuedAt = previous + 1n;
    this.#lastIssued.set(lane, issuedAt);
    const voucher: VoucherV1 = {
      genesis: d.genesis,
      bureau: d.bureau,
      tabId: this.tabId,
      lane,
      seq: head.seq + 1n,
      ackedCumulative: head.cumulative,
      maxPrice,
      requestHash: requestHash(req.method, url.pathname + url.search, body),
      prevReceiptHash: head.receiptHash,
      issuedAt,
    };
    const sig = await d.signer.signVoucher(voucher, this.#policy());
    const voucherBytes = encodeVoucherV1(voucher);
    const headers = new Headers(req.headers);
    headers.set(PAYMENT_SIGNATURE_HEADER, encodePaymentSignature(d.network, this.tabId, lane, voucherBytes, sig));
    // The receipt hashes the body bytes as sent; no content coding may change them.
    headers.set('accept-encoding', 'identity');
    const maxBytes = d.maxResponseBytes ?? 8 << 20;
    let res = await this.#send(lane, url, req.method, headers, body);
    let bytes = await readBody(res, maxBytes);
    // The seller holds this voucher and is still serving it: resend the same bytes until it replays the receipt.
    const retries = d.inFlightRetries ?? 5;
    for (let attempt = 0; isInFlight(res, bytes) && attempt < retries; attempt++) {
      await new Promise((r) => setTimeout(r, (d.inFlightDelayMs ?? 250) * 2 ** attempt));
      res = await this.#send(lane, url, req.method, headers, body);
      bytes = await readBody(res, maxBytes);
    }

    const paid = res.headers.get(PAYMENT_RESPONSE_HEADER);
    if (paid !== null) {
      let receipt: ReceiptV1;
      let receiptSig: Uint8Array;
      try {
        const pr = parsePaymentResponse(paid);
        const commitment = sha256(voucherBytes);
        // A replay whose response the seller did not keep carries the original receipt over a 409.
        const retained = !(res.status === 409 && errorCodeOf(jsonOf(bytes))?.error === 'response_not_retained');
        if (bytes === null && retained) throw new ClientError('response_too_large', 'the paid response exceeds maxResponseBytes');
        receipt = verifyReceipt({
          voucher,
          commitmentId: commitment,
          receipt: pr.receipt,
          sig: pr.sig,
          sellerKeys: this.#sellerKeys,
          ...(retained && bytes !== null ? { body: bytes } : {}),
        });
        if (toHex(pr.commitmentId) !== toHex(commitment) || pr.charged !== receipt.charged) {
          throw new ClientError('bad_receipt', 'PAYMENT-RESPONSE disagrees with its receipt');
        }
        receiptSig = pr.sig;
      } catch (e) {
        // The seller answered this voucher with nothing the buyer can build on: the lane waits for a resync.
        this.#lanes.block(lane);
        throw e;
      }
      this.#moveTo(lane, headOf(receipt, receiptSig, voucher.issuedAt), false);
      this.#calls++;
      return { kind: 'done', response: new Response(nullBody(res.status, bytes), { status: res.status, statusText: res.statusText, headers: res.headers }) };
    }

    if (isInFlight(res, bytes)) {
      // keyd's pending voucher is the one the seller will receipt; rewinding would reuse its seq.
      this.#lanes.block(lane);
      return { kind: 'done', response: new Response(nullBody(res.status, bytes), { status: res.status, statusText: res.statusText, headers: res.headers }) };
    }
    // No receipt: the seller refused the voucher before serving the call.
    const json = jsonOf(bytes);
    if (res.status === 402 && errorCodeOf(json)?.error === 'lane_out_of_sync' && !last) {
      await this.#resyncFrom(parseLaneSnapshot(json), { onlyLane: lane });
      if (!this.#lanes.isBlocked(lane)) return { kind: 'retry' };
    } else {
      await this.#rewind(lane);
    }
    return { kind: 'done', response: new Response(nullBody(res.status, bytes), { status: res.status, statusText: res.statusText, headers: res.headers }) };
  }

  /** Sends one voucher; a network failure resends the same bytes once (the seller replays it idempotently). */
  async #send(lane: number, url: URL, method: string, headers: Headers, body: Uint8Array): Promise<Response> {
    const init: RequestInit = { method, headers, redirect: 'manual', ...(method === 'GET' || method === 'HEAD' ? {} : { body }) };
    try {
      return await this.#d.fetch(url, init);
    } catch {
      try {
        return await this.#d.fetch(url, init);
      } catch (e) {
        this.#lanes.block(lane);
        throw new ClientError('seller_unreachable', `the call on lane ${lane} did not reach the seller; resync the tab`, { cause: e });
      }
    }
  }

  /** keyd's voucher policy: exposure within the on-chain limit above what is settled, and the cycle budget. */
  #policy(): VoucherPolicy {
    const tabLimit = this.#view.settledTotal + this.#view.limit;
    return this.#d.cycleBudget === undefined ? { tabLimit } : { tabLimit, cycleBudget: this.#d.cycleBudget };
  }

  /**
   * Puts keyd's lane back on the last verified receipt after a refused voucher. A lane with no
   * receipt yet needs nothing: keyd signs its seq 1 again (acked 0, it proves no debt).
   */
  async #rewind(lane: number): Promise<void> {
    const last = this.#lanes.head(lane).last;
    if (last === null) return;
    const resync = this.#d.signer.resyncLane;
    if (resync === undefined) {
      this.#lanes.block(lane);
      return;
    }
    try {
      await resync.call(this.#d.signer, last.receipt, last.sig);
    } catch {
      this.#lanes.block(lane);
    }
  }

  /**
   * Resyncs `onlyLane` (or every lane) from a seller-signed lane snapshot. With `aheadOnly`, only
   * lanes where the seller holds a later receipt than the buyer move (a close mismatch carries the
   * seller's view of a finished cycle, which is behind lanes that went on in the current one).
   */
  async #resyncFrom(snapshot: readonly LaneReceipt[], opts: { onlyLane?: number; aheadOnly?: boolean } = {}): Promise<boolean> {
    const scope = { genesis: this.#d.genesis, bureau: this.#d.bureau, tabId: this.tabId, maxLanes: this.#lanes.count, sellerKeys: this.#sellerKeys };
    const resync = this.#d.signer.resyncLane;
    const buyerKey = await this.#ownKey();
    let moved = false;
    for (const entry of snapshot) {
      if (opts.onlyLane !== undefined && entry.lane !== opts.onlyLane) continue;
      const receipt = verifySnapshotReceipt(scope, entry.lane, entry.receipt, entry.sig);
      if (opts.aheadOnly === true && receipt.seq <= this.#lanes.head(entry.lane).seq) continue;
      if (resync === undefined) {
        this.#lanes.block(entry.lane);
        continue;
      }
      try {
        await resync.call(this.#d.signer, receipt, entry.sig);
        this.#moveTo(entry.lane, headOf(receipt, entry.sig, snapshotVoucherTime(receipt, entry.voucher, entry.voucherSig, buyerKey)), true);
        moved = true;
      } catch {
        this.#lanes.block(entry.lane);
      }
    }
    if (opts.onlyLane !== undefined && !snapshot.some((e) => e.lane === opts.onlyLane)) {
      // No receipt on the lane yet: keyd signs seq 1 again, so the lane stays usable.
      if (this.#lanes.head(opts.onlyLane).seq === 0n) this.#lanes.unblock(opts.onlyLane);
      else this.#lanes.block(opts.onlyLane);
    }
    return moved;
  }

  /**
   * Reads the seller's lane snapshot (`GET /tab/:id`) and resyncs every lane from it. The request
   * carries `CCD-TAB-AUTH`, a TabStatusRequestV1 signed by the line key (only the buyer may read
   * its tab's receipts and amounts).
   */
  async resync(): Promise<void> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const signStatus = this.#d.signer.signStatusRequest;
    if (signStatus !== undefined) {
      const request: TabStatusRequestV1 = { genesis: this.#d.genesis, bureau: this.#d.bureau, tabId: this.tabId, issuedAt: BigInt(this.#d.now()) };
      headers[TAB_AUTH_HEADER] = encodeTabAuthHeader(encodeTabStatusRequestV1(request), await signStatus.call(this.#d.signer, request));
    }
    const res = await this.#d.fetch(new URL(tabPath(this.tabId), this.#d.origin), { headers, redirect: 'manual' });
    const json = await readJson(res);
    if (!res.ok) throw new ClientError(errorCodeOf(json)?.error ?? 'seller_error', `GET ${tabPath(this.tabId)}: ${res.status}`, { status: res.status });
    const snapshot = parseLaneSnapshot(json);
    await this.#resyncFrom(snapshot);
    // A blocked lane without any receipt can sign seq 1 again.
    for (let lane = 0; lane < this.#lanes.count; lane++) {
      if (this.#lanes.isBlocked(lane) && this.#lanes.head(lane).seq === 0n && !snapshot.some((e) => e.lane === lane)) this.#lanes.unblock(lane);
    }
  }

  /** The line's session public key (the buyer's own vouchers in a snapshot verify against it). */
  async #ownKey(): Promise<Uint8Array> {
    this.#buyerKey ??= Uint8Array.from(await this.#d.signer.publicKey());
    return this.#buyerKey;
  }

  /** The cycle of a voucher time, or null when it is unknown. */
  #cycleOf(t: bigint | null): number | null {
    return t === null ? null : cycleAt(this.#view, t);
  }

  /**
   * Moves a lane to `next` (forward with `advance`, or as a snapshot says with `reset`) and keeps
   * its cycle boundary as keyd does: when the lane's voucher cycle moves on, the previous head is
   * the lane's last receipt of the cycles before.
   */
  #moveTo(lane: number, next: LaneHead, reset: boolean): void {
    const prev = this.#lanes.head(lane);
    if (next.seq > prev.seq && prev.seq > 0n) {
      const pc = this.#cycleOf(prev.voucherIssuedAt);
      const nc = this.#cycleOf(next.voucherIssuedAt);
      if (nc !== null && (pc === null || pc < nc)) this.#boundaries.set(lane, { head: prev, before: nc });
    } else if (next.seq < prev.seq) {
      const b = this.#boundaries.get(lane);
      if (b !== undefined && b.head.seq >= next.seq) this.#boundaries.delete(lane);
    }
    if (reset) this.#lanes.reset(lane, next);
    else this.#lanes.advance(lane, next);
  }

  /** The lane's last receipt of cycle `c` (by voucher issued_at), or null when it has none. */
  #tailAt(lane: number, c: number): LaneHead | null {
    const h = this.#lanes.head(lane);
    if (h.seq === 0n) return null;
    const hc = this.#cycleOf(h.voucherIssuedAt);
    if (hc === null || hc <= c) return h;
    const b = this.#boundaries.get(lane);
    if (b === undefined || b.before <= c) return null;
    const bc = this.#cycleOf(b.head.voucherIssuedAt);
    return bc === null || bc <= c ? b.head : null;
  }

  /** Re-reads the tab from the chain. */
  async refresh(): Promise<TabView> {
    const view = await this.#d.chain.tabOf(this.tabId);
    if (view === null) throw new ClientError('unknown_tab', `tab ${this.tabId} does not exist`);
    this.#view = view;
    return view;
  }

  /**
   * Settles a cycle (see {@link SettleOptions}): signs a CloseVoucherV1 that names it and states each
   * lane at its last receipt of that cycle, collects the seller's CloseAckV1, and redeems a
   * sponsored `settleTab` attaching exactly the amount due. Returns null when nothing is due.
   * Settlements run one at a time. Settling the previous cycle (the default from cycle 1 on) lets
   * calls go on meanwhile; it only waits for calls that started before the current cycle.
   *
   * When an earlier settle() ended with its redemption's outcome open (`submitted_unconfirmed` or
   * `facilitator_unreachable`), this one first sends that redemption again and returns its
   * settlement once the facilitator answers; if that transaction never reached the chain and never
   * can (`not_submitted`, or the facilitator has no record of it and answers `nonce_mismatch` or
   * `transaction_expired`), it settles anew.
   */
  async settle(opts: SettleOptions = {}): Promise<Settlement | null> {
    const prior = this.#settleQueue;
    let done!: () => void;
    this.#settleQueue = new Promise<void>((r) => {
      done = r;
    });
    try {
      await prior;
      const resent = await this.#resendUnanswered();
      if (resent !== null) return resent;
      let through = opts.through ?? 'auto';
      if (through === 'auto') through = cycleAt(this.#view, BigInt(this.#d.now())) === 0 ? 'current' : 'previous';
      if (through === 'current') {
        let release!: () => void;
        this.#hold = new Promise<void>((r) => {
          release = r;
        });
        try {
          await this.#drain(null);
          return await this.#settle('current', true);
        } finally {
          this.#hold = null;
          release();
        }
      }
      const view = await this.refresh();
      const start = view.openedAt + BigInt(cycleAt(view, BigInt(this.#d.now()))) * view.cycleMs;
      await this.#drain(start);
      return await this.#settle('previous', true);
    } finally {
      done();
    }
  }

  async #settle(through: 'previous' | 'current', mayResync: boolean): Promise<Settlement | null> {
    const d = this.#d;
    const tab = await this.refresh();
    const now = BigInt(d.now());
    const current = cycleAt(tab, now);
    const cycle = through === 'current' ? current : current - 1;
    if (cycle < 0 || cycle < (tab.lastSettledCycle ?? 0)) return null;
    // Every lane with a receipt in the cycle is stated at its last one (at least its recorded state).
    const lanes: CloseVoucherV1['lanes'] = [];
    let total = 0n;
    for (let lane = 0; lane < this.#lanes.count; lane++) {
      const recorded = tab.lanes[lane] ?? { seq: 0n, chargedCumulative: 0n };
      const t = this.#tailAt(lane, cycle);
      if (t === null) {
        total += recorded.chargedCumulative;
        continue;
      }
      if (t.seq < recorded.seq || t.cumulative < recorded.chargedCumulative) {
        throw new ClientError('lane_behind_chain', `lane ${lane}: the chain records seq ${recorded.seq}; resync the tab`);
      }
      lanes.push({ lane, seq: t.seq, chargedCumulative: t.cumulative, lastReceiptHash: t.receiptHash });
      total += t.cumulative;
    }
    const amount = total - tab.settledTotal;
    if (lanes.length === 0 || amount <= 0n) return null;

    const close: CloseVoucherV1 = { genesis: d.genesis, bureau: d.bureau, tabId: this.tabId, cycle, lanes, total, issuedAt: now };
    const closeSig = await d.signer.signClose(close);
    const ack = await this.#collectAck(close, closeSig);
    if (ack === 'resynced' && mayResync) return this.#settle(through, false);
    const ackSig = ack instanceof Uint8Array ? ack : null;

    const parameter = encodeSettleTabParams({ close, buyerSig: closeSig, ackSig });
    const settling = { cycle, total, amount, close, closeSig, ackSig };
    let sent: RedeemResult;
    try {
      sent = await d.sender.redeem(d.wallet, this.tabId, parameter, amount);
    } catch (e) {
      const requestKey = e instanceof ClientError && UNRESOLVED_CODES.has(e.code) ? e.details['requestKey'] : undefined;
      if (typeof requestKey === 'string') {
        // The settlement may be on chain: keep it for the next settle(), and read the tab as it is now.
        this.#unanswered = { requestKey, ...settling };
        await this.refresh().catch(() => undefined);
      }
      throw e;
    }
    return this.#settled(settling, sent);
  }

  /** Checks the facilitator's answer, reads the tab again and builds the {@link Settlement}. */
  async #settled(s: Omit<Unanswered, 'requestKey'>, sent: RedeemResult): Promise<Settlement> {
    if (sent.amount !== s.amount) throw new ClientError('amount_mismatch', `the facilitator redeemed ${sent.amount}, not ${s.amount}`);
    await this.refresh();
    return { ...s, acked: s.ackSig !== null, txHash: sent.txHash, blockHash: sent.blockHash };
  }

  /**
   * Sends the redemption an earlier settle() left open again: its settlement once the facilitator
   * answers, null when there is none or it never reached the chain (`not_submitted`, or the sender no
   * longer holds it). An outcome that is still open is thrown and kept.
   */
  async #resendUnanswered(): Promise<Settlement | null> {
    const u = this.#unanswered;
    if (u === null) return null;
    let sent: RedeemResult;
    try {
      sent = await this.#d.sender.resendRedeem(u.requestKey);
    } catch (e) {
      if (e instanceof ClientError && UNRESOLVED_CODES.has(e.code)) {
        await this.refresh().catch(() => undefined);
        throw e;
      }
      this.#unanswered = null;
      // Never on chain, and it never can be: the chain shows its nonce unused and the transaction
      // expired, or the facilitator holds no record of it while its nonce is taken or it expired.
      if (e instanceof ClientError && SETTLE_ANEW.has(e.code)) return null;
      throw e;
    }
    this.#unanswered = null;
    return this.#settled({ cycle: u.cycle, total: u.total, amount: u.amount, close: u.close, closeSig: u.closeSig, ackSig: u.ackSig }, sent);
  }

  /**
   * `POST /tab/:id/close`: the verified ack signature, `resynced` after a corrective snapshot, or
   * null when the seller gives no ack (the payment never depends on it).
   */
  async #collectAck(close: CloseVoucherV1, closeSig: Uint8Array): Promise<Uint8Array | 'resynced' | null> {
    let res: Response;
    try {
      res = await this.#d.fetch(new URL(tabPath(this.tabId, '/close'), this.#d.origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ close: toHex(encodeCloseVoucherV1(close)), sig: toHex(closeSig) }),
        redirect: 'manual',
      });
    } catch {
      return null;
    }
    const json = await readJson(res);
    if (res.status === 200) {
      const { ack, sig } = parseCloseAck(json);
      verifyCloseAck(close, ack, sig, this.#sellerKeys);
      return sig;
    }
    if (res.status === 409 && errorCodeOf(json)?.error === 'close_mismatch') {
      // The seller's last receipts of the named cycle: catch up on any lane it is ahead on, then close again.
      await this.#resyncFrom(parseLaneSnapshot(json), { aheadOnly: true });
      return 'resynced';
    }
    return null;
  }

  /** The buyer's view of the tab. */
  status(): TabStatus {
    const heads = this.#lanes.heads();
    const receiptedTotal = heads.reduce((s, h) => s + h.cumulative, 0n);
    const settledTotal = this.#view.settledTotal;
    return {
      tabId: this.tabId,
      limit: this.#view.limit,
      settledTotal,
      receiptedTotal,
      outstanding: receiptedTotal > settledTotal ? receiptedTotal - settledTotal : 0n,
      calls: this.#calls,
      lanes: heads.map((h, lane) => ({ lane, seq: h.seq, cumulative: h.cumulative, blocked: this.#lanes.isBlocked(lane) })),
    };
  }

  /** The verified head of `lane`. */
  laneHead(lane: number): LaneHead {
    return this.#lanes.head(lane);
  }

  async #enter(): Promise<number> {
    while (this.#hold !== null) await this.#hold;
    const id = this.#nextCall++;
    this.#active.set(id, BigInt(this.#d.now()));
    return id;
  }

  #leave(id: number): void {
    this.#active.delete(id);
    for (const wake of this.#ended.splice(0)) wake();
  }

  /** Waits until no call that started before `before` (any call, when null) is in flight. */
  async #drain(before: bigint | null): Promise<void> {
    while ([...this.#active.values()].some((t) => before === null || t < before)) {
      await new Promise<void>((r) => this.#ended.push(r));
    }
  }
}

/** The cycle containing `t` (0 at or before `opened_at`), as the contract computes it. */
export function cycleAt(tab: Pick<TabView, 'openedAt' | 'cycleMs'>, t: bigint): number {
  return t <= tab.openedAt ? 0 : Number((t - tab.openedAt) / tab.cycleMs);
}

/** A `409 voucher_in_flight` without a receipt: the seller has this voucher and is still serving it. */
function isInFlight(res: Response, bytes: Uint8Array | null): boolean {
  return res.status === 409 && res.headers.get(PAYMENT_RESPONSE_HEADER) === null && errorCodeOf(jsonOf(bytes))?.error === 'voucher_in_flight';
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
