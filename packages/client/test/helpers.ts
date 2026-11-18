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
  ed25519Verify,
  encodeCloseAckV1,
  encodeReceiptV1,
  type LineView,
  type ReceiptV1,
  ReceiptV1Codec,
  responseHash,
  sha256,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import { createLocalSigners, KeyFileAccountSigner, type LocalSigners, parseWalletExport } from '@opentab/keyd';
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
    sessionKey: ed25519KeyId(BUYER_PUB),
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

  async submit(transaction: string): Promise<SubmitResult> {
    this.submitted.push(transaction);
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

/** Real keyd in-process signers with the test tab registered. */
export async function signers(clock: Clock, view: TabView = tabView()): Promise<LocalSigners> {
  const s = await createLocalSigners({ bureau: BUREAU, now: clock.now, buyerSeed: BUYER_SEED, sellerSeed: SELLER_SEED });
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
  | 'in_flight';

/**
 * A seller that keeps lane heads from its own receipts and answers like tab-gate. `next` sets how
 * it misbehaves on the next request only.
 */
export class FakeSeller {
  readonly heads = new Map<number, { receipt: ReceiptV1; bytes: Uint8Array; sig: Uint8Array }>();
  /** Answers kept by commitment id: a resent voucher gets its stored answer again (the seller's replay). */
  readonly #replays = new Map<string, { body: Uint8Array; paymentResponse: string }>();
  next: Misbehaviour = 'none';
  calls = 0;
  readonly #clock: Clock;
  readonly #seed: Uint8Array;

  constructor(clock: Clock, seed: Uint8Array = SELLER_SEED) {
    this.#clock = clock;
    this.#seed = seed;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const mode = this.next;
    this.next = 'none';
    if (url.pathname === `/tab/${TAB_ID}/close`) return this.#close(req, mode);
    if (url.pathname === `/tab/${TAB_ID}`) return json(200, { lanes: this.#snapshot() });
    return this.#call(req, url, mode);
  };

  #snapshot() {
    return [...this.heads.values()]
      .sort((a, b) => a.receipt.lane - b.receipt.lane)
      .map((h) => ({ lane: h.receipt.lane, seq: h.receipt.seq.toString(), receipt: toHex(h.bytes), sig: toHex(h.sig) }));
  }

  async #call(req: Request, url: URL, mode: Misbehaviour): Promise<Response> {
    const header = req.headers.get('PAYMENT-SIGNATURE');
    if (header === null) return json(402, { error: 'payment_required' });
    const { payload } = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { payload: { voucher: string; sig: string } };
    const voucherBytes = Buffer.from(payload.voucher, 'hex');
    const v = decodeVoucherV1(voucherBytes);
    if (!ed25519Verify(Buffer.from(payload.sig, 'hex'), voucherBytes, BUYER_PUB)) return json(402, { error: 'bad_signature' });
    const replay = this.#replays.get(toHex(sha256(voucherBytes)));
    if (replay !== undefined) {
      return new Response(replay.body, {
        status: 200,
        headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': replay.paymentResponse },
      });
    }
    if (mode === 'refuse_403') return json(403, { error: 'past_due' });
    if (mode === 'lose_state') {
      // The seller's snapshot is behind what the buyer thinks: it lost the lane's last receipt.
      const head = this.heads.get(v.lane);
      if (head !== undefined && head.receipt.seq > 1n) this.heads.set(v.lane, this.#rollback(head.receipt));
    }
    const head = this.heads.get(v.lane);
    const expected = head === undefined ? { seq: 1n, acked: 0n } : { seq: head.receipt.seq + 1n, acked: head.receipt.chargedCumulative };
    if (v.seq !== expected.seq || v.ackedCumulative !== expected.acked) {
      return json(402, { error: 'lane_out_of_sync', lanes: this.#snapshot() });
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
    if (mode === 'none' || mode === 'drop_response' || mode === 'in_flight') this.heads.set(v.lane, { receipt, bytes, sig });
    if (mode === 'drop_response') throw new TypeError('fetch failed: the answer was lost');
    const response = { commitmentId: toHex(sha256(voucherBytes)), charged: charged.toString(), receipt: toHex(bytes), sig: toHex(sig) };
    if (mode === 'in_flight') {
      this.#replays.set(response.commitmentId, { body, paymentResponse: Buffer.from(JSON.stringify(response)).toString('base64') });
      return json(409, { error: 'voucher_in_flight', message: 'this voucher is being served; retry shortly' });
    }
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json', 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(response)).toString('base64') },
    });
  }

  /** A receipt one seq behind `r` (the seller "lost" its last receipt); it reissues receipt seq-1. */
  #rollback(r: ReceiptV1): { receipt: ReceiptV1; bytes: Uint8Array; sig: Uint8Array } {
    const prev: ReceiptV1 = { ...r, seq: r.seq - 1n, chargedCumulative: r.chargedCumulative - r.charged };
    return { receipt: prev, bytes: encodeReceiptV1(prev), sig: ReceiptV1Codec.sign(prev, this.#seed) };
  }

  async #close(req: Request, mode: Misbehaviour): Promise<Response> {
    if (mode === 'close_down') throw new TypeError('fetch failed');
    if (mode === 'close_mismatch') return json(409, { error: 'close_mismatch', cycle: 0, lanes: this.#snapshot(), mismatches: [] });
    const body = (await req.json()) as { close: string; sig: string };
    const close = decodeCloseVoucherV1(Buffer.from(body.close, 'hex'));
    const ack = closeAckFor(close);
    const sig = CloseAckV1Codec.sign(mode === 'bad_ack' ? { ...ack, cycle: ack.cycle + 1 } : ack, this.#seed);
    return json(200, { ack: toHex(encodeCloseAckV1(ack)), sig: toHex(sig) });
  }
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
