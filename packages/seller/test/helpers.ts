/**
 * Test fixtures. Every key here is TEST-ONLY: derived from a fixed public label, so anyone can
 * recompute it. Never use these keys for anything real.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CloseAckV1,
  CloseAckV1Codec,
  type CloseVoucherV1,
  CloseVoucherV1Codec,
  type ContractAddress,
  contractAddress,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeVoucherV1,
  type ExternalKeyId,
  fromHex,
  type HandshakeAccept,
  type LaneState,
  type LineView,
  noGo,
  type ReceiptV1,
  ReceiptV1Codec,
  receiptHash,
  type ReportV1,
  ReportV1Codec,
  requestHash,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  type SellerView,
  sha256,
  signAccept,
  type SpendDecision,
  type SpendNoGoReason,
  type TabAgreementV1,
  TabAgreementV1Codec,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import {
  type BureauPort,
  type Clock,
  type SellerConfig,
  type SellerConfigInput,
  SellerEngine,
  type SellerSigner,
  sellerConfig,
  SpendGate,
  SqliteSellerStore,
  type TabPayment,
} from '../src/index.js';

export function testSeed(label: string): Uint8Array {
  return sha256(utf8(`opentab test-only seed: ${label}`));
}

export const GENESIS = testnetGenesis();
export const BUREAU: ContractAddress = contractAddress(4242n, 0n);
export const SELLER_TOKEN = 77n;
export const BUYER_TOKEN = 101n;
export const SELLER_SEED = testSeed('seller session key');
export const BUYER_SEED = testSeed('buyer session key');
export const OTHER_SEED = testSeed('someone else');
export const SELLER_PUB = ed25519PublicKey(SELLER_SEED);
export const BUYER_PUB = ed25519PublicKey(BUYER_SEED);
export const BUYER_KEY = ed25519KeyId(BUYER_PUB);

/** A buyer session key: the key id a line pins and how it signs the exact bytes of a message (spec §2.0). */
export interface TestSessionKey {
  readonly keyId: ExternalKeyId;
  sign(message: Uint8Array): Uint8Array;
}

/** An ed25519 `ccdtab:session-v1` session key over a TEST-ONLY seed. */
export function ed25519SessionKey(seed: Uint8Array): TestSessionKey {
  return { keyId: ed25519KeyId(ed25519PublicKey(seed)), sign: (m) => ed25519Sign(m, seed) };
}

/** An EVM session key (`eip155:84532`, `secp256k1-compressed`): EIP-191 personal_sign, 64-byte r‖s, low S. */
export function evmSessionKey(secret: Uint8Array, namespace = 'eip155:84532'): TestSessionKey {
  return { keyId: secp256k1KeyId(secp256k1PublicKey(secret), namespace), sign: (m) => secp256k1SignEip191(m, secret) };
}

/** The TEST-ONLY EVM session secret of spec/vectors (every buyer-signed case's `evm.secret`). */
export const EVM_SECRET = fromHex(
  (JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'spec', 'vectors', 'VoucherV1.json'), 'utf8')) as { evm: { secret: string } }[])[0]!.evm.secret,
  32,
);
export const BUYER_ED25519 = ed25519SessionKey(BUYER_SEED);
export const BUYER_EVM = evmSessionKey(EVM_SECRET);
export const BUYER_OWNER = sha256(utf8('test bytes: buyer owner'));
export const SELLER_OWNER = sha256(utf8('test bytes: seller owner'));
export const SELLER_WALLET = sha256(utf8('test bytes: seller wallet'));

/** Tab opening time used by every fixture. */
export const T0 = 1_800_000_000_000n;
export const HOUR = 3_600_000n;
export const CCD = 1_000_000n;

