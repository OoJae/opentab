/**
 * Calling continuously across cycle boundaries, and lanes that recover:
 * - `settle()` names the previous cycle and states each lane at its last receipt of that cycle (by
 *   voucher issued_at), so calls go on in the current cycle (keyd's closed-cycle rule never bites);
 * - it does not hold new calls while it settles a finished cycle;
 * - `settle({ through: 'current' })` closes everything (vouchers are then refused until the next cycle);
 * - a lane refused before its first receipt is not blocked: the next call signs seq 1 again;
 * - a re-signed seq 1 whose first voucher was served after all, and a stale call the seller closed
 *   with a zero-charge receipt, resync and go on without a second charge.
 */
import { AccountTransactionType, AccountTransactionV1, Parameter } from '@concordium/web-sdk';
import { decodeSettleTabParams, type SettleTabParams } from '@opentab/codec';
import { KeydError, type LocalSigners } from '@opentab/keyd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SponsoredSender, Tab } from '../src/index.js';
import { BUREAU, Clock, CYCLE_MS, FakeChain, FakeFacilitator, FakeSeller, GENESIS, NETWORK, ORIGIN, PRICE, signers, TAB_ID, testWallet } from './helpers.js';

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
  return new Tab({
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
    ...(over.inFlightRetries === undefined ? {} : { inFlightRetries: over.inFlightRetries, inFlightDelayMs: 1 }),
  });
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
