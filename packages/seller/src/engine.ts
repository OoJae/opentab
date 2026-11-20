/**
 * SellerEngine: admits tab-paid calls, issues receipts and answers closes (spec §2.4-§2.7, §4).
 *
 * A call goes through {@link SellerEngine.begin} (voucher checks, then the call is claimed in the
 * store) and {@link SellerEngine.complete} (the ReceiptV1 is signed and stored). The store is keyed
 * by commitmentId, so a replayed voucher gets the stored receipt and is never charged twice.
 *
 * Voucher checks, cheapest first:
 * 1. domain (genesis, bureau) and request binding (`request_hash`);
 * 2. idempotency: a known commitmentId replays its receipt (or 409 while it is in flight);
 * 3. freshness: |now - issued_at| <= maxClockSkewMs, and issued_at >= the tab's opened_at;
 * 4. the tab (tabOf): known, this seller's, lane < max_lanes;
 * 5. the signature against the line's pinned session key (lineOf);
 * 6. max_price covers the route price (dynamic pricing: the buyer authorizes its acked cumulative
 *    plus this call's maximum, and the seller charges at most that maximum);
 * 7. check_spend (cached, spec §3.9), then under a per-tab lock: the lane continues the seller's
 *    receipts (else a corrective snapshot), PastDue from receipts (spec §4), and the tab total after
 *    the call (receipts + live in-flight reservations on other lanes + this price) within the limit.
 *
 * Restarts: every claim carries the epoch of the process that made it. An engine opens a new epoch
 * in the store when it starts ({@link SellerEngine.recover}, or its first call), so the claims of an
 * earlier epoch belong to a process that is gone: they are released at once instead of after
 * `pendingTimeoutMs`. A replay of such a voucher is served by this process (once: taking a claim
 * over is a compare-and-set on its epoch and claim time), another voucher on its lane closes it with
 * a zero-charge receipt first, and it reserves nothing against the limit. The store must be served
 * by one process at a time (a drained restart stops the old process first); claims of a later epoch
 * than this engine's stay live for it.
 */
import {
  bytesEqual,
  closeAckFor,
  type CloseAckV1,
  contractAddressEqual,
  decodeCloseVoucherV1,
  decodeVoucherV1,
  ed25519Verify,
  encodeCloseAckV1,
  encodeReceiptV1,
  type ExternalKeyId,
  KEY_TYPE_ED25519,
  type ReceiptV1,
  requestHash,
  responseHash,
  SESSION_KEY_NAMESPACE,
  sha256,
  type TabView,
  type VoucherV1,
} from '@opentab/codec';
import { parseTabAuthHeader } from '@opentab/keyd';
import { closeMismatches, type CloseMismatch } from './close.js';
import { type Clock, type SellerConfig, systemClock } from './config.js';
import { cycleAt, cycleEndOf, graceEndOf, latestGraceExpiredCycle } from './cycles.js';
import { noGoError, SellerError } from './errors.js';
import {
  laneHeadOf,
  laneMismatch,
  laneReceiptJSON,
  type SignedReceipt,
  signedReceiptOf,
  totalOf,
} from './lanes.js';
import type { SellerSigner } from './signer.js';
import type { SpendGate } from './spendGate.js';
import type { CallRecord, SellerStore, StoredResponse } from './store/types.js';
import { KeyedMutex } from './util/keyedMutex.js';

/** A decoded PAYMENT-SIGNATURE payload. */
export interface TabPayment {
  readonly voucher: VoucherV1;
  /** VoucherV1 bytes exactly as received. */
  readonly voucherBytes: Uint8Array;
  readonly sig: Uint8Array;
}

/** What the voucher's `request_hash` must bind. */
export interface CallRequest {
  readonly method: string;
  readonly pathAndQuery: string;
  readonly body: Uint8Array;
}

/** An admitted call, to be passed to {@link SellerEngine.complete}. */
export interface CallTicket {
  readonly commitmentId: Uint8Array;
  readonly voucher: VoucherV1;
  /** The most this call may charge (the route price). */
  readonly price: bigint;
}

