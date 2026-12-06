/**
 * Test fixtures. Every key here is TEST-ONLY: derived from a fixed public label, so anyone can
 * recompute it. Never use these keys for anything real.
 *
 * {@link FakeSeller} answers tab calls the way spec §4 describes (vouchers in, receipts out, close
 * acks, corrective snapshots) and can be told to misbehave.
 */
import { AccountAddress } from '@concordium/web-sdk';
import {
  closeAckFor,
  CloseAckV1Codec,
  contractAddress,
  type ContractAddress,
  decodeCloseVoucherV1,
  decodeVoucherV1,
  ed25519KeyId,
  ed25519PublicKey,
  encodeCloseAckV1,
  encodeReceiptV1,
  type ExternalKeyId,
  keccak256,
  type LineView,
  type ReceiptV1,
  ReceiptV1Codec,
  responseHash,
  secp256k1KeyId,
  secp256k1PublicKey,
  sha256,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
  verifySessionSignature,
} from '@opentab/codec';
import { createLocalSigners, KeyFileAccountSigner, type LocalSigners, type LocalSignersOptions, parseTabAuthHeader, parseWalletExport, TAB_AUTH_HEADER } from '@opentab/keyd';
import type { ClientChain, FacilitatorInfo, FacilitatorPort, RedeemResult, SubmitResult } from '../src/index.js';
import { ClientError } from '../src/index.js';

