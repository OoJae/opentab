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
 * Snapshots (a corrective, `GET /tab/:id`): a lane moves only on a seller-signed receipt sent with
 * the buyer-signed voucher it answers, and only when the receipt charges at most that voucher's
 * max_price on top of its acked total; keyd is given the voucher too. A receipt alone could claim
 * any debt (after a keyd restore nothing else would check it). A lane never moves back to a receipt
 * older than its head. When the seller leaves out (or garbles) the voucher a receipt answers, keyd,
 * when it knows the lane exactly (not restored), is asked to take the receipt alone: it does only
 * for the receipt it already holds (or the one answering its own pending voucher), so the lane
 * moves to keyd's own head, undated (its cycle is unknown: it counts for the current cycle only).
 * The seller's answers never block payment: `settle({ through: 'current' })` then pays from it.
 * After a restart, a lane the seller lists whose entry cannot be applied is unknown, not unused:
 * `settle()` tries it once more and otherwise fails `cycle_tail_unknown`.
 *
 * Cycles: a call belongs to the cycle of its voucher's issued_at. {@link Tab.settle} settles the
 * finished cycles by default: it names the previous cycle and states each lane at its last receipt
 * of that cycle, so calls go on in the current cycle while it settles (settleTab accepts the
 * previous cycle, and each lane only has to be at least its recorded state). After a restart, a
 * lane's last receipt of the previous cycle comes from the seller's snapshot as of that cycle's end
 * (`GET /tab/:id?cycle=n`). When only lanes put on keyd's undated head (the seller withheld their
 * vouchers) leave the previous cycle unknown, the previous settlement fails `cycle_tail_unknown`
 * until half the grace period has passed, then settles through the current cycle instead. A
 * settlement never pays more than the tab's limit above what is settled.
 *
 * A redemption whose answer was lost (the facilitator stopped, for instance after the node took the
 * settleTab) is reconciled by the `SponsoredSender`: the same transaction is sent again while the
 * chain is read, and the facilitator answers it from its ledger. If its outcome is still open when
 * `settle()` gives up (`submitted_unconfirmed`, `facilitator_unreachable`), the tab keeps it, and the
 * next `settle()` sends that redemption again first and returns its {@link Settlement}, instead of
 * finding nothing due because the settlement already landed.
 *
 * The seller never holds a payment up (spec §2.7: a missing or invalid ack never blocks it):
 * - every exchange with the seller has a deadline over the request and reading its whole answer
 *   (`callTimeoutMs` for a paid call, `controlTimeoutMs` for the close and `GET /tab/:id`);
 * - any failure after the close is sent (no answer, a refusal, malformed JSON, a body too large, an
 *   ack that does not verify, a snapshot that does not verify, a timeout) means "no ack": the
 *   settleTab carries no ack signature (the contract records the settlement unacked);
 * - `settle()` waits at most `drainTimeoutMs` for calls that started before the cycle it settles.
 * A call that fails after keyd signed its voucher (a reset or a timeout while reading the answer,
 * a corrective 402 that does not parse or whose snapshot does not verify) blocks its lane and
 * resyncs it from `GET /tab/:id`, so the next voucher on the lane continues what the seller holds.
 * When keyd's own answer was lost (keyd committed a voucher whose signature never came back), keyd
 * refuses the next voucher at that position `seq_not_next`; the lane is put back on its last
 * verified receipt and signed again. When keyd was restored from a backup, it refuses the lane
 * `lane_unsynced`; the lane is resynced from `GET /tab/:id` and the voucher signed again.
 *
 * Seller keys: receipts and lane snapshots verify against the key snapshotted at `openTab` and,
 * after the seller rotates its key, the seller's current key (`sellerOf`, while the seller record
 * still belongs to the tab's seller owner), as the contract's `seller_key_for` and keyd accept. The
 * close ack verifies against exactly the key the contract checks.
 *
 * The buyer's key: keyd's key id for it is the line's pinned session key, an ed25519 key or an EVM
 * key (`eip155` / `secp256k1-compressed`, EIP-191). The buyer's own vouchers sent back in a seller
 * snapshot verify under that key id in its scheme; seller-signed messages stay ed25519.
 */
import {
  bytesEqual,
  type CloseVoucherV1,
  type ContractAddress,
  encodeCloseVoucherV1,
  encodeSettleTabParams,
  encodeVoucherV1,
  type ExternalKeyId,
  type ReceiptV1,
  requestHash,
  type SellerView,
  sha256,
  type TabView,
  toHex,
  type VoucherV1,
} from '@opentab/codec';
import { assertDialable, sessionPublicKey } from '@opentab/handshake';
import {
  type AccountTxSigner,
  type BuyerSigner,
  encodeTabAuthHeader,
  encodeTabStatusRequestV1,
  type SignedVoucher,
  TAB_AUTH_HEADER,
  type TabStatusRequestV1,
  type VoucherPolicy,
} from '@opentab/keyd';
import { deadline, untilAborted } from './deadline.js';
import { ClientError } from './errors.js';
import { FRESH_LANE, headOf, type LaneHead, Lanes } from './lanes.js';
import type { ClientChain, ClientLog } from './ports.js';
import { signedByAny, verifyCloseAck, verifyReceipt, verifySnapshotReceipt, verifySnapshotVoucher } from './receipts.js';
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
 * the tab passes it the buyer-signed voucher each snapshot receipt answers (`answered`), which keyd
 * requires after a restore. `signStatusRequest` proves the line key to the seller's `GET /tab/:id`
 * ({@link Tab.resync}).
 */
export type TabSigner = BuyerSigner & {
  resyncLane?(receipt: ReceiptV1, signature: Uint8Array, answered?: SignedVoucher): Promise<unknown>;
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
  /**
   * The most one paid call may take, ms: sending the voucher, the in-flight resends and reading
   * the whole answer. Default 120 000. A call past it fails `seller_timeout` and its lane resyncs.
   */
  readonly callTimeoutMs?: number;
  /** The most the close (`POST /tab/:id/close`) or a lane snapshot read (`GET /tab/:id`) may take, ms. Default 15 000. */
  readonly controlTimeoutMs?: number;
  /** How long `settle()` waits for calls that started before the cycle it settles, ms. Default 30 000. */
  readonly drainTimeoutMs?: number;
  /**
   * The seller's current record (`sellerOf`): after the seller rotates its session key, receipts and
   * acks under the new key verify. Without it, only the key snapshotted at `openTab` is accepted.
   */
  readonly sellerOf?: (sellerToken: bigint) => Promise<SellerView | null>;
  /**
   * TEST AND LOCAL DEVELOPMENT ONLY: allow an `origin` that is `http:`, `localhost` or a private or
   * loopback IP literal. Default false: such an origin is refused (`host_not_allowed`).
   */
  readonly allowPrivateHosts?: boolean;
  /** Told about recoveries the tab makes on its own (a settlement without an ack, a drain that timed out). */
  readonly log?: ClientLog;
}

