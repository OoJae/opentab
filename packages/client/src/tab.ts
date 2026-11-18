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
 *   verified receipt (`resyncLane`), and the seller's answer is returned to the caller. A lane with
 *   no receipt to rewind to is blocked until the seller's snapshot resyncs it ({@link Tab.resync}).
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
import type { AccountTxSigner, BuyerSigner, VoucherPolicy } from '@opentab/keyd';
import { ClientError } from './errors.js';
import { headOf, type LaneHead, Lanes } from './lanes.js';
import type { ClientChain } from './ports.js';
import { verifyCloseAck, verifyReceipt, verifySnapshotReceipt } from './receipts.js';
import type { SponsoredSender } from './sponsored.js';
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

/** keyd's buyer signer; `resyncLane` (keyd's `KeydBuyerSigner`) lets lanes recover from refusals. */
export type TabSigner = BuyerSigner & {
  resyncLane?(receipt: ReceiptV1, signature: Uint8Array): Promise<unknown>;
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
  #inFlight = 0;
  #idle: (() => void) | null = null;
  #settling: Promise<void> | null = null;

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
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== this.#d.origin) throw new ClientError('wrong_origin', `tab ${this.tabId} pays ${this.#d.origin}, not ${url.origin}`);
    const body = new Uint8Array(await req.arrayBuffer());
    await this.#enter();
    let lane: number | undefined;
    try {
      lane = await this.#lanes.acquire();
      for (let attempt = 0; ; attempt++) {
        const out = await this.#callOnLane(lane, req, url, body, attempt > 0);
        if (out.kind === 'done') return out.response;
      }
    } finally {
      if (lane !== undefined) this.#lanes.release(lane);
      this.#leave();
    }
  };

  /** One voucher on `lane`. `last` stops a second corrective retry. */
  async #callOnLane(lane: number, req: Request, url: URL, body: Uint8Array, last: boolean): Promise<CallOutcome> {
    const d = this.#d;
    const head = this.#lanes.head(lane);
    const voucher: VoucherV1 = {
      genesis: d.genesis,
      bureau: d.bureau,
      tabId: this.tabId,
      lane,
      seq: head.seq + 1n,
      ackedCumulative: head.cumulative,
      maxPrice: d.maxPricePerCall,
      requestHash: requestHash(req.method, url.pathname + url.search, body),
      prevReceiptHash: head.receiptHash,
      issuedAt: BigInt(d.now()),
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
      this.#lanes.advance(lane, headOf(receipt, receiptSig));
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
      await this.#resyncFrom(parseLaneSnapshot(json), lane);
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

  /** Puts keyd's lane back on the last verified receipt after a refused voucher. */
  async #rewind(lane: number): Promise<void> {
    const last = this.#lanes.head(lane).last;
    const resync = this.#d.signer.resyncLane;
    if (last === null || resync === undefined) {
      this.#lanes.block(lane);
      return;
    }
    try {
      await resync.call(this.#d.signer, last.receipt, last.sig);
    } catch {
      this.#lanes.block(lane);
    }
  }

  /** Resyncs `onlyLane` (or every lane) from a seller-signed lane snapshot. */
  async #resyncFrom(snapshot: readonly LaneReceipt[], onlyLane?: number): Promise<void> {
    const scope = { genesis: this.#d.genesis, bureau: this.#d.bureau, tabId: this.tabId, maxLanes: this.#lanes.count, sellerKeys: this.#sellerKeys };
    const resync = this.#d.signer.resyncLane;
    for (const entry of snapshot) {
      if (onlyLane !== undefined && entry.lane !== onlyLane) continue;
      const receipt = verifySnapshotReceipt(scope, entry.lane, entry.receipt, entry.sig);
      if (resync === undefined) {
        this.#lanes.block(entry.lane);
        continue;
      }
      try {
        await resync.call(this.#d.signer, receipt, entry.sig);
        this.#lanes.reset(entry.lane, headOf(receipt, entry.sig));
      } catch {
        this.#lanes.block(entry.lane);
      }
    }
    if (onlyLane !== undefined && !snapshot.some((e) => e.lane === onlyLane)) this.#lanes.block(onlyLane);
  }

  /** Reads the seller's lane snapshot (`GET /tab/:id`) and resyncs every lane from it. */
  async resync(): Promise<void> {
    const res = await this.#d.fetch(new URL(tabPath(this.tabId), this.#d.origin), { headers: { accept: 'application/json' }, redirect: 'manual' });
    const json = await readJson(res);
    if (!res.ok) throw new ClientError(errorCodeOf(json)?.error ?? 'seller_error', `GET ${tabPath(this.tabId)}: ${res.status}`, { status: res.status });
    await this.#resyncFrom(parseLaneSnapshot(json));
  }

  /** Re-reads the tab from the chain. */
  async refresh(): Promise<TabView> {
    const view = await this.#d.chain.tabOf(this.tabId);
    if (view === null) throw new ClientError('unknown_tab', `tab ${this.tabId} does not exist`);
    this.#view = view;
    return view;
  }

  /**
   * Settles what the lanes have receipted beyond `settled_total`: waits for calls in flight, signs a
   * CloseVoucherV1 stating every lane ahead of its on-chain record, collects the seller's
   * CloseAckV1, and redeems a sponsored `settleTab` attaching exactly the amount due. Returns null
   * when nothing is due. Calls made meanwhile wait for the settlement.
   */
  async settle(): Promise<Settlement | null> {
    while (this.#settling !== null) await this.#settling;
    let done!: () => void;
    this.#settling = new Promise<void>((r) => {
      done = r;
    });
    try {
      if (this.#inFlight > 0) await new Promise<void>((r) => (this.#idle = r));
      return await this.#settle(true);
    } finally {
      this.#settling = null;
      done();
    }
  }

  async #settle(mayResync: boolean): Promise<Settlement | null> {
    const d = this.#d;
    const tab = await this.refresh();
    const heads = this.#lanes.heads();
    const stated = heads
      .map((h, lane) => ({ h, lane }))
      .filter(({ h, lane }) => h.seq > (tab.lanes[lane]?.seq ?? 0n));
    let total = 0n;
    heads.forEach((h, lane) => {
      const recorded = tab.lanes[lane]?.chargedCumulative ?? 0n;
      total += h.cumulative > recorded ? h.cumulative : recorded;
    });
    const amount = total - tab.settledTotal;
    if (stated.length === 0 || amount <= 0n) return null;

    const now = BigInt(d.now());
    const current = cycleAt(tab, now);
    let cycle = Math.max(current - 1, tab.lastSettledCycle ?? 0);
    for (const { h } of stated) cycle = Math.max(cycle, cycleAt(tab, h.issuedAt));
    const close: CloseVoucherV1 = {
      genesis: d.genesis,
      bureau: d.bureau,
      tabId: this.tabId,
      cycle,
      lanes: stated.map(({ h, lane }) => ({ lane, seq: h.seq, chargedCumulative: h.cumulative, lastReceiptHash: h.receiptHash })),
      total,
      issuedAt: now,
    };
    const closeSig = await d.signer.signClose(close);
    const ack = await this.#collectAck(close, closeSig);
    if (ack === 'resynced' && mayResync) return this.#settle(false);
    const ackSig = ack instanceof Uint8Array ? ack : null;

    const parameter = encodeSettleTabParams({ close, buyerSig: closeSig, ackSig });
    const sent = await d.sender.redeem(d.wallet, this.tabId, parameter, amount);
    if (sent.amount !== amount) throw new ClientError('amount_mismatch', `the facilitator redeemed ${sent.amount}, not ${amount}`);
    await this.refresh();
    return { cycle, total, amount, acked: ackSig !== null, txHash: sent.txHash, blockHash: sent.blockHash, close, closeSig, ackSig };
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
      await this.#resyncFrom(parseLaneSnapshot(json));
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

  async #enter(): Promise<void> {
    while (this.#settling !== null) await this.#settling;
    this.#inFlight++;
  }

  #leave(): void {
    this.#inFlight--;
    if (this.#inFlight === 0 && this.#idle !== null) {
      const idle = this.#idle;
      this.#idle = null;
      idle();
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
