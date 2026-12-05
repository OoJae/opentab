/**
 * Calling continuously across cycle boundaries, and lanes that recover:
 * - `settle()` names the previous cycle and states each lane at its last receipt of that cycle (by
 *   voucher issued_at), so calls go on in the current cycle (keyd's closed-cycle rule never bites);
 * - it does not hold new calls while it settles a finished cycle;
 * - `settle({ through: 'current' })` closes everything (vouchers are then refused until the next cycle);
 * - a lane refused before its first receipt is not blocked: the next call signs seq 1 again;
 * - a re-signed seq 1 whose first voucher was served after all, and a stale call the seller closed
 *   with a zero-charge receipt, resync and go on without a second charge;
 * - a restarted buyer settles the previous cycle from the seller's snapshot as of its end, and a
 *   buyer whose keyd was restored from a backup resyncs only from receipts that fit their vouchers.
 */
import { AccountTransactionType, AccountTransactionV1, Parameter } from '@concordium/web-sdk';
import { decodeSettleTabParams, decodeVoucherV1, encodeReceiptV1, type ReceiptV1, ReceiptV1Codec, type SettleTabParams, VoucherV1Codec } from '@opentab/codec';
import { KeydError, type LocalSigners, MemoryStateStore } from '@opentab/keyd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientError, SponsoredSender, Tab, type TabDeps, type TabSigner } from '../src/index.js';
import {
  BUREAU,
  Clock,
  CYCLE_MS,
  FakeChain,
  FakeFacilitator,
  FakeSeller,
  GENESIS,
  NETWORK,
  ORIGIN,
  OTHER_SEED,
  PRICE,
  SELLER_SEED,
  signers,
  TAB_ID,
  testWallet,
} from './helpers.js';

const WALLET = testWallet('buyer wallet');

let clock: Clock;
let s: LocalSigners;
let chain: FakeChain;
let facilitator: FakeFacilitator;
let seller: FakeSeller;
let tab: Tab;