export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab client TEST-ONLY seed: ${label}`));
}

export const GENESIS = testnetGenesis();
export const BUREAU: ContractAddress = contractAddress(4242n, 0n);
export const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const ORIGIN = 'https://seller.example';
export const TAB_ID = 9n;
export const LINE_ID = 3n;
export const T0 = Date.UTC(2026, 10, 18, 12);
export const CYCLE_MS = 600_000n;
export const PRICE = 1_000n;
export const BUYER_SEED = testSeed('buyer session key');
export const SELLER_SEED = testSeed('seller session key');
export const OTHER_SEED = testSeed('someone else');
export const BUYER_PUB = ed25519PublicKey(BUYER_SEED);
export const SELLER_PUB = ed25519PublicKey(SELLER_SEED);
/** The line's ed25519 session key id (the default buyer key). */
export const BUYER_KEY = ed25519KeyId(BUYER_PUB);
/**
 * The TEST-ONLY EVM buyer session key of spec §2a and spec/vectors (`evm`):
 * keccak256("opentab TEST-ONLY seed: evm session key"). Never funded or bound.
 */
export const EVM_SECRET = keccak256(utf8('opentab TEST-ONLY seed: evm session key'));
export const EVM_PUB = secp256k1PublicKey(EVM_SECRET);
/** Its key id: `eip155:84532` / `secp256k1-compressed` / 33 bytes. */
export const EVM_KEY = secp256k1KeyId(EVM_PUB);
/** keyd options for a secp256k1 (EVM) buyer key, for {@link signers}. */
export const EVM_BUYER = Object.freeze({ buyerSeed: EVM_SECRET, buyerKeyType: 'secp256k1' as const });

export class Clock {
  ms = T0;
  readonly now = (): number => this.ms;
}

/** A TEST-ONLY single-key wallet. */
export function testWallet(label: string): KeyFileAccountSigner {
  const seed = testSeed(`wallet ${label}`);
  const raw = sha256(utf8(`opentab client TEST-ONLY address: ${label}`));
  const copy = new Uint8Array(32);
  copy.set(raw);
  const address = AccountAddress.fromBuffer(copy.buffer).address;
  return new KeyFileAccountSigner(
    parseWalletExport({
      type: 'concordium-browser-wallet-account',
      v: 0,
      environment: 'testnet',
      value: {
        accountKeys: { keys: { 0: { keys: { 0: { signKey: toHex(seed), verifyKey: toHex(ed25519PublicKey(seed)) } }, threshold: 1 } }, threshold: 1 },
        address,
        credentials: { 0: 'aa' },
      },
    }),
  );
}

export const SPONSOR = testWallet('sponsor');

export function tabView(over: Partial<TabView> = {}): TabView {
  return {
    lineId: LINE_ID,
    sellerToken: 77n,
    sellerOwner: new Uint8Array(32).fill(1),
    sellerWallet: new Uint8Array(32).fill(2),
    sellerKey: SELLER_PUB,
    limit: 10_000_000n,
    cycleMs: CYCLE_MS,
    graceMs: 60_000n,
    settleWindowMs: 60_000n,
    maxLanes: 4,
    openedAt: BigInt(T0 - 1_000),
    lanes: Array.from({ length: 4 }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: new Uint8Array(32),
    ...over,
  };
}

export function lineView(over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: 5n,
    owner: new Uint8Array(32).fill(3),
    buyerWallet: null,
    sessionKey: BUYER_KEY,
    tier: 0,
    standingKey: { kind: 'account', account: new Uint8Array(32).fill(3) },
    lineLimit: 100_000_000n,
    perSellerMax: 50_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(T0 + 86_400_000),
    openTotal: 10_000_000n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [TAB_ID],
    termsHash: new Uint8Array(32),
    openedAt: BigInt(T0 - 3_600_000),
    ...over,
  };
}

/** A chain that holds one tab and its line, and counts dry runs. */
export class FakeChain implements ClientChain {
  tab: TabView = tabView();
  line: LineView = lineView();
  nonce = 5n;
  dryRuns = 0;
  rejectDryRun = false;

  async tabOf(tabId: bigint): Promise<TabView | null> {
    return tabId === TAB_ID ? this.tab : null;
  }

  async lineOf(lineId: bigint): Promise<LineView | null> {
    return lineId === LINE_ID ? this.line : null;
  }

  async nextNonce(): Promise<bigint> {
    return this.nonce;
  }

  async dryRun(): Promise<bigint> {
    this.dryRuns++;
    if (this.rejectDryRun) throw new ClientError('dry_run_failed', 'rejected');
    return 3_000n;
  }
}

/** A facilitator that applies a redeemed settlement to the fake chain. */
export class FakeFacilitator implements FacilitatorPort {
  readonly redeemed: { tabId: bigint; transaction: string }[] = [];
  readonly submitted: string[] = [];
  /** Errors to throw on the next redeem calls, in order. */
  readonly failures: ClientError[] = [];
  bureau: ContractAddress = BUREAU;
  onRedeem: (transaction: string) => bigint = () => 0n;
  /** Called before a scripted failure is thrown (a test moves the chain on here). */
  onFailure: (e: ClientError) => void = () => {};

  async supported(): Promise<FacilitatorInfo> {
    return { sponsor: SPONSOR.address, relay: SPONSOR.address, bureau: this.bureau, network: NETWORK };
  }

  /** Errors to throw on the next submit calls, in order. */
  readonly submitFailures: ClientError[] = [];
  /** Called with every submitted transaction, before a scripted failure (a test lands it on the fake chain here). */
  onSubmit: (transaction: string) => void = () => {};

  async submit(transaction: string): Promise<SubmitResult> {
    this.submitted.push(transaction);
    this.onSubmit(transaction);
    const failure = this.submitFailures.shift();
    if (failure !== undefined) throw failure;
    return { txHash: 'a'.repeat(64), blockHash: 'b'.repeat(64) };
  }

  async redeem(tabId: bigint, transaction: string): Promise<RedeemResult> {
    this.redeemed.push({ tabId, transaction });
    const failure = this.failures.shift();
    if (failure !== undefined) {
      this.onFailure(failure);
      throw failure;
    }
    return { txHash: 'c'.repeat(64), blockHash: 'd'.repeat(64), amount: this.onRedeem(transaction) };
  }
}

/** Real keyd in-process signers with the test tab registered (`over`: a state store to back up and restore, ...). */
export async function signers(clock: Clock, view: TabView = tabView(), over: Partial<LocalSignersOptions> = {}): Promise<LocalSigners> {
  const s = await createLocalSigners({ bureau: BUREAU, now: clock.now, buyerSeed: BUYER_SEED, sellerSeed: SELLER_SEED, ...over });
  s.tabs.set({ tabId: TAB_ID, maxLanes: view.maxLanes, openedAt: view.openedAt, cycleMs: view.cycleMs, sellerKeys: [SELLER_PUB] });
  return s;
}

export type Misbehaviour =
  | 'none'
  | 'bad_receipt_sig'
  | 'wrong_body_hash'
  | 'overcharge'
  | 'refuse_403'
  | 'lose_state'
  | 'drop_response'
  | 'close_mismatch'
  | 'bad_ack'
  | 'close_down'
  /** The call is served and receipted, but this answer is `409 voucher_in_flight`; a resend of the same voucher replays it. */
  | 'in_flight'
  /** The voucher is refused before it reaches the books: `503 chain_unavailable`. */
  | 'refuse_503'
  /** The call is served and receipted, but the answer is lost behind a `503` from in front of the seller. */
  | 'served_then_503'
  /** The voucher is claimed and never answered: `409 voucher_in_flight` until a different voucher closes it as stale. */
  | 'stale'
  /** The call is served and receipted, but the body stream breaks halfway (a connection reset). */
  | 'reset_mid_body'
  /** The call is served and receipted, but the body arrives one byte per 10 ms, forever. */
  | 'trickle_body'
  /** A corrective `402 lane_out_of_sync` whose snapshot does not parse. */
  | 'bad_corrective'
  /** A corrective `402 lane_out_of_sync` before serving, whose snapshot receipts are not signed by the seller key. */
  | 'corrective_bad_sig'
  /** A first send answered as a replay whose response the seller did not keep: `409 response_not_retained` with a receipt. */
  | 'not_retained_first'
  /** The call is served and receipted and the answer is lost; a resend of the same voucher gets `409 response_not_retained` with the receipt. */
  | 'lost_not_retained'
  /** The close is answered 200 with an ack and signature that are not hex. */
  | 'junk_ack'
  /** The close is answered 200 with a body that is not JSON. */
  | 'close_not_json'
  /** The close is answered 200 with a body over the 64 KiB control limit. */
  | 'close_oversize'
  /** The close is answered 200, and its body arrives one byte per second, forever. */
  | 'close_trickle'
  /** `GET /tab/:id` answers with lane 0's receipt signature corrupted. */
  | 'snapshot_bad_lane0'
  /** The close is answered `409 close_mismatch` with a snapshot whose receipts are not signed by the seller key. */
  | 'close_mismatch_unsigned'
  /** `GET /tab/:id` answers one byte per 10 ms, forever. */
  | 'status_trickle';

/** A body that sends one space every `ms` (by `setTimeout`) and never ends. */
export function trickle(ms: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull: async (c) => {
      await new Promise((r) => setTimeout(r, ms));
      c.enqueue(Uint8Array.of(0x20));
    },
  });
}

/** A chain port that can also send the buyer's self-paid transactions (`sendSelfPaid`). */
export class SelfPayChain extends FakeChain {
  /** The transactions sent self-paid (hex of AccountTransactionV0.serialize). */
  readonly selfPaid: string[] = [];
  /** Called with each one; throw to make the send fail. */
  onSelfPaid: (hex: string) => void = () => {};

  async sendSelfPaid(transactionHex: string): Promise<SubmitResult> {
    this.selfPaid.push(transactionHex);
    this.onSelfPaid(transactionHex);
    this.nonce += 1n;
    return { txHash: 'e'.repeat(64), blockHash: 'f'.repeat(64) };
  }
}

/**
 * A seller that keeps lane heads from its own receipts and answers like tab-gate. `next` sets how
 * it misbehaves on the next request only.
 */
interface Served {
  receipt: ReceiptV1;
  bytes: Uint8Array;
  sig: Uint8Array;
  /** The voucher it answers and the buyer's signature. */
  voucher?: Uint8Array;
  voucherSig?: Uint8Array;
}

export class FakeSeller {
  readonly heads = new Map<number, Served>();
  /** Every receipt per lane, in seq order (for close matching by voucher time). */
  readonly history = new Map<number, Served[]>();
  /** Calls claimed and never answered, per lane. */
  readonly stale = new Map<number, { voucherBytes: Uint8Array; voucherSig: Uint8Array; seq: bigint; acked: bigint }>();
  /** The tab's cycle clock (default: tabView()). */
  openedAt = tabView().openedAt;
  cycleMs = tabView().cycleMs;
  /** Close requests seen. */
  closes = 0;
  /** Authenticated GET /tab/:id answered. */
  statusReads = 0;
  /** Whether `GET /tab/:id?cycle=n` answers the snapshot as of the end of cycle n (a seller before it ignores the query). */
  servesCycleSnapshots = true;
  /** `GET /tab/:id?cycle=n` answered. */
  cycleReads = 0;
  /** Answers kept by commitment id: a resent voucher gets its stored answer again (the seller's replay). */
  readonly #replays = new Map<string, { body: Uint8Array; paymentResponse: string }>();
  /** Receipts kept without their response, by commitment id: a resent voucher gets `409 response_not_retained`. */
  readonly #notRetained = new Map<string, string>();
  next: Misbehaviour = 'none';
  calls = 0;
  /** The line's pinned buyer session key: vouchers and status requests verify under it, in its scheme. */
  readonly buyerKey: ExternalKeyId;
  readonly #clock: Clock;
  readonly #seed: Uint8Array;

  constructor(clock: Clock, seed: Uint8Array = SELLER_SEED, buyerKey: ExternalKeyId = BUYER_KEY) {
    this.#clock = clock;
    this.#seed = seed;
    this.buyerKey = buyerKey;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const mode = this.next;
    this.next = 'none';
    if (url.pathname === `/tab/${TAB_ID}/close`) return this.#close(req, mode);
    if (url.pathname === `/tab/${TAB_ID}`) {
      // Only the tab's buyer may read it: a fresh TabStatusRequestV1 signed by the line key.
      const auth = parseTabAuthHeader(req.headers.get(TAB_AUTH_HEADER));
      const fresh = auth !== null && auth.request.tabId === TAB_ID && Math.abs(Number(auth.request.issuedAt) - this.#clock.now()) <= 60_000;
      if (auth === null || !fresh || !verifySessionSignature(this.buyerKey, auth.sig, auth.bytes)) return json(401, { error: 'unauthorized' });
      this.statusReads++;
      if (mode === 'status_trickle') return new Response(trickle(10), { status: 200, headers: { 'content-type': 'application/json' } });
      // `?cycle=n`: the lanes as of the end of cycle n (packages/seller's tabStatusHandler), unless this seller predates it.
      const cycle = url.searchParams.get('cycle');
      if (cycle !== null && this.servesCycleSnapshots) {
        this.cycleReads++;
        return json(200, { cycle, lanes: this.#snapshot(this.tails(Number(cycle))) });
      }
      const lanes = this.#snapshot();
      if (mode === 'snapshot_bad_lane0') {
        return json(200, { lanes: lanes.map((l) => (l.lane === 0 ? { ...l, sig: toHex(ReceiptV1Codec.sign(this.heads.get(0)!.receipt, OTHER_SEED)) } : l)) });
      }
      return json(200, { lanes });
    }
    return this.#call(req, url, mode);
  };

  #snapshot(heads: Iterable<Served> = this.heads.values()) {
    return [...heads]
      .sort((a, b) => a.receipt.lane - b.receipt.lane)
      .map((h) => ({
        lane: h.receipt.lane,
        seq: h.receipt.seq.toString(),
        receipt: toHex(h.bytes),
        sig: toHex(h.sig),
        ...(h.voucher === undefined || h.voucherSig === undefined ? {} : { voucher: toHex(h.voucher), voucherSig: toHex(h.voucherSig) }),
      }));
  }

  #record(served: Served): void {
    this.heads.set(served.receipt.lane, served);
    this.history.set(served.receipt.lane, [...(this.history.get(served.receipt.lane) ?? []), served]);
  }

  /** The last receipt per lane whose voucher was issued before the end of `cycle` (spec §4, by voucher time). */
  tails(cycle: number): Served[] {
    const end = this.openedAt + BigInt(cycle + 1) * this.cycleMs;
    const out: Served[] = [];
    for (const list of this.history.values()) {
      const tail = list.filter((h) => h.voucher !== undefined && decodeVoucherV1(h.voucher).issuedAt < end).at(-1);
      if (tail !== undefined) out.push(tail);
    }
    return out;
  }

  async #call(req: Request, url: URL, mode: Misbehaviour): Promise<Response> {
    const header = req.headers.get('PAYMENT-SIGNATURE');
    if (header === null) return json(402, { error: 'payment_required' });
    const { payload } = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { payload: { voucher: string; sig: string } };
    const voucherBytes = Buffer.from(payload.voucher, 'hex');
    const v = decodeVoucherV1(voucherBytes);
    if (!verifySessionSignature(this.buyerKey, Buffer.from(payload.sig, 'hex'), voucherBytes)) return json(402, { error: 'bad_signature' });
    const replay = this.#replays.get(toHex(sha256(voucherBytes)));
    if (replay !== undefined) {
      return new Response(replay.body, {
        status: 200,
        headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': replay.paymentResponse },
      });
    }
    const unkept = this.#notRetained.get(toHex(sha256(voucherBytes)));
    if (unkept !== undefined) return notRetained(unkept);
    if (mode === 'refuse_403') return json(403, { error: 'past_due' });
    if (mode === 'refuse_503') return json(503, { error: 'chain_unavailable', message: 'the bureau could not be read' });
    const voucherSig = Buffer.from(payload.sig, 'hex');
    const pending = this.stale.get(v.lane);
    if (pending !== undefined) {
      if (toHex(pending.voucherBytes) === toHex(voucherBytes)) return json(409, { error: 'voucher_in_flight', message: 'still serving' });
      // Another voucher on the lane: the stale call is closed with a zero-charge receipt (seller #abandon).
      this.stale.delete(v.lane);
      const pv = decodeVoucherV1(pending.voucherBytes);
      const zero: ReceiptV1 = {
        genesis: pv.genesis,
        bureau: pv.bureau,
        tabId: pv.tabId,
        lane: pv.lane,
        seq: pv.seq,
        voucherHash: sha256(pending.voucherBytes),
        responseHash: responseHash(new Uint8Array()),
        charged: 0n,
        chargedCumulative: pv.ackedCumulative,
        issuedAt: BigInt(this.#clock.now()),
      };
      this.#record({ receipt: zero, bytes: encodeReceiptV1(zero), sig: ReceiptV1Codec.sign(zero, this.#seed), voucher: pending.voucherBytes, voucherSig: pending.voucherSig });
    }
    if (mode === 'lose_state') {
      // The seller's snapshot is behind what the buyer thinks: it lost the lane's last receipt.
      const head = this.heads.get(v.lane);
      if (head !== undefined && head.receipt.seq > 1n) this.heads.set(v.lane, this.#rollback(head.receipt));
    }
    const head = this.heads.get(v.lane);
    const expected = head === undefined ? { seq: 1n, acked: 0n } : { seq: head.receipt.seq + 1n, acked: head.receipt.chargedCumulative };
    if (mode === 'bad_corrective') return json(402, { error: 'lane_out_of_sync', lanes: [{ lane: 'zero', receipt: 'not hex' }] });
    if (mode === 'corrective_bad_sig') {
      const lanes = this.#snapshot().map((l) => ({ ...l, sig: toHex(ReceiptV1Codec.sign(this.heads.get(l.lane)!.receipt, OTHER_SEED)) }));
      return json(402, { error: 'lane_out_of_sync', lanes });
    }
    if (v.seq !== expected.seq || v.ackedCumulative !== expected.acked) {
      return json(402, { error: 'lane_out_of_sync', lanes: this.#snapshot() });
    }
    if (mode === 'stale') {
      this.stale.set(v.lane, { voucherBytes, voucherSig, seq: v.seq, acked: v.ackedCumulative });
      return json(409, { error: 'voucher_in_flight', message: 'still serving' });
    }
    this.calls++;
    const body = utf8(JSON.stringify({ path: url.pathname + url.search, n: this.calls }));
    const charged = mode === 'overcharge' ? v.maxPrice + 1n : PRICE;
    const receipt: ReceiptV1 = {
      genesis: v.genesis,
      bureau: v.bureau,
      tabId: v.tabId,
      lane: v.lane,
      seq: v.seq,
      voucherHash: sha256(voucherBytes),
      responseHash: responseHash(mode === 'wrong_body_hash' ? utf8('other') : body),
      charged,
      chargedCumulative: v.ackedCumulative + charged,
      issuedAt: BigInt(this.#clock.now()),
    };
    const bytes = encodeReceiptV1(receipt);
    const sig = ReceiptV1Codec.sign(receipt, mode === 'bad_receipt_sig' ? OTHER_SEED : this.#seed);
    const served: readonly Misbehaviour[] = [
      'none',
      'drop_response',
      'in_flight',
      'served_then_503',
      'reset_mid_body',
      'trickle_body',
      'not_retained_first',
      'lost_not_retained',
    ];
    if (served.includes(mode)) this.#record({ receipt, bytes, sig, voucher: voucherBytes, voucherSig });
    if (mode === 'drop_response') throw new TypeError('fetch failed: the answer was lost');
    if (mode === 'served_then_503') return json(503, { error: 'service_unavailable', message: 'upstream proxy error' });
    const response = { commitmentId: toHex(sha256(voucherBytes)), charged: charged.toString(), receipt: toHex(bytes), sig: toHex(sig) };
    const paymentResponse = Buffer.from(JSON.stringify(response)).toString('base64');
    if (mode === 'not_retained_first') return notRetained(paymentResponse);
    if (mode === 'lost_not_retained') {
      this.#notRetained.set(response.commitmentId, paymentResponse);
      throw new TypeError('fetch failed: the answer was lost');
    }
    if (mode === 'reset_mid_body' || mode === 'trickle_body') {
      const stream =
        mode === 'trickle_body'
          ? trickle(10)
          : new ReadableStream<Uint8Array>({
              pull: (c) => {
                c.enqueue(body.slice(0, 4));
                c.error(new TypeError('terminated: other side closed'));
              },
            });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': paymentResponse } });
    }
    if (mode === 'in_flight') {
      this.#replays.set(response.commitmentId, { body, paymentResponse });
      return json(409, { error: 'voucher_in_flight', message: 'this voucher is being served; retry shortly' });
    }
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': paymentResponse },
    });
  }

  /** A receipt one seq behind `r` (the seller "lost" its last receipt); it reissues receipt seq-1. */
  #rollback(r: ReceiptV1): { receipt: ReceiptV1; bytes: Uint8Array; sig: Uint8Array } {
    const prev: ReceiptV1 = { ...r, seq: r.seq - 1n, chargedCumulative: r.chargedCumulative - r.charged };
    return { receipt: prev, bytes: encodeReceiptV1(prev), sig: ReceiptV1Codec.sign(prev, this.#seed) };
  }

  async #close(req: Request, mode: Misbehaviour): Promise<Response> {
    this.closes++;
    if (mode === 'close_down') throw new TypeError('fetch failed');
    if (mode === 'close_mismatch') return json(409, { error: 'close_mismatch', cycle: 0, lanes: this.#snapshot(), mismatches: [] });
    if (mode === 'close_mismatch_unsigned') {
      const lanes = this.#snapshot().map((l) => ({ ...l, sig: toHex(ReceiptV1Codec.sign(this.heads.get(l.lane)!.receipt, OTHER_SEED)) }));
      return json(409, { error: 'close_mismatch', cycle: 0, lanes, mismatches: [] });
    }
    if (mode === 'junk_ack') return json(200, { ack: 'not an ack', sig: 'zz' });
    if (mode === 'close_not_json') return new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    if (mode === 'close_oversize') return json(200, { ack: '00', sig: '00', pad: 'x'.repeat(70_000) });
    if (mode === 'close_trickle') return new Response(trickle(1_000), { status: 200, headers: { 'content-type': 'application/json' } });
    const body = (await req.json()) as { close: string; sig: string };
    const closeBytes = Buffer.from(body.close, 'hex');
    const close = decodeCloseVoucherV1(closeBytes);
    if (!verifySessionSignature(this.buyerKey, Buffer.from(body.sig, 'hex'), closeBytes)) {
      return json(400, { error: 'bad_signature', message: "the close is not signed by the line's session key" });
    }
    // Ack only a close stating exactly the last receipt of each lane of the named cycle (by voucher time).
    const tails = this.tails(close.cycle);
    const stated = new Map(close.lanes.map((l) => [l.lane, l]));
    const matches =
      tails.length === stated.size &&
      tails.every((t) => {
        const l = stated.get(t.receipt.lane);
        return l !== undefined && l.seq === t.receipt.seq && toHex(l.lastReceiptHash) === toHex(sha256(t.bytes));
      });
    if (!matches) return json(409, { error: 'close_mismatch', cycle: close.cycle, lanes: this.#snapshot(tails), mismatches: [] });
    const ack = closeAckFor(close);
    const sig = CloseAckV1Codec.sign(mode === 'bad_ack' ? { ...ack, cycle: ack.cycle + 1 } : ack, this.#seed);
    return json(200, { ack: toHex(encodeCloseAckV1(ack)), sig: toHex(sig) });
  }
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A replay whose response the seller did not keep: `409 response_not_retained` carrying the original receipt. */
function notRetained(paymentResponse: string): Response {
  return new Response(JSON.stringify({ error: 'response_not_retained', message: 'the response of this call is no longer kept' }), {
    status: 409,
    headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': paymentResponse },
  });
}