/** Default {@link TabDeps.callTimeoutMs}. */
export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
/** Default {@link TabDeps.controlTimeoutMs}. */
export const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
/** Default {@link TabDeps.drainTimeoutMs}. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
/** Shortest wait between two `sellerOf` reads made because a signature did not verify, ms. */
const SELLER_KEY_READ_INTERVAL_MS = 5_000;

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
  /** Why there is no ack, when `acked` is false (the seller's answer, or why it did not count). */
  readonly noAck?: string;
  /** True when the facilitator refused the settleTab and the buyer wallet sent it, paying the fee. */
  readonly selfPaid?: boolean;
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

/** The seller's answer to a close: its verified ack, `resynced` after a corrective snapshot, or why there is none. */
type AckOutcome = { readonly sig: Uint8Array } | { readonly sig: null; readonly reason: string } | 'resynced';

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
  readonly noAck?: string;
}

/** Path of the tab endpoints at the seller. */
function tabPath(tabId: bigint, suffix = ''): string {
  return `/tab/${tabId}${suffix}`;
}

/** A receipt the tab holds on a lane, with the buyer-signed voucher it answers when the tab has it. */
interface HeldReceipt {
  readonly head: LaneHead;
  readonly answered?: SignedVoucher;
}

/**
 * A lane's last receipt of a cycle: the receipt; `none` when the lane had no receipt by the cycle's
 * end; `unknown` when the tab cannot tell (it restarted, or resynced past receipts it never saw).
 */
type CycleTail = HeldReceipt | 'none' | 'unknown';

/** keyd's refusals of a close whose lane tails it does not know (it dates them from the vouchers it is sent). */
const TAIL_REFUSALS: ReadonlySet<unknown> = new Set(['close_mismatch', 'close_incomplete']);

export class Tab {
  readonly tabId: bigint;
  readonly #d: TabDeps;
  readonly #lanes: Lanes;
  /** Keys a receipt may be signed with: the openTab snapshot, then any current key learned since. */
  readonly #sellerKeys: Uint8Array[];
  /** A `sellerOf` read in progress, and when the last one started (performance.now()). */
  #keyRead: Promise<Uint8Array | null> | null = null;
  #keyReadAt = Number.NEGATIVE_INFINITY;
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
   * A fresh head (seq 0) means the lane had no receipt before `before`. A lane with no entry whose
   * head is from a later cycle than one being settled does not know its tail there (a restart):
   * `settle()` reads it from the seller's snapshot as of that cycle's end (`learned`).
   */
  readonly #boundaries = new Map<number, HeldReceipt & { readonly before: number; readonly learned?: true }>();
  /** Per lane, the buyer-signed voucher the lane's head receipt answers (keyd may be told it again). */
  readonly #answered = new Map<number, SignedVoucher>();
  /** The line's session key id, from the signer (keyd): an ed25519 key or an EVM key. */
  #buyerKeyId: ExternalKeyId | null = null;
  /** The issued_at of the last voucher signed per lane: each voucher gets a later one, so no two are alike. */
  readonly #lastIssued = new Map<number, bigint>();
  /**
   * Lanes a seller snapshot listed that the tab could not put on the seller's receipt while it knew
   * nothing of them (no verified receipt, no voucher signed since it started: a restart). Their
   * state, so every cycle tail, is unknown, not empty: `settle()` resyncs them once more and
   * otherwise fails `cycle_tail_unknown` rather than find nothing due.
   */
  readonly #unsynced = new Set<number>();
  /**
   * Lanes put on a receipt keyd vouched for without the voucher it answers (the seller left it out):
   * their head's cycle is unknown, so it is the lane's tail of the current cycle only.
   */
  readonly #undated = new Set<number>();

  constructor(deps: TabDeps) {
    assertSellerUrl(deps.origin, deps.allowPrivateHosts === true, `tab ${deps.tabId}`);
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
    const sig = await this.#sign(lane, voucher);
    // keyd now holds this voucher as the lane's pending one and will not sign its seq again. Any
    // failure before the lane is settled again (a reset or a timeout while reading the answer, a
    // corrective 402 that does not parse) blocks the lane and resyncs it from the seller's snapshot,
    // so the next voucher continues what the seller holds instead of failing seq_not_next forever.
    const limit = deadline(d.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, `the call on lane ${lane}`, req.signal);
    try {
      return await this.#exchange(lane, voucher, sig, req, url, body, last, limit.signal);
    } catch (e) {
      if (!this.#lanes.isBlocked(lane)) {
        this.#lanes.block(lane);
        await this.#recoverLane(lane);
      }
      throw e;
    } finally {
      limit.clear();
    }
  }