function decodeRedeem(hex: string): { params: SettleTabParams; amount: bigint } {
  const tx = AccountTransactionV1.deserialize(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
  if (tx.payload.type !== AccountTransactionType.Update) throw new Error('not an update');
  return { params: decodeSettleTabParams(Uint8Array.from(Parameter.toBuffer(tx.payload.message))), amount: tx.payload.amount.microCcdAmount };
}

function makeTab(over: { fetch?: typeof fetch; inFlightRetries?: number } = {}): Tab {
  return new Tab({ ...tabDeps(over), ...(over.inFlightRetries === undefined ? {} : { inFlightRetries: over.inFlightRetries, inFlightDelayMs: 1 }) });
}

function tabDeps(over: { fetch?: typeof fetch } = {}): TabDeps {
  return {
    tabId: TAB_ID,
    view: chain.tab,
    genesis: GENESIS,
    bureau: BUREAU,
    network: NETWORK,
    origin: ORIGIN,
    signer: s.buyer,
    wallet: WALLET,
    chain,
    sender: new SponsoredSender({ chain, facilitator, bureau: BUREAU, now: clock.now }),
    fetch: over.fetch ?? seller.fetch,
    now: clock.now,
    maxPricePerCall: PRICE,
  };
}

/** Start of cycle `c`, plus `ms`. */
const cycleStart = (c: number, ms = 0) => Number(chain.tab.openedAt + BigInt(c) * CYCLE_MS) + ms;

beforeEach(async () => {
  clock = new Clock();
  chain = new FakeChain();
  facilitator = new FakeFacilitator();
  facilitator.onRedeem = (hex) => {
    const { params, amount } = decodeRedeem(hex);
    const lanes = chain.tab.lanes.map((l, i) => {
      const st = params.close.lanes.find((x) => x.lane === i);
      return st === undefined ? l : { seq: st.seq, chargedCumulative: st.chargedCumulative };
    });
    chain.tab = { ...chain.tab, lanes, settledTotal: params.close.total, lastSettledCycle: params.close.cycle };
    return amount;
  };
  s = await signers(clock);
  seller = new FakeSeller(clock);
  tab = makeTab();
});

afterEach(async () => {
  await s.keyring.close();
});

describe('calling continuously across cycle boundaries', () => {
  it('settles the previous cycle on time while calls go on in the current one, cycle after cycle', async () => {
    // Cycle 0: four calls over two lanes.
    await Promise.all([1, 2].map(() => tab.fetch(`${ORIGIN}/v1/a`)));
    await Promise.all([3, 4].map(() => tab.fetch(`${ORIGIN}/v1/a`)));
    // Cycle 1, inside the grace period: calls happen before the settlement.
    clock.ms = cycleStart(1, 5_000);
    await Promise.all([5, 6].map(() => tab.fetch(`${ORIGIN}/v1/b`)));
    const first = await tab.settle();
    expect(first).toMatchObject({ cycle: 0, amount: 4n * PRICE, total: 4n * PRICE, acked: true });
    // The close states each lane at its last receipt of cycle 0 (seq 2), not the cycle-1 ones.
    expect(first!.close.lanes.map((l) => [l.lane, l.seq])).toEqual([
      [0, 2n],
      [1, 2n],
    ]);
    // Calls go on in cycle 1: keyd does not refuse them as a closed cycle.
    const after = await Promise.all([7, 8, 9].map(() => tab.fetch(`${ORIGIN}/v1/c`)));
    expect(after.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(tab.status()).toMatchObject({ settledTotal: 4n * PRICE, outstanding: 5n * PRICE });
    // Nothing more is due for cycle 0.
    expect(await tab.settle()).toBeNull();

    // Cycle 2, inside the grace period: cycle 1 is settled the same way.
    clock.ms = cycleStart(2, 1_000);
    await tab.fetch(`${ORIGIN}/v1/d`);
    const second = await tab.settle();
    expect(second).toMatchObject({ cycle: 1, amount: 5n * PRICE, total: 9n * PRICE, acked: true });
    expect((await tab.fetch(`${ORIGIN}/v1/e`)).status).toBe(200);
    expect(tab.status()).toMatchObject({ settledTotal: 9n * PRICE, outstanding: 2n * PRICE });
  });

  it('does not hold new calls while it settles a finished cycle', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    clock.ms = cycleStart(1, 1_000);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowClose: typeof fetch = async (input, init) => {
      if (new URL(new Request(input, init).url).pathname.endsWith('/close')) await gate;
      return seller.fetch(input, init);
    };
    tab = makeTab({ fetch: slowClose });
    await tab.resync();
    const settling = tab.settle();
    await new Promise((r) => setTimeout(r, 10));
    // A call in the current cycle is served while the settlement waits for the seller's ack.
    expect((await tab.fetch(`${ORIGIN}/v1/b`)).status).toBe(200);
    release();
    expect(await settling).toMatchObject({ cycle: 0, amount: PRICE });
  });

  it('settles nothing through the previous cycle in cycle 0; through the current cycle (the cycle-0 default) it closes everything until the next cycle', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    expect(await tab.settle({ through: 'previous' })).toBeNull();
    const all = await tab.settle();
    expect(all).toMatchObject({ cycle: 0, amount: PRICE, acked: true });
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === 'cycle_closed');
    clock.ms = cycleStart(1, 1_000);
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
  });
});

describe('a lane refused before its first receipt', () => {
  it('stays usable: the next call signs seq 1 again (a 503 chain_unavailable never blocks it)', async () => {
    seller.next = 'refuse_503';
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(503);
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 1n, cumulative: PRICE });
    expect(seller.calls).toBe(1);
  });

  it('charges once when the refused seq-1 voucher was served after all: the corrective brings its receipt', async () => {
    seller.next = 'served_then_503';
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(503);
    // The next call signs seq 1 again; the seller already holds seq 1 and answers with a corrective.
    const res = await tab.fetch(`${ORIGIN}/v1/b`);
    expect(res.status).toBe(200);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 2n, cumulative: 2n * PRICE });
    // Two calls served, two charged: the re-signed seq 1 never reached the books.
    expect(seller.calls).toBe(2);
    expect(tab.status().receiptedTotal).toBe(2n * PRICE);
  });

  it('keeps every lane usable when all of them are refused before their first receipt', async () => {
    for (let i = 0; i < 4; i++) {
      seller.next = 'refuse_503';
      expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(503);
    }
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
  });
});