export type BeginResult =
  | { readonly kind: 'serve'; readonly ticket: CallTicket }
  /** The voucher was already answered: the stored receipt, and the stored response if it was kept. */
  | { readonly kind: 'replay'; readonly receipt: SignedReceipt; readonly response: StoredResponse | null };

export interface CallOutcome {
  /** What the seller charges; clamped to `[0, ticket.price]`. */
  readonly charge: bigint;
  readonly response: StoredResponse;
  /** Keep the response so a replayed voucher gets it back. */
  readonly retain: boolean;
  /**
   * H(response.body) when the caller already computed it while reading the body (the middleware
   * hashes the stream chunk by chunk); otherwise the engine hashes the body.
   */
  readonly responseHash?: Uint8Array;
}

export interface CompletedCall {
  readonly receipt: SignedReceipt;
  /** The stored response (null when it was not kept). */
  readonly response: StoredResponse | null;
  /** False when another completion of the same voucher stored its receipt first. */
  readonly fresh: boolean;
}

export type CloseResult =
  | { readonly kind: 'ack'; readonly ack: CloseAckV1; readonly bytes: Uint8Array; readonly sig: Uint8Array }
  | {
      readonly kind: 'corrective';
      readonly cycle: number;
      /** The last receipt of each lane whose voucher was issued before the named cycle ended. */
      readonly lanes: readonly SignedReceipt[];
      readonly mismatches: readonly CloseMismatch[];
    };

/** A finished cycle whose receipted charges are not settled. */
export interface CycleDue {
  readonly cycle: bigint;
  /** Receipted through the end of `cycle`, minus settled_total. */
  readonly amount: bigint;
  /** After this instant the cycle is past due. */
  readonly graceEndsAt: bigint;
}

export interface TabStatusReport {
  readonly tabId: bigint;
  readonly status: TabView['status'];
  readonly currentCycle: bigint;
  readonly limit: bigint;
  readonly receiptedTotal: bigint;
  readonly settledTotal: bigint;
  /** Receipts not yet covered by settlements. */
  readonly outstanding: bigint;
  /** The previous cycle, while it has unsettled receipts ("settlement due"). */
  readonly settlementDue: CycleDue | null;
  /** The latest cycle whose grace has passed with unsettled receipts; calls are refused meanwhile. */
  readonly pastDue: CycleDue | null;
  readonly lanes: readonly SignedReceipt[];
}

/** What {@link SellerEngine.recover} found at start. */
export interface SellerRecovery {
  /** This process's epoch. */
  readonly epoch: bigint;
  /** Calls a previous process claimed and never receipted: no longer in flight for this one. */
  readonly released: number;
}

export interface SellerEngineDeps {
  readonly config: SellerConfig;
  readonly gate: SpendGate;
  readonly store: SellerStore;
  readonly signer: SellerSigner;
  readonly clock?: Clock;
}

function abs(x: bigint): bigint {
  return x < 0n ? -x : x;
}

/** How far a status request's issued_at may be from the seller clock, either way. */
export const STATUS_AUTH_WINDOW_MS = 60_000n;

/** The raw ed25519 key of a pinned `ccdtab:session-v1` key, or null for any other key. */
function sessionPublicKey(key: ExternalKeyId): Uint8Array | null {
  return key.namespace === SESSION_KEY_NAMESPACE && key.keyType === KEY_TYPE_ED25519 && key.publicKey.length === 32
    ? key.publicKey
    : null;
}

export class SellerEngine {
  readonly config: SellerConfig;
  readonly #gate: SpendGate;
  readonly #store: SellerStore;
  readonly #signer: SellerSigner;
  readonly #clock: Clock;
  readonly #lock = new KeyedMutex();
  #epoch: Promise<bigint> | undefined;

  constructor(deps: SellerEngineDeps) {
    this.config = deps.config;
    this.#gate = deps.gate;
    this.#store = deps.store;
    this.#signer = deps.signer;
    this.#clock = deps.clock ?? systemClock;
  }