  /**
   * keyd's signature on `voucher`. When keyd answered an earlier voucher at this position but the
   * answer was lost (a keyd reply that timed out after keyd committed it), keyd refuses this one
   * `seq_not_next`: the lane is put back on its last verified receipt (`resyncLane`) and the voucher
   * is signed once more. The lost voucher never reached the seller (its signature never came back).
   *
   * When keyd was restored from a backup while the tab ran, it refuses the lane `lane_unsynced`:
   * the lane is resynced from the seller's snapshot (each receipt with the buyer-signed voucher it
   * answers, which keyd requires), and the voucher is signed once more if the lane stayed where it was.
   */
  async #sign(lane: number, voucher: VoucherV1): Promise<Uint8Array> {
    const d = this.#d;
    try {
      return await d.signer.signVoucher(voucher, this.#policy());
    } catch (e) {
      const before = this.#lanes.head(lane);
      const resync = d.signer.resyncLane;
      if (resync === undefined) throw e;
      if (codeOf(e) === 'lane_unsynced') {
        try {
          await this.#resyncFrom(await this.#readSnapshot(), { onlyLane: lane });
        } catch {
          throw e;
        }
        const after = this.#lanes.head(lane);
        if (this.#lanes.isBlocked(lane) || after.seq !== before.seq || !bytesEqual(after.receiptHash, before.receiptHash)) throw e;
        return d.signer.signVoucher(voucher, this.#policy());
      }
      const last = before.last;
      if (codeOf(e) !== 'seq_not_next' || last === null) throw e;
      try {
        await resync.call(d.signer, last.receipt, last.sig);
      } catch {
        throw e;
      }
      return d.signer.signVoucher(voucher, this.#policy());
    }
  }

  /** Sends a signed voucher and handles the seller's answer (see {@link #callOnLane}). */
  async #exchange(
    lane: number,
    voucher: VoucherV1,
    sig: Uint8Array,
    req: Request,
    url: URL,
    body: Uint8Array,
    last: boolean,
    signal: AbortSignal,
  ): Promise<CallOutcome> {
    const d = this.#d;
    const voucherBytes = encodeVoucherV1(voucher);
    const headers = new Headers(req.headers);
    headers.set(PAYMENT_SIGNATURE_HEADER, encodePaymentSignature(d.network, this.tabId, lane, voucherBytes, sig));
    // The receipt hashes the body bytes as sent; no content coding may change them.
    headers.set('accept-encoding', 'identity');
    const maxBytes = d.maxResponseBytes ?? 8 << 20;
    let sent = await this.#send(lane, url, req.method, headers, body, signal);
    let res = sent.res;
    // Whether these voucher bytes went out more than once (a resend after a lost answer or a 409).
    let resent = sent.resent;
    let bytes = await readBody(res, maxBytes, signal);
    // The seller holds this voucher and is still serving it: resend the same bytes until it replays the receipt.
    const retries = d.inFlightRetries ?? 5;
    for (let attempt = 0; isInFlight(res, bytes) && attempt < retries; attempt++) {
      await untilAborted(new Promise((r) => setTimeout(r, (d.inFlightDelayMs ?? 250) * 2 ** attempt)), signal);
      sent = await this.#send(lane, url, req.method, headers, body, signal);
      res = sent.res;
      resent = true;
      bytes = await readBody(res, maxBytes, signal);
    }

    const paid = res.headers.get(PAYMENT_RESPONSE_HEADER);
    if (paid !== null) {
      let receipt: ReceiptV1;
      let receiptSig: Uint8Array;
      try {
        const pr = parsePaymentResponse(paid);
        const commitment = sha256(voucherBytes);
        // A replay whose response the seller did not keep carries the original receipt over a 409.
        // Only a resend of these bytes can be a replay: on a first send it would charge for a
        // response the buyer never got.
        const notRetained = res.status === 409 && errorCodeOf(jsonOf(bytes))?.error === 'response_not_retained';
        if (notRetained && !resent) {
          throw new ClientError('bad_receipt', 'the seller answered the first send of this voucher as a replay whose response it did not keep');
        }
        const retained = !notRetained;
        if (bytes === null && retained) throw new ClientError('response_too_large', 'the paid response exceeds maxResponseBytes');
        receipt = verifyReceipt({
          voucher,
          commitmentId: commitment,
          receipt: pr.receipt,
          sig: pr.sig,
          sellerKeys: await this.#keysFor(pr.sig, pr.receipt),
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
      this.#moveTo(lane, headOf(receipt, receiptSig, voucher.issuedAt), false, { voucher, signature: sig });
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
      // A corrective whose entry for this lane does not verify (or cannot be applied) leaves the lane
      // blocked, with keyd still holding this voucher: read the seller's snapshot (`GET /tab/:id`)
      // before giving up on the lane, as after any other failure once keyd has signed.
      if (this.#lanes.isBlocked(lane)) await this.#recoverLane(lane);
      if (!this.#lanes.isBlocked(lane)) return { kind: 'retry' };
    } else {
      await this.#rewind(lane);
    }
    return { kind: 'done', response: new Response(nullBody(res.status, bytes), { status: res.status, statusText: res.statusText, headers: res.headers }) };
  }

  /**
   * Sends one voucher; a network failure resends the same bytes once (the seller replays it
   * idempotently). Past the deadline it throws `seller_timeout` without a resend.
   */
  async #send(lane: number, url: URL, method: string, headers: Headers, body: Uint8Array, signal: AbortSignal): Promise<{ res: Response; resent: boolean }> {
    const init: RequestInit = { method, headers, redirect: 'manual', signal, ...(method === 'GET' || method === 'HEAD' ? {} : { body }) };
    try {
      return { res: await untilAborted(this.#d.fetch(url, init), signal), resent: false };
    } catch (e) {
      if (signal.aborted) throw e;
      try {
        return { res: await untilAborted(this.#d.fetch(url, init), signal), resent: true };
      } catch (e2) {
        if (signal.aborted) throw e2;
        throw new ClientError('seller_unreachable', `the call on lane ${lane} did not reach the seller; resync the tab`, { cause: e2 });
      }
    }
  }

  /**
   * After a failed call: resyncs `lane` (blocked) from the seller's snapshot, best effort. The lane
   * stays blocked when the snapshot cannot be read or does not verify; `resync()` retries later.
   */
  async #recoverLane(lane: number): Promise<void> {
    try {
      await this.#resyncFrom(await this.#readSnapshot(), { onlyLane: lane });
    } catch {
      // The lane waits for the next resync.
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
   * Checks one lane of a seller's snapshot: the seller-signed receipt and the buyer-signed voucher
   * it answers (the receipt must fit it: at most its max_price on top of its acked total). Throws
   * when either does not verify or the voucher is missing.
   */
  async #verifyEntry(entry: LaneReceipt): Promise<{ receipt: ReceiptV1; answered: SignedVoucher }> {
    const sellerKeys = await this.#keysFor(entry.sig, entry.receipt);
    const scope = { genesis: this.#d.genesis, bureau: this.#d.bureau, tabId: this.tabId, maxLanes: this.#lanes.count, sellerKeys };
    const receipt = verifySnapshotReceipt(scope, entry.lane, entry.receipt, entry.sig);
    const voucher = verifySnapshotVoucher(receipt, entry.voucher, entry.voucherSig, await this.#ownKeyId());
    return { receipt, answered: { voucher, signature: Uint8Array.from(entry.voucherSig!) } };
  }

  /**
   * Resyncs `onlyLane` (or every lane) from a seller-signed lane snapshot. Each lane moves only on a
   * receipt sent with the buyer-signed voucher it answers, which keyd is given too (after a restore
   * keyd takes no receipt without it): a receipt alone could claim any debt. A lane never moves back
   * to a receipt older than its head, and moves only when keyd's answer is the receipt itself (keyd
   * may take an older receipt only to date an earlier cycle tail). With `aheadOnly`, only lanes where
   * the seller holds a later receipt than the buyer move (a close mismatch carries the seller's view
   * of a finished cycle, which is behind lanes that went on in the current one).
   *
   * Elsewhere a lane whose entry cannot be applied waits blocked for a later snapshot; if the tab
   * knew nothing of the lane, it is also marked unsynced ({@link #unsynced}).
   */
  async #resyncFrom(snapshot: readonly LaneReceipt[], opts: { onlyLane?: number; aheadOnly?: boolean } = {}): Promise<boolean> {
    const resync = this.#d.signer.resyncLane;
    let moved = false;
    for (const entry of snapshot) {
      if (opts.onlyLane !== undefined && entry.lane !== opts.onlyLane) continue;
      const lane = entry.lane;
      const refuse = (): void => {
        // A close mismatch's view of a finished cycle moves nothing it cannot prove.
        if (opts.aheadOnly === true || !Number.isInteger(lane) || lane < 0 || lane >= this.#lanes.count) return;
        if (this.#lanes.head(lane).seq === 0n && !this.#lastIssued.has(lane)) this.#unsynced.add(lane);
        this.#lanes.block(lane);
      };
      // Each entry is checked on its own: one that does not verify never stops the others.
      let checked: { receipt: ReceiptV1; answered: SignedVoucher };
      try {
        checked = await this.#verifyEntry(entry);
      } catch {
        if (opts.aheadOnly !== true && (await this.#resyncUnvouched(entry))) moved = true;
        else refuse();
        continue;
      }
      const { receipt, answered } = checked;
      const head = this.#lanes.head(lane);
      if (receipt.seq < head.seq) {
        // The seller's latest receipt is older than one it signed for this lane: there is nothing to
        // resync to (keyd is at the later one). In a full resync a lane keeps its head, usable if it
        // was (a seller that really is behind refuses its next call, and the corrective blocks it);
        // a lane being resynced on its own (a corrective, a failed call) waits blocked.
        if (opts.onlyLane !== undefined) refuse();
        continue;
      }
      if (opts.aheadOnly === true && receipt.seq === head.seq) continue;
      if (resync === undefined) {
        refuse();
        continue;
      }
      try {
        const at = syncedAt(await resync.call(this.#d.signer, receipt, entry.sig, answered));
        // keyd's lane is elsewhere (it took the receipt only as an earlier cycle tail): nothing to move to.
        if (at !== null && (at.seq !== receipt.seq || at.chargedCumulative !== receipt.chargedCumulative)) {
          refuse();
          continue;
        }
      } catch {
        refuse();
        continue;
      }
      this.#moveTo(lane, headOf(receipt, entry.sig, answered.voucher.issuedAt), true, answered);
      moved = true;
    }
    if (opts.onlyLane !== undefined && !snapshot.some((e) => e.lane === opts.onlyLane)) {
      // No receipt on the lane yet: keyd signs seq 1 again, so the lane stays usable.
      if (this.#lanes.head(opts.onlyLane).seq === 0n) {
        this.#lanes.unblock(opts.onlyLane);
        this.#unsynced.delete(opts.onlyLane);
      } else {
        this.#lanes.block(opts.onlyLane);
      }
    }
    return moved;
  }

  /**
   * A snapshot entry whose voucher is missing or does not verify: when its receipt is signed by the
   * seller and keyd takes it without a voucher (keyd does so only for a lane it knows exactly, and
   * only for the receipt it already holds or the one answering its own pending voucher, so the
   * receipt proves no debt keyd did not sign for), the lane moves to it, undated
   * ({@link #undated}). False when the lane cannot move so.
   */
  async #resyncUnvouched(entry: LaneReceipt): Promise<boolean> {
    const resync = this.#d.signer.resyncLane;
    const lane = entry.lane;
    if (resync === undefined || !Number.isInteger(lane) || lane < 0 || lane >= this.#lanes.count) return false;
    let receipt: ReceiptV1;
    try {
      const sellerKeys = await this.#keysFor(entry.sig, entry.receipt);
      receipt = verifySnapshotReceipt({ genesis: this.#d.genesis, bureau: this.#d.bureau, tabId: this.tabId, maxLanes: this.#lanes.count, sellerKeys }, lane, entry.receipt, entry.sig);
    } catch {
      return false;
    }
    if (receipt.seq < this.#lanes.head(lane).seq) return false;
    try {
      const at = syncedAt(await resync.call(this.#d.signer, receipt, entry.sig));
      if (at === null || at.seq !== receipt.seq || at.chargedCumulative !== receipt.chargedCumulative) return false;
    } catch {
      return false;
    }
    this.#moveTo(lane, headOf(receipt, entry.sig, null), true);
    this.#undated.add(lane);
    this.#d.log?.('warn', "the seller's snapshot left out the voucher of a lane's receipt; the lane is on keyd's own head, undated", {
      tabId: this.tabId.toString(),
      lane,
      seq: receipt.seq.toString(),
    });
    return true;
  }

  /**
   * Reads the seller's lane snapshot (`GET /tab/:id`) and resyncs every lane from it. The request
   * carries `CCD-TAB-AUTH`, a TabStatusRequestV1 signed by the line key (only the buyer may read
   * its tab's receipts and amounts).
   *
   * A lane the snapshot lists stays blocked when its entry cannot be applied (it does not verify,
   * has no voucher, or keyd refuses it); after a restart such a lane is unknown, and `settle()`
   * resyncs it once more before it fails `cycle_tail_unknown`.
   */
  async resync(): Promise<void> {
    const snapshot = await this.#readSnapshot();
    await this.#resyncFrom(snapshot);
    // A lane without any receipt that the seller does not list had none: it can sign seq 1 again.
    for (let lane = 0; lane < this.#lanes.count; lane++) {
      if (this.#lanes.head(lane).seq === 0n && !snapshot.some((e) => e.lane === lane)) {
        if (this.#lanes.isBlocked(lane)) this.#lanes.unblock(lane);
        this.#unsynced.delete(lane);
      }
    }
  }

  /**
   * Before a settlement: resyncs the lanes in {@link #unsynced} once more from the seller's snapshot
   * (keyd may have refused them for a moment). Best effort: a lane left unsynced fails the settlement.
   */
  async #retryUnsynced(): Promise<void> {
    if (this.#unsynced.size === 0) return;
    let snapshot: LaneReceipt[];
    try {
      snapshot = await this.#readSnapshot();
    } catch (e) {
      this.#d.log?.('warn', 'could not read the seller snapshot to resync lanes it listed', { tabId: this.tabId.toString(), reason: (e as Error).message });
      return;
    }
    for (const lane of [...this.#unsynced]) await this.#resyncFrom(snapshot, { onlyLane: lane });
  }

  /** `GET /tab/:id` under the control deadline: the seller's lane snapshot (not yet verified). */
  async #readSnapshot(): Promise<LaneReceipt[]> {
    return parseLaneSnapshot(await this.#readStatus(tabPath(this.tabId)));
  }

  /**
   * `GET /tab/:id?cycle=<c>`: the seller's lane snapshot as of the end of cycle `c` (not yet
   * verified), or null when the seller does not serve one (it does not echo the cycle).
   */
  async #readSnapshotAt(c: number): Promise<LaneReceipt[] | null> {
    const json = await this.#readStatus(`${tabPath(this.tabId)}?cycle=${c}`);
    const echoed = json !== null && typeof json === 'object' ? (json as { cycle?: unknown }).cycle : undefined;
    return echoed === String(c) ? parseLaneSnapshot(json) : null;
  }

  /** An authenticated `GET` of the tab's status route under the control deadline; its JSON body. */
  async #readStatus(path: string): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const signStatus = this.#d.signer.signStatusRequest;
    if (signStatus !== undefined) {
      const request: TabStatusRequestV1 = { genesis: this.#d.genesis, bureau: this.#d.bureau, tabId: this.tabId, issuedAt: BigInt(this.#d.now()) };
      headers[TAB_AUTH_HEADER] = encodeTabAuthHeader(encodeTabStatusRequestV1(request), await signStatus.call(this.#d.signer, request));
    }
    const limit = deadline(this.#d.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS, `GET ${tabPath(this.tabId)}`);
    try {
      const res = await untilAborted(this.#d.fetch(new URL(path, this.#d.origin), { headers, redirect: 'manual', signal: limit.signal }), limit.signal);
      const json = await readJson(res, limit.signal);
      if (!res.ok) throw new ClientError(errorCodeOf(json)?.error ?? 'seller_error', `GET ${tabPath(this.tabId)}: ${res.status}`, { status: res.status });
      return json;
    } finally {
      limit.clear();
    }
  }

  /**
   * The seller keys to check `sig` over `message` against: the known ones, after reading the
   * seller's current key first when none of them verifies it (the seller may have rotated its key).
   */
  async #keysFor(sig: Uint8Array, message: Uint8Array): Promise<readonly Uint8Array[]> {
    if (signedByAny(sig, message, this.#sellerKeys)) return this.#sellerKeys;
    // A read already under way (started for a receipt on another lane) may bring the key: wait for
    // it rather than check against the old keys alone. The interval only spaces out new reads.
    if (this.#keyRead !== null) {
      await this.#keyRead;
      if (signedByAny(sig, message, this.#sellerKeys)) return this.#sellerKeys;
    }
    if (performance.now() - this.#keyReadAt >= SELLER_KEY_READ_INTERVAL_MS) await this.#currentSellerKey();
    return this.#sellerKeys;
  }

  /**
   * The key the contract's `seller_key_for` checks for this tab now: the seller's current session
   * key while its record still belongs to the tab's seller owner, else the openTab snapshot. It is
   * added to the receipt keys. Null when it cannot be read (no `sellerOf`, or the read failed).
   */
  #currentSellerKey(): Promise<Uint8Array | null> {
    const read = this.#d.sellerOf;
    if (read === undefined) return Promise.resolve(null);
    this.#keyReadAt = performance.now();
    if (this.#keyRead === null) {
      const reading = this.#readSellerKey(read);
      this.#keyRead = reading;
      void reading.finally(() => {
        if (this.#keyRead === reading) this.#keyRead = null;
      });
    }
    return this.#keyRead;
  }

  /** One `sellerOf` read under the control deadline (see {@link #currentSellerKey}); null when it fails. */
  async #readSellerKey(read: (sellerToken: bigint) => Promise<SellerView | null>): Promise<Uint8Array | null> {
    const token = this.#view.sellerToken;
    const limit = deadline(this.#d.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS, `sellerOf(${token})`);
    try {
      const seller = await untilAborted(Promise.resolve().then(() => read(token)), limit.signal);
      const current = seller !== null && bytesEqual(seller.owner, this.#view.sellerOwner) ? sessionPublicKey(seller.sessionKey) : null;
      const key = current ?? this.#view.sellerKey;
      if (!this.#sellerKeys.some((k) => bytesEqual(k, key))) this.#sellerKeys.push(Uint8Array.from(key));
      return key;
    } catch {
      return null;
    } finally {
      limit.clear();
    }
  }

  /**
   * The line's session key id, as keyd reports it (the buyer's own vouchers in a snapshot verify
   * under it, in its scheme: ed25519, or EIP-191 for an EVM key).
   */
  async #ownKeyId(): Promise<ExternalKeyId> {
    if (this.#buyerKeyId === null) {
      const id = await this.#d.signer.keyId();
      this.#buyerKeyId = { namespace: id.namespace, keyType: id.keyType, publicKey: Uint8Array.from(id.publicKey) };
    }
    return this.#buyerKeyId;
  }

  /** The cycle of a voucher time, or null when it is unknown. */
  #cycleOf(t: bigint | null): number | null {
    return t === null ? null : cycleAt(this.#view, t);
  }

  /**
   * Moves a lane to `next` (forward with `advance`, or as a snapshot says with `reset`) and keeps
   * its cycle boundary as keyd does: when the lane's voucher cycle moves on, the previous head is
   * the lane's last receipt of the cycles before. A lane's first receipt had nothing before it. A
   * snapshot that jumps past receipts the tab never saw, into a later cycle, leaves the boundary
   * unknown (`settle()` then reads it from the seller). `answered` is the voucher `next` answers.
   */
  #moveTo(lane: number, next: LaneHead, reset: boolean, answered?: SignedVoucher): void {
    const prev = this.#lanes.head(lane);
    const nc = this.#cycleOf(next.voucherIssuedAt);
    if (next.seq > prev.seq) {
      const pc = this.#cycleOf(prev.voucherIssuedAt);
      const crossed = nc !== null && (pc === null || pc < nc);
      if (next.seq === 1n) {
        if (nc !== null) this.#boundaries.set(lane, { head: FRESH_LANE, before: nc });
      } else if (reset && (prev.seq === 0n || next.seq !== prev.seq + 1n)) {
        // Receipts in between that the tab never saw: within one cycle the boundary still holds.
        if (prev.seq === 0n || crossed || nc === null) this.#boundaries.delete(lane);
      } else if (crossed) {
        const held = this.#answered.get(lane);
        this.#boundaries.set(lane, { head: prev, before: nc, ...(held === undefined ? {} : { answered: held }) });
      }
    } else if (next.seq < prev.seq) {
      const b = this.#boundaries.get(lane);
      if (b !== undefined && b.head.seq >= next.seq) this.#boundaries.delete(lane);
    }
    if (answered !== undefined) this.#answered.set(lane, answered);
    else if (!bytesEqual(next.receiptHash, prev.receiptHash)) this.#answered.delete(lane);
    this.#unsynced.delete(lane);
    if (next.voucherIssuedAt !== null) this.#undated.delete(lane);
    if (reset) {
      this.#lanes.reset(lane, next);
      // keyd signs only vouchers dated after the lane's last one: the next voucher on a resynced lane
      // is dated after the voucher its snapshot receipt answers.
      const last = this.#lastIssued.get(lane);
      if (next.voucherIssuedAt !== null && (last === undefined || last < next.voucherIssuedAt)) this.#lastIssued.set(lane, next.voucherIssuedAt);
    } else {
      this.#lanes.advance(lane, next);
    }
  }

  /** The lane's last receipt of cycle `c` (by voucher issued_at), `none`, or `unknown` (see {@link CycleTail}). */
  #tailAt(lane: number, c: number): CycleTail {
    if (this.#unsynced.has(lane)) return 'unknown';
    const h = this.#lanes.head(lane);
    if (h.seq === 0n) return 'none';
    // keyd's head, taken without its voucher: the lane's last receipt so far, of an unknown cycle.
    if (this.#undated.has(lane) && h.voucherIssuedAt === null) return c >= cycleAt(this.#view, BigInt(this.#d.now())) ? { head: h } : 'unknown';
    const hc = this.#cycleOf(h.voucherIssuedAt);
    if (hc === null || hc <= c) {
      const answered = this.#answered.get(lane);
      return answered === undefined ? { head: h } : { head: h, answered };
    }
    const b = this.#boundaries.get(lane);
    if (b === undefined || b.before <= c) return 'unknown';
    if (b.head.seq === 0n) return 'none';
    const bc = this.#cycleOf(b.head.voucherIssuedAt);
    if (bc !== null && bc > c) return 'unknown';
    return b.answered === undefined ? { head: b.head } : { head: b.head, answered: b.answered };
  }

  /**
   * Before a close of cycle `c`: lanes whose last receipt of `c` the tab does not know (it restarted
   * after they went on into a later cycle, or resynced past receipts it never saw) take it from the
   * seller's snapshot as of the end of `c` (`GET /tab/:id?cycle=c`). An entry counts only with the
   * buyer-signed voucher it answers, dated in `c` or before, and behind the lane's head; a lane the
   * snapshot has no receipt for had none by the end of `c`. Best effort: a lane left unknown fails
   * the settlement. An unsynced lane ({@link #unsynced}) is not read here: its head is unknown too.
   *
   * With `relearn` (`c` is not settled yet), tails an earlier snapshot gave are read again and move
   * forward to a later receipt of `c` the seller now shows, never back: an earlier snapshot may have
   * left receipts out, and keyd moves a tail it dated from such a snapshot only forward too.
   */
  async #rebuildTails(c: number, relearn: boolean): Promise<void> {
    const unknown: number[] = [];
    for (let lane = 0; lane < this.#lanes.count; lane++) {
      if (this.#unsynced.has(lane)) continue;
      if (this.#tailAt(lane, c) === 'unknown' || (relearn && this.#learnedTail(lane, c))) unknown.push(lane);
    }
    if (unknown.length === 0) return;
    let snapshot: LaneReceipt[] | null;
    try {
      snapshot = await this.#readSnapshotAt(c);
    } catch (e) {
      this.#d.log?.('warn', 'could not read the seller snapshot as of a cycle end', { tabId: this.tabId.toString(), cycle: c, reason: (e as Error).message });
      return;
    }
    if (snapshot === null) {
      this.#d.log?.('warn', 'the seller does not serve its snapshot as of a cycle end', { tabId: this.tabId.toString(), cycle: c });
      return;
    }
    for (const lane of unknown) {
      const h = this.#lanes.head(lane);
      const hc = this.#cycleOf(h.voucherIssuedAt);
      if (hc === null) continue;
      const tail = this.#tailAt(lane, c);
      // What an earlier snapshot gave, which only a later receipt replaces.
      const after = tail === 'unknown' ? null : tail === 'none' ? FRESH_LANE : tail.head;
      const entry = snapshot.find((e) => e.lane === lane);
      if (entry === undefined) {
        if (after === null) this.#boundaries.set(lane, { head: FRESH_LANE, before: hc, learned: true });
        continue;
      }
      try {
        const { receipt, answered } = await this.#verifyEntry(entry);
        if (cycleAt(this.#view, answered.voucher.issuedAt) > c || receipt.seq >= h.seq || receipt.chargedCumulative > h.cumulative) continue;
        if (after !== null && (receipt.seq <= after.seq || receipt.chargedCumulative < after.cumulative)) continue;
        this.#boundaries.set(lane, { head: headOf(receipt, entry.sig, answered.voucher.issuedAt), before: hc, answered, learned: true });
      } catch {
        // The lane keeps what it had (an unknown one stays unknown).
      }
    }
  }

  /** Whether the lane's tail of cycle `c` is one a seller snapshot gave ({@link #rebuildTails}), not one the tab saw. */
  #learnedTail(lane: number, c: number): boolean {
    const hc = this.#cycleOf(this.#lanes.head(lane).voucherIssuedAt);
    const b = this.#boundaries.get(lane);
    return hc !== null && hc > c && b !== undefined && b.learned === true && b.before > c;
  }

  /**
   * Gives keyd the earlier receipts `tails` states, each with the voucher it answers: a keyd
   * restored from a backup dates a lane's earlier receipts only that way. True when keyd took any.
   */
  async #teachTails(tails: readonly HeldReceipt[]): Promise<boolean> {
    const resync = this.#d.signer.resyncLane;
    if (resync === undefined) return false;
    let taught = false;
    for (const t of tails) {
      const last = t.head.last;
      if (last === null || t.answered === undefined) continue;
      try {
        await resync.call(this.#d.signer, last.receipt, last.sig, t.answered);
        taught = true;
      } catch {
        // keyd keeps what it knows; the close is decided by it.
      }
    }
    return taught;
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
      if (through === 'current') return await this.#settleCurrent();
      const view = await this.refresh();
      const start = view.openedAt + BigInt(cycleAt(view, BigInt(this.#d.now()))) * view.cycleMs;
      await this.#drain(start);
      try {
        return await this.#settle('previous', true);
      } catch (e) {
        // Only lanes on keyd's undated head leave the finished cycle unknown (the seller withheld
        // their vouchers): once half the grace period has passed, pay through the current cycle,
        // which keyd's state settles, rather than let the seller report the finished cycle unpaid.
        const undated = e instanceof ClientError && e.code === 'cycle_tail_unknown' && e.details['undated'] === true;
        if (!undated || BigInt(this.#d.now()) < start + this.#view.graceMs / 2n) throw e;
        this.#d.log?.('warn', 'the seller withheld lane vouchers and the grace period is half over: settling through the current cycle', {
          tabId: this.tabId.toString(),
          lanes: (e.details['lanes'] as number[]).join(','),
        });
        return await this.#settleCurrent();
      }
    } finally {
      done();
    }
  }

  /** Settles through the current cycle, holding new calls until it is done (see {@link SettleOptions}). */
  async #settleCurrent(): Promise<Settlement | null> {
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

  async #settle(through: 'previous' | 'current', mayResync: boolean): Promise<Settlement | null> {
    const d = this.#d;
    const tab = await this.refresh();
    const now = BigInt(d.now());
    const current = cycleAt(tab, now);
    const cycle = through === 'current' ? current : current - 1;
    if (cycle < 0 || cycle < (tab.lastSettledCycle ?? 0)) return null;
    // A lane a snapshot listed but the tab could not resync after a restart (keyd refused it for a
    // moment, or its entry did not verify) is tried once more: until then nothing is known of it.
    if (mayResync) await this.#retryUnsynced();
    if (through === 'previous') await this.#rebuildTails(cycle, (tab.lastSettledCycle ?? -1) < cycle);
    // Every lane with a receipt in the cycle is stated at its last one (at least its recorded state).
    const lanes: CloseVoucherV1['lanes'] = [];
    const earlier: HeldReceipt[] = [];
    const unknown: number[] = [];
    let total = 0n;
    for (let lane = 0; lane < this.#lanes.count; lane++) {
      const recorded = tab.lanes[lane] ?? { seq: 0n, chargedCumulative: 0n };
      const tail = this.#tailAt(lane, cycle);
      if (tail === 'unknown') unknown.push(lane);
      if (typeof tail === 'string') {
        total += recorded.chargedCumulative;
        continue;
      }
      const t = tail.head;
      if (t.seq < recorded.seq || t.cumulative < recorded.chargedCumulative) {
        throw new ClientError('lane_behind_chain', `lane ${lane}: the chain records seq ${recorded.seq}; resync the tab`);
      }
      lanes.push({ lane, seq: t.seq, chargedCumulative: t.cumulative, lastReceiptHash: t.receiptHash });
      if (t.seq < this.#lanes.head(lane).seq) earlier.push(tail);
      total += t.cumulative;
    }
    // Guessing would pay too little or too early, and "nothing due" may be wrong: the next settle()
    // reads the seller's snapshots again.
    if (unknown.length > 0) {
      const undated = unknown.every((lane) => this.#undated.has(lane));
      throw new ClientError(
        'cycle_tail_unknown',
        undated
          ? `lanes ${unknown.join(', ')}: the seller withheld the vouchers of their receipts, so the tab knows only keyd's last receipt of each, not which were in cycle ${cycle}; settle through the current cycle (it pays from keyd's state)`
          : `lanes ${unknown.join(', ')}: the tab does not know their last receipts of cycle ${cycle}: it restarted, and the seller's snapshot of these lanes could not be read or did not verify, or keyd did not take it; resync the tab or settle again later`,
        { details: { cycle, lanes: unknown, ...(undated ? { undated: true } : {}) } },
      );
    }
    const amount = total - tab.settledTotal;
    if (lanes.length === 0 || amount <= 0n) return null;
    // settleTab pays whatever the close states above settled_total and has no cap of its own; every
    // honest call passed check_spend against the limit, so a larger amount is never owed.
    if (amount > tab.limit) {
      throw new ClientError('over_tab_limit', `the close would pay ${amount}, more than the tab's limit of ${tab.limit} above what is settled; resync the tab`, {
        details: { amount: amount.toString(), limit: tab.limit.toString() },
      });
    }

    const close: CloseVoucherV1 = { genesis: d.genesis, bureau: d.bureau, tabId: this.tabId, cycle, lanes, total, issuedAt: now };
    let closeSig: Uint8Array;
    try {
      closeSig = await d.signer.signClose(close);
    } catch (e) {
      // A keyd restored from a backup knows a lane's earlier receipts only once it is shown them
      // with their vouchers: show it the ones this close states, then ask once more.
      if (!TAIL_REFUSALS.has(codeOf(e)) || earlier.length === 0 || !(await this.#teachTails(earlier))) throw e;
      closeSig = await d.signer.signClose(close);
    }
    const ack = await this.#collectAck(close, closeSig);
    if (ack === 'resynced' && mayResync) return this.#settle(through, false);
    const ackSig = ack !== 'resynced' && ack.sig !== null ? ack.sig : null;
    const noAck = ack === 'resynced' ? 'the seller disagreed with the close again after a resync' : ack.sig === null ? ack.reason : undefined;
    if (noAck !== undefined) d.log?.('warn', 'settling without the seller ack', { tabId: this.tabId.toString(), cycle, reason: noAck });

    const parameter = encodeSettleTabParams({ close, buyerSig: closeSig, ackSig });
    const settling = { cycle, total, amount, close, closeSig, ackSig, ...(noAck === undefined ? {} : { noAck }) };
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
    return { ...s, acked: s.ackSig !== null, txHash: sent.txHash, blockHash: sent.blockHash, ...(sent.selfPaid === true ? { selfPaid: true } : {}) };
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
    const { requestKey: _, ...settling } = u;
    return this.#settled(settling, sent);
  }

  /**
   * `POST /tab/:id/close` under the control deadline: the verified ack signature, `resynced` after a
   * corrective snapshot, or no ack with the reason. Every failure after the close is sent (no answer,
   * a refusal, a malformed or oversized body, an ack or a snapshot that does not verify, a timeout)
   * is "no ack": the payment never depends on the seller's answer (spec §2.7).
   */
  async #collectAck(close: CloseVoucherV1, closeSig: Uint8Array): Promise<AckOutcome> {
    const limit = deadline(this.#d.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS, `POST ${tabPath(this.tabId, '/close')}`);
    try {
      const res = await untilAborted(
        this.#d.fetch(new URL(tabPath(this.tabId, '/close'), this.#d.origin), {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ close: toHex(encodeCloseVoucherV1(close)), sig: toHex(closeSig) }),
          redirect: 'manual',
          signal: limit.signal,
        }),
        limit.signal,
      );
      const json = await readJson(res, limit.signal);
      if (res.status === 200) {
        const { ack, sig } = parseCloseAck(json);
        // Exactly the key the contract checks the ack against (the known keys when it cannot be read).
        const key = await this.#currentSellerKey();
        verifyCloseAck(close, ack, sig, key === null ? this.#sellerKeys : [key]);
        return { sig };
      }
      const code = errorCodeOf(json)?.error;
      if (res.status === 409 && code === 'close_mismatch') {
        // The seller's last receipts of the named cycle: catch up on any lane it is ahead on, then close again.
        await this.#resyncFrom(parseLaneSnapshot(json), { aheadOnly: true });
        return 'resynced';
      }
      return { sig: null, reason: `the seller answered ${res.status}${code === undefined ? '' : ` ${code}`}` };
    } catch (e) {
      return { sig: null, reason: e instanceof ClientError ? `${e.code}: ${e.message}` : `the close failed: ${(e as Error).message}` };
    } finally {
      limit.clear();
    }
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

  /**
   * The seller keys a signature `sig` over `message` (a receipt or an ack of this tab) is checked
   * against: the key snapshotted at openTab and, read through `sellerOf` when no known key verifies
   * it, the seller's current session key while its record still belongs to the tab's seller owner
   * (waiting for a read already under way). For code that verifies this tab's receipts itself.
   */
  sellerKeysFor(sig: Uint8Array, message: Uint8Array): Promise<readonly Uint8Array[]> {
    return this.#keysFor(sig, message);
  }

  /**
   * Checks one lane of a seller's snapshot as a resync does: the seller-signed receipt (under
   * {@link sellerKeysFor}) and the buyer-signed voucher it answers. Throws `bad_receipt` when either
   * does not verify or the voucher is missing.
   */
  verifyLaneEntry(entry: LaneReceipt): Promise<{ receipt: ReceiptV1; answered: SignedVoucher }> {
    return this.#verifyEntry(entry);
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

  /**
   * Waits until no call that started before `before` (any call, when null) is in flight, for at
   * most `drainTimeoutMs`. Past it, the settlement goes on: each lane is stated at its last verified
   * receipt (keyd closes a lane whose voucher is still out at the receipt before it).
   */
  async #drain(before: bigint | null): Promise<void> {
    const busy = (): boolean => [...this.#active.values()].some((t) => before === null || t < before);
    if (!busy()) return;
    const ms = this.#d.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    let expired = false;
    let wake = (): void => undefined;
    const timer = setTimeout(() => {
      expired = true;
      wake();
    }, ms);
    try {
      while (busy()) {
        if (expired) {
          this.#d.log?.('warn', 'settling while calls that started before the cycle are still in flight', { tabId: this.tabId.toString(), waitedMs: ms });
          return;
        }
        await new Promise<void>((r) => {
          wake = r;
          this.#ended.push(r);
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Throws `host_not_allowed` unless the client may send requests to `url`: https, no credentials in
 * it, and not `localhost` or a private, link-local or loopback IP literal (all but credentials are
 * allowed with `allowPrivateHosts`, for tests and local development). Host names are not resolved.
 */
export function assertSellerUrl(url: string | URL, allowPrivateHosts: boolean, what = 'the seller'): void {
  const href = typeof url === 'string' ? url : url.href;
  try {
    assertDialable(href, allowPrivateHosts);
    // `localhost.` is `localhost`: the host is checked again without its trailing dots.
    const target = new URL(href);
    if (target.hostname.endsWith('.')) {
      target.hostname = target.hostname.replace(/\.+$/, '');
      assertDialable(target.href, allowPrivateHosts);
    }
  } catch (e) {
    throw new ClientError('host_not_allowed', `${what}: ${href}: ${(e as Error).message}`, { cause: e, details: { url: href } });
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

/** keyd's answer to a resync (its `LaneSyncResult`): the lane's seq and cumulative after it, when the signer returns them. */
function syncedAt(result: unknown): { seq: bigint; chargedCumulative: bigint } | null {
  if (result === null || typeof result !== 'object') return null;
  const { seq, chargedCumulative } = result as { seq?: unknown; chargedCumulative?: unknown };
  return typeof seq === 'bigint' && typeof chargedCumulative === 'bigint' ? { seq, chargedCumulative } : null;
}

/** The `code` of a KeydError or ClientError, or undefined. */
function codeOf(e: unknown): unknown {
  return e !== null && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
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