describe('a stale call the seller closes when the buyer re-signs its position', () => {
  it('resyncs from the zero-charge receipt and goes on, instead of sticking', async () => {
    tab = makeTab({ inFlightRetries: 0 });
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'stale';
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(409);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 1n, blocked: true });
    // The seller's snapshot does not show the stale call: keyd rewinds past it and the lane is usable.
    await tab.resync();
    expect(tab.status().lanes[0]?.blocked).toBe(false);
    // The re-signed seq 2 meets the stale call: the seller closes it with a zero-charge receipt,
    // keyd accepts that receipt for the voucher it had rewound, and the call goes on at seq 3.
    const res = await tab.fetch(`${ORIGIN}/v1/b`);
    expect(res.status).toBe(200);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 3n, cumulative: 2n * PRICE, blocked: false });
  });
});

describe('a buyer that restarts, or whose keyd is restored from a backup', () => {
  /** A one-lane tab: calls run in order on lane 0, so seqs are predictable. */
  async function oneLane(over: { store?: MemoryStateStore } = {}): Promise<void> {
    await s.keyring.close();
    chain.tab = { ...chain.tab, maxLanes: 1, lanes: [{ seq: 0n, chargedCumulative: 0n }] };
    s = await signers(clock, chain.tab, over.store === undefined ? {} : { store: over.store });
    tab = makeTab();
  }

  /** keyd restored from `backup` (its policy state as a MemoryStateStore snapshot), on the same keys. */
  async function restored(backup: string): Promise<LocalSigners> {
    await s.keyring.close();
    s = await signers(clock, chain.tab, { store: new MemoryStateStore({ snapshot: backup, restored: true }) });
    return s;
  }

  it('settles the previous cycle after a restart: each lane is stated at its receipt as of the cycle end, read from the seller', async () => {
    // Lane 0: two calls in cycle 0; then cycle 1 starts and two calls run at once (lanes 0 and 1).
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    clock.ms = cycleStart(1, 5_000);
    await Promise.all([1, 2].map(() => tab.fetch(`${ORIGIN}/v1/b`)));
    // The buyer restarts inside the grace period, before cycle 0 is settled: it attaches again.
    const restarted = makeTab();
    await restarted.resync();
    expect(restarted.status().lanes.slice(0, 2)).toEqual([
      { lane: 0, seq: 3n, cumulative: 3n * PRICE, blocked: false },
      { lane: 1, seq: 1n, cumulative: PRICE, blocked: false },
    ]);
    const settled = await restarted.settle();
    // Lane 0 at receipt 2 (its last of cycle 0, from GET /tab/:id?cycle=0); lane 1 had none in cycle 0.
    expect(settled).toMatchObject({ cycle: 0, total: 2n * PRICE, amount: 2n * PRICE, acked: true });
    expect(settled!.close.lanes.map((l) => [l.lane, l.seq])).toEqual([[0, 2n]]);
    expect(seller.cycleReads).toBe(1);
    expect((await restarted.fetch(`${ORIGIN}/v1/c`)).status).toBe(200);
    expect(await restarted.settle()).toBeNull();
  });

  it('after a restart, refuses to guess a cycle tail it cannot read, and settles once the seller serves it', async () => {
    await oneLane();
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    clock.ms = cycleStart(1, 5_000);
    await tab.fetch(`${ORIGIN}/v1/b`);
    const restarted = makeTab();
    await restarted.resync();
    // A seller that ignores ?cycle: the tab neither pays a guess nor reports that nothing is due.
    seller.servesCycleSnapshots = false;
    await expect(restarted.settle()).rejects.toSatisfy((e: unknown) => (e as { code?: string }).code === 'cycle_tail_unknown');
    expect(seller.closes).toBe(0);
    expect(facilitator.redeemed).toHaveLength(0);
    seller.servesCycleSnapshots = true;
    expect(await restarted.settle()).toMatchObject({ cycle: 0, total: 2n * PRICE, acked: true });
  });

  /** `s.buyer` with its own `resyncLane`. */
  function withResync(resyncLane: NonNullable<TabSigner['resyncLane']>): TabSigner {
    const b = s.buyer;
    return {
      keyId: () => b.keyId(),
      publicKey: () => b.publicKey(),
      signHello: (h) => b.signHello(h),
      signAgreement: (a) => b.signAgreement(a),
      signVoucher: (v, p) => b.signVoucher(v, p),
      signClose: (c) => b.signClose(c),
      signStatusRequest: (r) => b.signStatusRequest(r),
      resyncLane,
    };
  }

  /** One lane: receipts 1-2 in cycle 0, then receipt 3 in cycle 1 (2 * PRICE is due for cycle 0). */
  async function twoThenOne(): Promise<void> {
    await oneLane();
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    clock.ms = cycleStart(1, 5_000);
    await tab.fetch(`${ORIGIN}/v1/b`);
  }

  const tailUnknown = (e: unknown) => (e as { code?: string }).code === 'cycle_tail_unknown';

  it("after a restart, a seller that withholds a lane's voucher cannot block payment: the lane goes on keyd's own head and 'current' settles", async () => {
    await twoThenOne();
    // The seller's GET /tab/:id sends lane 0's receipt without the voucher it answers.
    const honest = seller.heads.get(0)!;
    const { voucher: _v, voucherSig: _s, ...bare } = honest;
    seller.heads.set(0, bare);
    const restarted = makeTab();
    await restarted.resync();
    // keyd (not restored) holds receipt 3 itself, so it vouches for it without the voucher.
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 3n, cumulative: 3n * PRICE, blocked: false });
    // Which receipts were in cycle 0 is unknown: the previous cycle is not guessed (nor found empty).
    await expect(restarted.settle()).rejects.toSatisfy((e: unknown) => tailUnknown(e) && (e as ClientError).details['undated'] === true);
    expect(seller.closes).toBe(0);
    expect(facilitator.redeemed).toHaveLength(0);
    // Before the fix both previous and current failed cycle_tail_unknown and nothing could be paid.
    expect(await restarted.settle({ through: 'current' })).toMatchObject({ cycle: 1, total: 3n * PRICE, amount: 3n * PRICE });
    expect(facilitator.redeemed).toHaveLength(1);
  });

  it("once half the grace period has passed, a previous settlement the seller's withheld vouchers leave unknown settles through the current cycle", async () => {
    await twoThenOne();
    const { voucher: _v, voucherSig: _s, ...bare } = seller.heads.get(0)!;
    seller.heads.set(0, bare);
    const restarted = makeTab();
    await restarted.resync();
    clock.ms = cycleStart(1, 31_000);
    expect(await restarted.settle()).toMatchObject({ cycle: 1, total: 3n * PRICE, amount: 3n * PRICE });
  });

  it('without its voucher, a receipt keyd cannot vouch for (older than what its own lane holds) leaves the lane unknown', async () => {
    await twoThenOne();
    // The seller sends lane 0's first receipt without its voucher: keyd holds voucher 3, which acknowledged receipt 2.
    const first = seller.history.get(0)![0]!;
    expect(first.receipt.seq).toBe(1n);
    const { voucher: _v, voucherSig: _s, ...bare } = first;
    seller.heads.set(0, bare);
    const restarted = makeTab();
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    await expect(restarted.settle({ through: 'current' })).rejects.toSatisfy(tailUnknown);
    expect(facilitator.redeemed).toHaveLength(0);
  });

  it('after a restart, settles the previous cycle once the seller sends the voucher it withheld', async () => {
    await twoThenOne();
    const honest = seller.heads.get(0)!;
    const { voucher: _v, voucherSig: _s, ...bare } = honest;
    seller.heads.set(0, bare);
    const restarted = makeTab();
    await restarted.resync();
    await expect(restarted.settle()).rejects.toSatisfy(tailUnknown);
    seller.heads.set(0, honest);
    await restarted.resync();
    expect(await restarted.settle()).toMatchObject({ cycle: 0, total: 2n * PRICE, amount: 2n * PRICE, acked: true });
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 3n, cumulative: 3n * PRICE, blocked: false });
  });

  it('after a restart, resyncs a lane keyd refused for a moment before it settles', async () => {
    await twoThenOne();
    let refusals = 1;
    const flaky = withResync(async (r, sig, answered) => {
      if (refusals-- > 0) throw new KeydError('unavailable', 'the tab terms could not be read');
      return s.buyer.resyncLane(r, sig, answered);
    });
    const restarted = new Tab({ ...tabDeps(), signer: flaky });
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    expect(await restarted.settle()).toMatchObject({ cycle: 0, total: 2n * PRICE, amount: 2n * PRICE, acked: true });
  });

  it('after a restart on a keyd that refuses the voucher it is sent (a daemon older than the client), fails cycle_tail_unknown', async () => {
    await twoThenOne();
    const older = withResync(async (r, sig, answered) => {
      if (answered !== undefined) throw new KeydError('invalid_params', 'Unrecognized key: "answered"');
      return s.buyer.resyncLane(r, sig);
    });
    const restarted = new Tab({ ...tabDeps(), signer: older });
    await restarted.resync();
    await expect(restarted.settle()).rejects.toSatisfy(tailUnknown);
    expect(seller.closes).toBe(0);
    expect(facilitator.redeemed).toHaveLength(0);
  });

  it('never moves a lane back to an older receipt a snapshot sends, also one keyd takes only as a cycle tail', async () => {
    await twoThenOne();
    await tab.fetch(`${ORIGIN}/v1/b`);
    await tab.fetch(`${ORIGIN}/v1/b`);
    const real = seller.heads.get(0)!;
    const tail = seller.tails(0)[0]!;
    expect(tail.receipt.seq).toBe(2n);
    // GET /tab/:id answers lane 0's cycle-0 tail once: the tab keeps its lane at receipt 5 and goes on.
    seller.heads.set(0, tail);
    await tab.resync();
    expect(tab.status().lanes[0]).toMatchObject({ seq: 5n, cumulative: 5n * PRICE, blocked: false });
    seller.heads.set(0, real);
    expect((await tab.fetch(`${ORIGIN}/v1/c`)).status).toBe(200);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 6n, blocked: false });

    // A restarted tab sent that receipt: keyd takes it only as the lane's cycle-0 tail and answers its
    // own head (receipt 5), so the lane is not put on receipt 2 (it would fail every later call).
    const latest = seller.heads.get(0)!;
    seller.heads.set(0, tail);
    const restarted = makeTab();
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    await expect(restarted.settle()).rejects.toSatisfy(tailUnknown);
    seller.heads.set(0, latest);
    expect(await restarted.settle()).toMatchObject({ cycle: 0, total: 2n * PRICE, acked: true });
    expect((await restarted.fetch(`${ORIGIN}/v1/d`)).status).toBe(200);
  });

  it('after a keyd restore, resyncs a lane only from a receipt that fits its buyer-signed voucher, and settles the previous cycle', async () => {
    // keyd's backup is taken before any call on the tab.
    const store = new MemoryStateStore();
    await oneLane({ store });
    const backup = store.snapshot()!;
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    clock.ms = cycleStart(1, 5_000);
    await tab.fetch(`${ORIGIN}/v1/b`);
    await tab.fetch(`${ORIGIN}/v1/b`);
    await restored(backup);
    const restarted = makeTab();

    // The seller re-signs lane 0's last receipt for 50 CCD on a 10 CCD tab, keeping the voucher it answers.
    const honest = seller.heads.get(0)!;
    const inflated: ReceiptV1 = { ...honest.receipt, charged: 50_000_000n - 3n * PRICE, chargedCumulative: 50_000_000n };
    seller.heads.set(0, { ...honest, receipt: inflated, bytes: encodeReceiptV1(inflated), sig: ReceiptV1Codec.sign(inflated, SELLER_SEED) });
    await restarted.resync();
    // The receipt does not fit its voucher: the lane stays blocked, and keyd signs nothing on it.
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    await expect(restarted.fetch(`${ORIGIN}/v1/c`)).rejects.toSatisfy((e: unknown) => (e as { code?: string }).code === 'no_usable_lane');
    // A receipt without its voucher (or with one the buyer never signed) does not move it either.
    const { voucher: _v, voucherSig: _s, ...bare } = honest;
    seller.heads.set(0, bare);
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    seller.heads.set(0, { ...honest, voucherSig: VoucherV1Codec.sign(decodeVoucherV1(honest.voucher!), OTHER_SEED) });
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    await expect(s.buyer.resyncLane(inflated, ReceiptV1Codec.sign(inflated, SELLER_SEED))).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'receipt_mismatch',
    );

    // The honest snapshot: receipt 4 with voucher 4 resyncs keyd and the tab.
    seller.heads.set(0, honest);
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 4n, cumulative: 4n * PRICE, blocked: false });
    // Cycle 0 is settled at receipt 2: keyd learns its date from voucher 2, which the tab shows it.
    const settled = await restarted.settle();
    expect(settled).toMatchObject({ cycle: 0, total: 2n * PRICE, amount: 2n * PRICE, acked: true });
    expect(settled!.close.lanes.map((l) => [l.lane, l.seq])).toEqual([[0, 2n]]);
    expect((await restarted.fetch(`${ORIGIN}/v1/c`)).status).toBe(200);
  });

  it('after a keyd restore, a later honest snapshot moves a cycle tail an earlier one gave too early forward, in the tab and in keyd', async () => {
    const store = new MemoryStateStore();
    await oneLane({ store });
    const backup = store.snapshot()!;
    for (let i = 0; i < 3; i++) await tab.fetch(`${ORIGIN}/v1/a`);
    clock.ms = cycleStart(1, 5_000);
    await tab.fetch(`${ORIGIN}/v1/b`);
    await tab.fetch(`${ORIGIN}/v1/b`);
    await restored(backup);
    const restarted = makeTab();
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 5n, blocked: false });
    // Lane 0 had receipts 1-3 in cycle 0. The seller's snapshot as of its end leaves receipt 3 out
    // once, and that settlement's redemption fails: nothing is settled.
    const history = seller.history.get(0)!;
    seller.history.set(0, history.filter((h) => h.receipt.seq !== 3n));
    facilitator.failures.push(new ClientError('redeem_refused', 'the facilitator refused the redemption'));
    await expect(restarted.settle()).rejects.toSatisfy((e: unknown) => (e as { code?: string }).code === 'redeem_refused');
    expect(decodeRedeem(facilitator.redeemed[0]!.transaction).params.close.lanes.map((l) => [l.lane, l.seq])).toEqual([[0, 2n]]);
    // Honest again: the next settle() reads the snapshot once more and states receipt 3, and keyd
    // moves the tail it dated at receipt 2 forward (it used to insist on receipt 2 for good).
    seller.history.set(0, history);
    expect(await restarted.settle()).toMatchObject({ cycle: 0, total: 3n * PRICE, amount: 3n * PRICE, acked: true });
    expect(seller.cycleReads).toBe(2);
    // Settled: the tail is not read again.
    expect(await restarted.settle()).toBeNull();
    expect(seller.cycleReads).toBe(2);
  });

  it('a tab that keeps running while keyd is restored resyncs its lane from the seller and goes on', async () => {
    const store = new MemoryStateStore();
    await oneLane({ store });
    let current = s.buyer;
    // The tab talks to whichever keyd runs now (a daemon restored behind the same socket).
    const live: TabSigner = {
      keyId: () => current.keyId(),
      publicKey: () => current.publicKey(),
      signHello: (h) => current.signHello(h),
      signAgreement: (a) => current.signAgreement(a),
      signVoucher: (v, p) => current.signVoucher(v, p),
      signClose: (c) => current.signClose(c),
      signStatusRequest: (r) => current.signStatusRequest(r),
      resyncLane: (r, sig, answered) => current.resyncLane(r, sig, answered),
    };
    tab = new Tab({ ...tabDeps(), signer: live });
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    const backup = store.snapshot()!;
    await tab.fetch(`${ORIGIN}/v1/a`);
    current = (await restored(backup)).buyer;
    // keyd refuses lane 0 (lane_unsynced); the tab reads the seller's receipt 3 with its voucher, resyncs, and signs again.
    expect((await tab.fetch(`${ORIGIN}/v1/b`)).status).toBe(200);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 4n, cumulative: 4n * PRICE, blocked: false });
    expect(seller.statusReads).toBe(1);
  });
});