  /**
   * Opens this process's epoch in the store (once; the first call opens it otherwise) and reports
   * the calls a previous process left in flight. They are released: a replay of one of their
   * vouchers is served here, and they no longer hold their lane or reserve part of the limit. Run it
   * at start, before serving.
   */
  async recover(): Promise<SellerRecovery> {
    const epoch = await this.#currentEpoch();
    return { epoch, released: await this.#store.pendingBefore(epoch) };
  }

  #currentEpoch(): Promise<bigint> {
    this.#epoch ??= this.#store.openEpoch(this.#clock()).catch((e: unknown) => {
      this.#epoch = undefined;
      throw e;
    });
    return this.#epoch;
  }

  /**
   * Whether an in-flight call still holds its voucher and lane: claimed by this process (or a later
   * one) less than `pendingTimeoutMs` ago. A claim of an earlier epoch is a stopped process's.
   */
  #live(call: CallRecord, epoch: bigint, now: bigint): boolean {
    return call.epoch >= epoch && now - call.claimedAt < this.config.pendingTimeoutMs;
  }

  /**
   * Admits a tab-paid call. Returns a ticket to serve it, or the stored answer of a replayed
   * voucher. Throws {@link SellerError} when the call is refused.
   */
  async begin(payment: TabPayment, request: CallRequest, price: bigint): Promise<BeginResult> {
    if (price < 0n) throw new RangeError('price must not be negative');
    const v = payment.voucher;
    const cfg = this.config;
    if (!bytesEqual(v.genesis, cfg.genesis) || !contractAddressEqual(v.bureau, cfg.bureau)) {
      throw new SellerError(402, 'wrong_domain', 'the voucher is for another chain or bureau');
    }
    if (!bytesEqual(v.requestHash, requestHash(request.method, request.pathAndQuery, request.body))) {
      throw new SellerError(402, 'request_hash_mismatch', 'the voucher does not bind this request');
    }
    const id = sha256(payment.voucherBytes);
    const epoch = await this.#currentEpoch();
    const now = this.#clock();
    const existing = await this.#store.findCall(id);
    if (existing !== null) {
      if (!bytesEqual(existing.voucherSig, payment.sig)) {
        throw new SellerError(409, 'voucher_conflict', 'this voucher was presented with another signature');
      }
      if (existing.receipt !== null) {
        return { kind: 'replay', receipt: signedReceiptOf(existing.receipt), response: existing.response };
      }
      if (this.#live(existing, epoch, now)) {
        throw new SellerError(409, 'voucher_in_flight', 'this voucher is being served; retry shortly');
      }
    } else if (abs(now - v.issuedAt) > cfg.maxClockSkewMs) {
      throw new SellerError(402, 'voucher_stale', 'issued_at is too far from the seller clock', { now: now.toString() });
    }

    const tab = await this.#read(() => this.#gate.tab(v.tabId));
    if (tab === null) throw new SellerError(402, 'unknown_tab', `tab ${v.tabId} does not exist`);
    if (tab.sellerToken !== cfg.sellerToken) throw new SellerError(402, 'wrong_seller', 'the tab is with another seller');
    if (v.lane >= tab.maxLanes) throw new SellerError(402, 'lane_out_of_range', `the tab has ${tab.maxLanes} lanes`);
    if (v.issuedAt < tab.openedAt) throw new SellerError(402, 'voucher_stale', 'issued_at is before the tab opened');
    const line = await this.#read(() => this.#gate.line(tab.lineId));
    if (line === null) throw noGoError('LineNotActive');
    const buyerKey = sessionPublicKey(line.sessionKey);
    if (buyerKey === null) throw new SellerError(403, 'key_not_bound', 'the line does not pin an ed25519 session key');
    if (!ed25519Verify(payment.sig, payment.voucherBytes, buyerKey)) {
      throw new SellerError(402, 'bad_signature', "the voucher is not signed by the line's session key");
    }
    if (v.maxPrice < price) {
      throw new SellerError(402, 'max_price_too_low', 'max_price does not cover the price of this call', {
        price: price.toString(),
      });
    }
    const standing = await this.#read(() => this.#gate.decision(v.tabId, 0n));
    if (!standing.go) throw noGoError(standing.reason);

    return this.#lock.run(v.tabId.toString(), async () => {
      const pending = await this.#store.pendingCalls(v.tabId);
      for (const p of pending) {
        if (p.lane !== v.lane || bytesEqual(p.commitmentId, id)) continue;
        if (this.#live(p, epoch, now)) {
          throw new SellerError(409, 'lane_busy', 'another call is in flight on this lane');
        }
        await this.#abandon(p, now);
      }
      const receipts = (await this.#store.lastReceipts(v.tabId)).map(signedReceiptOf);
      const head = receipts.find((r) => r.receipt.lane === v.lane);
      const mismatch = laneMismatch(v, head === undefined ? undefined : laneHeadOf(head));
      if (mismatch !== null) {
        throw new SellerError(402, 'lane_out_of_sync', `the voucher does not continue the lane (${mismatch})`, {
          tabId: v.tabId.toString(),
          lane: v.lane,
          mismatch,
          lanes: receipts.map(laneReceiptJSON),
        });
      }
      const pastDue = await this.#pastDue(v.tabId, tab, receipts, now);
      if (pastDue !== null) {
        throw new SellerError(403, 'past_due', `cycle ${pastDue.cycle} has unsettled receipts past its grace period`, {
          cycle: pastDue.cycle.toString(),
          amountDue: pastDue.amount.toString(),
          graceEndedAt: pastDue.graceEndsAt.toString(),
        });
      }
      // Live calls on other lanes reserve their price; a stale one, or one a stopped process left, does not.
      const inFlight = pending
        .filter((p) => p.lane !== v.lane && this.#live(p, epoch, now))
        .reduce((sum, p) => sum + p.reserved, 0n);
      const amountAfter = totalOf(receipts) + inFlight + price;
      const decision = await this.#read(() => this.#gate.decision(v.tabId, amountAfter));
      if (!decision.go) throw noGoError(decision.reason);

      if (existing !== null) {
        // Taken over only as it was read: of two replays of one stale claim, one is served.
        if (!(await this.#store.reclaim(id, { epoch: existing.epoch, claimedAt: existing.claimedAt }, { epoch, claimedAt: now }))) {
          throw new SellerError(409, 'voucher_in_flight', 'this voucher is being served; retry shortly');
        }
      } else {
        const claim = await this.#store.claim({
          commitmentId: id,
          tabId: v.tabId,
          lane: v.lane,
          seq: v.seq,
          voucherIssuedAt: v.issuedAt,
          voucher: payment.voucherBytes,
          voucherSig: payment.sig,
          reserved: price,
          claimedAt: now,
          epoch,
        });
        if (claim.kind === 'taken') {
          throw bytesEqual(claim.existing.commitmentId, id)
            ? new SellerError(409, 'voucher_in_flight', 'this voucher is being served; retry shortly')
            : new SellerError(409, 'lane_busy', 'another call holds this lane position');
        }
      }
      return { kind: 'serve', ticket: { commitmentId: id, voucher: v, price } };
    });
  }

  /** Signs and stores the receipt of an admitted call. */
  async complete(ticket: CallTicket, outcome: CallOutcome): Promise<CompletedCall> {
    const v = ticket.voucher;
    const charged = outcome.charge < 0n ? 0n : outcome.charge > ticket.price ? ticket.price : outcome.charge;
    const receipt = await this.#signReceipt(v, ticket.commitmentId, outcome.responseHash ?? responseHash(outcome.response.body), charged);
    const stored = await this.#store.complete(
      ticket.commitmentId,
      { tabId: v.tabId, lane: v.lane, seq: v.seq, bytes: receipt.bytes, sig: receipt.sig, issuedAt: receipt.receipt.issuedAt },
      outcome.retain ? outcome.response : null,
    );
    if (stored.receipt === null) throw new Error('the store returned a call without a receipt');
    return {
      receipt: signedReceiptOf(stored.receipt),
      response: stored.response,
      fresh: bytesEqual(stored.receipt.bytes, receipt.bytes),
    };
  }

  /**
   * Answers `POST /tab/:id/close`: a signed CloseAckV1 (issued_at echoed from the close) when the
   * close matches the receipts, otherwise a corrective lane snapshot.
   */
  async close(tabId: bigint, closeBytes: Uint8Array, buyerSig: Uint8Array): Promise<CloseResult> {
    let close;
    try {
      close = decodeCloseVoucherV1(closeBytes);
    } catch (e) {
      throw new SellerError(400, 'malformed_close', `not a CloseVoucherV1: ${(e as Error).message}`);
    }
    if (close.tabId !== tabId) throw new SellerError(400, 'wrong_tab', 'the close is for another tab');
    if (!bytesEqual(close.genesis, this.config.genesis) || !contractAddressEqual(close.bureau, this.config.bureau)) {
      throw new SellerError(400, 'wrong_domain', 'the close is for another chain or bureau');
    }
    const tab = await this.#read(() => this.#gate.tab(tabId));
    if (tab === null) throw new SellerError(400, 'unknown_tab', `tab ${tabId} does not exist`);
    if (tab.sellerToken !== this.config.sellerToken) throw new SellerError(400, 'wrong_seller', 'the tab is with another seller');
    const line = await this.#read(() => this.#gate.line(tab.lineId));
    const buyerKey = line === null ? null : sessionPublicKey(line.sessionKey);
    if (buyerKey === null || !ed25519Verify(buyerSig, closeBytes, buyerKey)) {
      throw new SellerError(400, 'bad_signature', "the close is not signed by the line's session key");
    }
    const now = this.#clock();
    const receipts = (await this.#store.lastReceipts(tabId, cycleEndOf(tab, BigInt(close.cycle)))).map(signedReceiptOf);
    const mismatches = closeMismatches(close, tab, receipts, cycleAt(tab, now));
    if (mismatches.length > 0) return { kind: 'corrective', cycle: close.cycle, lanes: receipts, mismatches };
    const ack = closeAckFor(close);
    return { kind: 'ack', ack, bytes: encodeCloseAckV1(ack), sig: await this.#signer.signCloseAck(ack) };
  }

  /**
   * The last receipt of each lane (of calls whose voucher was issued before `before`, when given),
   * with the voucher it answers: a lane snapshot to resync from.
   */
  async laneSnapshot(tabId: bigint, before?: bigint): Promise<SignedReceipt[]> {
    return (await this.#store.lastReceipts(tabId, before)).map(signedReceiptOf);
  }

  /**
   * Checks that `GET /tab/:id` comes from the tab's buyer: a `CCD-TAB-AUTH` TabStatusRequestV1 for
   * this tab, network and bureau, issued within {@link STATUS_AUTH_WINDOW_MS} of the seller clock and
   * signed by the line's pinned session key (the key that signs its vouchers). Throws 401
   * `unauthorized`, 404 for a tab that is not this seller's, or 503 when the chain cannot be read.
   */
  async authorizeStatus(tabId: bigint, header: string | undefined): Promise<void> {
    const unauthorized = (why: string) => new SellerError(401, 'unauthorized', `GET /tab/${tabId} needs CCD-TAB-AUTH: ${why}`);
    const auth = parseTabAuthHeader(header);
    if (auth === null) throw unauthorized('a TabStatusRequestV1 signed by the line key');
    const r = auth.request;
    if (r.tabId !== tabId || !bytesEqual(r.genesis, this.config.genesis) || !contractAddressEqual(r.bureau, this.config.bureau)) {
      throw unauthorized('the request names another tab, network or bureau');
    }
    if (abs(this.#clock() - r.issuedAt) > STATUS_AUTH_WINDOW_MS) throw unauthorized('the request is not fresh');
    const tab = await this.#read(() => this.#gate.tab(tabId));
    if (tab === null || tab.sellerToken !== this.config.sellerToken) {
      throw new SellerError(404, 'unknown_tab', `tab ${tabId} is not a tab of this seller`);
    }
    const line = await this.#read(() => this.#gate.line(tab.lineId));
    const key = line === null ? null : sessionPublicKey(line.sessionKey);
    if (key === null || !ed25519Verify(auth.sig, auth.bytes, key)) throw unauthorized("the request is not signed by the line's session key");
  }

  /** Receipted, settled and due amounts of a tab, for a status endpoint or a "settlement due" signal. */
  async tabStatus(tabId: bigint): Promise<TabStatusReport | null> {
    const tab = await this.#read(() => this.#gate.tab(tabId));
    if (tab === null || tab.sellerToken !== this.config.sellerToken) return null;
    const now = this.#clock();
    const lanes = await this.laneSnapshot(tabId);
    const receiptedTotal = totalOf(lanes);
    const currentCycle = cycleAt(tab, now);
    let settlementDue: CycleDue | null = null;
    if (currentCycle > 0n && receiptedTotal > tab.settledTotal) {
      const due = await this.#dueThrough(tabId, tab, currentCycle - 1n);
      if (due !== null && due.graceEndsAt >= now) settlementDue = due;
    }
    return {
      tabId,
      status: tab.status,
      currentCycle,
      limit: tab.limit,
      receiptedTotal,
      settledTotal: tab.settledTotal,
      outstanding: receiptedTotal > tab.settledTotal ? receiptedTotal - tab.settledTotal : 0n,
      settlementDue,
      pastDue: await this.#pastDue(tabId, tab, lanes, now),
      lanes,
    };
  }

  /** PastDue (spec §4): the latest cycle whose grace has passed, if its receipts exceed settled_total. */
  async #pastDue(tabId: bigint, tab: TabView, receipts: readonly SignedReceipt[], now: bigint): Promise<CycleDue | null> {
    if (totalOf(receipts) <= tab.settledTotal) return null;
    const cycle = latestGraceExpiredCycle(tab, now);
    return cycle === null ? null : this.#dueThrough(tabId, tab, cycle);
  }

  /** Receipted through the end of `cycle` (by voucher issued_at) beyond settled_total, or null when it is settled. */
  async #dueThrough(tabId: bigint, tab: TabView, cycle: bigint): Promise<CycleDue | null> {
    const through = totalOf((await this.#store.lastReceipts(tabId, cycleEndOf(tab, cycle))).map(signedReceiptOf));
    if (through <= tab.settledTotal) return null;
    return { cycle, amount: through - tab.settledTotal, graceEndsAt: graceEndOf(tab, cycle) };
  }

  /** Closes a stale in-flight call with a zero-charge receipt so its lane can move on. */
  async #abandon(call: CallRecord, now: bigint): Promise<void> {
    const v = decodeVoucherV1(call.voucher);
    const receipt = await this.#signReceipt(v, call.commitmentId, responseHash(new Uint8Array()), 0n, now);
    await this.#store.complete(
      call.commitmentId,
      { tabId: v.tabId, lane: v.lane, seq: v.seq, bytes: receipt.bytes, sig: receipt.sig, issuedAt: now },
      null,
    );
  }

  async #signReceipt(
    v: VoucherV1,
    commitmentId: Uint8Array,
    respHash: Uint8Array,
    charged: bigint,
    issuedAt: bigint = this.#clock(),
  ): Promise<SignedReceipt> {
    const receipt: ReceiptV1 = {
      genesis: this.config.genesis,
      bureau: this.config.bureau,
      tabId: v.tabId,
      lane: v.lane,
      seq: v.seq,
      voucherHash: commitmentId,
      responseHash: respHash,
      charged,
      chargedCumulative: v.ackedCumulative + charged,
      issuedAt,
    };
    return { receipt, bytes: encodeReceiptV1(receipt), sig: await this.#signer.signReceipt(receipt) };
  }

  /** Runs a chain read; anything but a SellerError means the chain could not be read (fail closed). */
  async #read<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e) {
      if (e instanceof SellerError) throw e;
      throw new SellerError(503, 'chain_unavailable', `the bureau could not be read: ${(e as Error).message}`);
    }
  }
}