/** A SellerSigner over a TEST-ONLY seed, signing the codec preimages. */
export class SeedSellerSigner implements SellerSigner {
  readonly #seed: Uint8Array;
  readonly calls: string[] = [];
  constructor(seed: Uint8Array = SELLER_SEED) {
    this.#seed = seed;
  }
  async keyId() {
    return ed25519KeyId(ed25519PublicKey(this.#seed));
  }
  async publicKey() {
    return ed25519PublicKey(this.#seed);
  }
  async signAccept(accept: HandshakeAccept) {
    return signAccept(accept, this.#seed);
  }
  async signAgreement(agreement: TabAgreementV1) {
    return TabAgreementV1Codec.sign(agreement, this.#seed);
  }
  async signReceipt(receipt: ReceiptV1) {
    this.calls.push('receipt');
    return ReceiptV1Codec.sign(receipt, this.#seed);
  }
  async signCloseAck(ack: CloseAckV1) {
    this.calls.push('closeAck');
    return CloseAckV1Codec.sign(ack, this.#seed);
  }
  async signReport(report: ReportV1) {
    this.calls.push('report');
    return ReportV1Codec.sign(report, this.#seed);
  }
}

export function makeTab(over: Partial<TabView> = {}): TabView {
  const maxLanes = over.maxLanes ?? 4;
  return {
    lineId: 1n,
    sellerToken: SELLER_TOKEN,
    sellerOwner: SELLER_OWNER,
    sellerWallet: SELLER_WALLET,
    sellerKey: SELLER_PUB,
    limit: 100n * CCD,
    cycleMs: HOUR,
    graceMs: 10n * 60_000n,
    settleWindowMs: 10n * 60_000n,
    maxLanes,
    openedAt: T0,
    lanes: Array.from({ length: maxLanes }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: zeroHash(),
    ...over,
  };
}

export function makeLine(over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: BUYER_TOKEN,
    owner: BUYER_OWNER,
    buyerWallet: null,
    sessionKey: BUYER_KEY,
    tier: 0,
    standingKey: { kind: 'account', account: BUYER_OWNER },
    lineLimit: 1000n * CCD,
    perSellerMax: 500n * CCD,
    maxCycleMs: 24n * HOUR,
    validUntil: T0 + 1000n * HOUR,
    openTotal: 100n * CCD,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [7n],
    termsHash: zeroHash(),
    openedAt: T0 - HOUR,
    ...over,
  };
}

/** An in-memory bureau with programmable check_spend and call counters. */
export class FakeBureau implements BureauPort {
  readonly tabs = new Map<bigint, TabView>();
  readonly lines = new Map<bigint, LineView>();
  readonly sellers = new Map<bigint, SellerView>();
  /** NoGo reason per tab (absent: the contract's rules on the stored tab). */
  readonly noGo = new Map<bigint, SpendNoGoReason>();
  readonly calls = { tabOf: 0, lineOf: 0, sellerOf: 0, checkSpend: 0 };
  readonly spendAmounts: bigint[] = [];
  failWith: Error | null = null;

  async tabOf(tabId: bigint) {
    this.calls.tabOf++;
    if (this.failWith) throw this.failWith;
    return this.tabs.get(tabId) ?? null;
  }
  async lineOf(lineId: bigint) {
    this.calls.lineOf++;
    if (this.failWith) throw this.failWith;
    return this.lines.get(lineId) ?? null;
  }
  async sellerOf(tokenId: bigint) {
    this.calls.sellerOf++;
    if (this.failWith) throw this.failWith;
    return this.sellers.get(tokenId) ?? null;
  }
  async checkSpend(tabId: bigint, amountAfter: bigint): Promise<SpendDecision> {
    this.calls.checkSpend++;
    this.spendAmounts.push(amountAfter);
    if (this.failWith) throw this.failWith;
    const tab = this.tabs.get(tabId);
    if (!tab || tab.status !== 'Active' || tab.closeRequestedAt !== null) return noGo('TabNotActive');
    const reason = this.noGo.get(tabId);
    if (reason) return noGo(reason);
    const outstanding = amountAfter > tab.settledTotal ? amountAfter - tab.settledTotal : 0n;
    return outstanding > tab.limit ? noGo('OverLimit') : { go: true };
  }
  /** Mutates a stored tab (as a settlement or report would on-chain). */
  update(tabId: bigint, over: Partial<TabView>): void {
    const t = this.tabs.get(tabId);
    if (!t) throw new Error(`no tab ${tabId}`);
    this.tabs.set(tabId, { ...t, ...over });
  }
}

export class MutableClock {
  now: bigint;
  constructor(start: bigint) {
    this.now = start;
  }
  readonly fn: Clock = () => this.now;
  advance(ms: bigint): void {
    this.now += ms;
  }
}

interface LaneMemory {
  seq: bigint;
  cumulative: bigint;
  prev: Uint8Array;
}

export interface VoucherOptions {
  lane?: number;
  maxPrice?: bigint;
  method?: string;
  path?: string;
  body?: Uint8Array | string;
  issuedAt?: bigint;
  /** Override voucher fields after the lane state is applied. */
  over?: Partial<VoucherV1>;
  /** Sign with this ed25519 seed instead of the buyer's key. */
  seed?: Uint8Array;
  /** Sign with this key instead of the buyer's. */
  key?: TestSessionKey;
}

/**
 * A minimal buyer: tracks its lanes from verified receipts and signs vouchers with a TEST-ONLY key.
 * Like keyd and @opentab/client, it dates each voucher of a lane at least 1 ms after the lane's
 * previous one (unless a test names the issued_at).
 */
export class TestBuyer {
  readonly lanes = new Map<number, LaneMemory>();
  readonly #lastIssued = new Map<number, bigint>();
  readonly tabId: bigint;
  readonly clock: MutableClock;
  readonly key: TestSessionKey;
  constructor(tabId: bigint, clock: MutableClock, key: Uint8Array | TestSessionKey = BUYER_SEED) {
    this.tabId = tabId;
    this.clock = clock;
    this.key = key instanceof Uint8Array ? ed25519SessionKey(key) : key;
  }

  #signer(seed: Uint8Array | undefined, key: TestSessionKey | undefined): TestSessionKey {
    return key ?? (seed === undefined ? this.key : ed25519SessionKey(seed));
  }

  voucher(opts: VoucherOptions = {}): { voucher: VoucherV1; payment: TabPayment } {
    const lane = opts.lane ?? 0;
    const mem = this.lanes.get(lane) ?? { seq: 0n, cumulative: 0n, prev: zeroHash() };
    const voucher: VoucherV1 = {
      genesis: GENESIS,
      bureau: BUREAU,
      tabId: this.tabId,
      lane,
      seq: mem.seq + 1n,
      ackedCumulative: mem.cumulative,
      maxPrice: opts.maxPrice ?? CCD,
      requestHash: requestHash(opts.method ?? 'GET', opts.path ?? '/data', opts.body ?? new Uint8Array()),
      prevReceiptHash: mem.prev,
      issuedAt: opts.issuedAt ?? this.#nextIssuedAt(lane),
      ...opts.over,
    };
    const last = this.#lastIssued.get(lane);
    if (last === undefined || voucher.issuedAt > last) this.#lastIssued.set(lane, voucher.issuedAt);
    const voucherBytes = encodeVoucherV1(voucher);
    const sig = this.#signer(opts.seed, opts.key).sign(voucherBytes);
    return { voucher, payment: { voucher, voucherBytes, sig } };
  }

  #nextIssuedAt(lane: number): bigint {
    const last = this.#lastIssued.get(lane);
    return last !== undefined && this.clock.now <= last ? last + 1n : this.clock.now;
  }

  /** Base64 PAYMENT-SIGNATURE header for a voucher. */
  header(payment: TabPayment, scheme = 'batch-settlement', network = 'ccd:4221332d34e1694168c2a0c0b3fd0f27'): string {
    const json = {
      x402Version: 2,
      scheme,
      network,
      payload: {
        tabId: payment.voucher.tabId.toString(),
        lane: payment.voucher.lane,
        voucher: toHex(payment.voucherBytes),
        sig: toHex(payment.sig),
      },
    };
    return Buffer.from(JSON.stringify(json)).toString('base64');
  }

  /** Accepts a receipt (verifying it against the seller key) and moves the lane on. */
  accept(receiptBytes: Uint8Array, sig: Uint8Array): ReceiptV1 {
    const r = ReceiptV1Codec.decode(receiptBytes);
    if (!ReceiptV1Codec.verify(r, sig, SELLER_PUB)) throw new Error('bad receipt signature');
    this.lanes.set(r.lane, { seq: r.seq, cumulative: r.chargedCumulative, prev: receiptHash(r) });
    return r;
  }

  /** A signed close stating the given lanes (by the buyer's key, or an ed25519 `seed` or another `key`). */
  close(cycle: number, lanes: LaneState[], total: bigint, issuedAt: bigint, seed?: Uint8Array | TestSessionKey): { close: CloseVoucherV1; bytes: Uint8Array; sig: Uint8Array } {
    const close: CloseVoucherV1 = { genesis: GENESIS, bureau: BUREAU, tabId: this.tabId, cycle, lanes, total, issuedAt };
    const bytes = CloseVoucherV1Codec.encode(close);
    const signer = seed instanceof Uint8Array ? ed25519SessionKey(seed) : (seed ?? this.key);
    return { close, bytes, sig: signer.sign(bytes) };
  }

  /** The close a buyer derives from its own lane memory. */
  closeFromMemory(cycle: number, issuedAt: bigint): { close: CloseVoucherV1; bytes: Uint8Array; sig: Uint8Array } {
    const lanes = [...this.lanes.entries()]
      .sort(([a], [b]) => a - b)
      .map(([lane, m]) => ({ lane, seq: m.seq, chargedCumulative: m.cumulative, lastReceiptHash: m.prev }));
    return this.close(cycle, lanes, lanes.reduce((s, l) => s + l.chargedCumulative, 0n), issuedAt);
  }
}

export interface Fixture {
  config: SellerConfig;
  bureau: FakeBureau;
  gate: SpendGate;
  store: SqliteSellerStore;
  signer: SeedSellerSigner;
  engine: SellerEngine;
  clock: MutableClock;
  buyer: TestBuyer;
  tabId: bigint;
}

export const TAB_ID = 7n;

export function setup(
  opts: {
    tab?: Partial<TabView>;
    line?: Partial<LineView>;
    now?: bigint;
    config?: Omit<SellerConfigInput, 'genesis' | 'bureau' | 'sellerToken'>;
    /** The buyer's session key: the line pins its key id and the buyer signs with it. Default: the ed25519 BUYER_SEED. */
    buyerKey?: TestSessionKey;
  } = {},
): Fixture {
  const config = sellerConfig({ genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN, ...opts.config });
  const bureau = new FakeBureau();
  const buyerKey = opts.buyerKey ?? BUYER_ED25519;
  bureau.tabs.set(TAB_ID, makeTab(opts.tab));
  bureau.lines.set(1n, makeLine({ sessionKey: buyerKey.keyId, ...opts.line }));
  const clock = new MutableClock(opts.now ?? T0 + 1000n);
  const gate = new SpendGate(bureau, { now: () => Number(clock.now) });
  const store = new SqliteSellerStore(':memory:');
  const signer = new SeedSellerSigner();
  const engine = new SellerEngine({ config, gate, store, signer, clock: clock.fn });
  return { config, bureau, gate, store, signer, engine, clock, buyer: new TestBuyer(TAB_ID, clock, buyerKey), tabId: TAB_ID };
}

/** Serves one call through the engine (no HTTP): begin, complete with `charge`, and let the buyer accept the receipt. */
export async function serve(
  f: Fixture,
  opts: VoucherOptions & { price?: bigint; charge?: bigint; body?: Uint8Array | string } = {},
): Promise<ReceiptV1> {
  const { payment } = f.buyer.voucher(opts);
  const body = typeof opts.body === 'string' ? utf8(opts.body) : (opts.body ?? new Uint8Array());
  const begun = await f.engine.begin(payment, { method: opts.method ?? 'GET', pathAndQuery: opts.path ?? '/data', body }, opts.price ?? CCD);
  if (begun.kind !== 'serve') throw new Error('expected a call to serve');
  const done = await f.engine.complete(begun.ticket, {
    charge: opts.charge ?? opts.price ?? CCD,
    response: { status: 200, contentType: 'application/json', body: utf8('{"ok":true}') },
    retain: true,
  });
  return f.buyer.accept(done.receipt.bytes, done.receipt.sig);
}
